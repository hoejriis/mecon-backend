"""A one-off interop harness: the Reader API cases through the facade, over HTTP and SSE, against a core by URL.

The published Reader API cases (contracts/reader-api/v1/cases, read in place) are replayed as `replay.Replay` replays
them, with three differences:

- the facade runs with its real adapters, `HttpSessionLookup`, `HttpReaderCore`, `HttpTokenCore` and `HttpCoverageCore`, pointed at a core
  by URL and sending the service token from a file;
- the facade is served on a loopback socket by uvicorn, and every request, event streams included, goes over that
  socket as real HTTP (the clients keep the `https://` origin, so the `Secure` cookie behaves as in a browser);
- the world and its actions belong to a **driver**. The core owns the world, so only the core's side can seed a
  case's world, sign a user in, approve a login, flip a switch or end a session. The one exception is `agent-token`: a
  driver with an `agent_token(user)` hook answers the token's secret itself; for any other driver the harness signs
  the user in and mints the token through the facade's own token routes (`POST /api/tokens/v1/tokens`).

Two drivers exist. `StubDriver` serves the contracts from `stub_core.py` and `stub_reader_core.py` over the fake world
on loopback sockets; CI runs every case through it (`test_facade_interop.py`), so the harness is tested and cannot
rot. A driver for a real core is written on the core's side, where its test hooks are, and loaded by name:

    python tests/facade_interop.py --driver some_module:make_driver --report report.jsonl

The core's URL and its token file are the driver's to know (environment values, never committed). The report has one
JSON line per case: `pass`, `fail` with the first unmet expectation (`detail`, and `first_failure`: its first line
with ids and times masked), or `not_applicable` with the reason, and a summary line last. The command exits 1 when any
case fails. Nothing is judged against a list here: every difference is for a person to read. `--stream-bound-s` and
`--revocation-settle-s` give a slower core more time.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib
import json
import pathlib
import re
import secrets
import sys
import time
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Protocol

import httpx

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "src"))

from mecon_reader_backend import FacadeConfig, create_app  # noqa: E402
from mecon_reader_backend.app import COOKIE  # noqa: E402
from mecon_reader_backend.fakes import FakeCoverageCore, FakeDiagnosticsCore, FakeNativePushCore, build  # noqa: E402
from mecon_reader_backend.http_coverage import HttpCoverageCore  # noqa: E402
from mecon_reader_backend.http_core import HttpReaderCore  # noqa: E402
from mecon_reader_backend.http_lookup import HttpSessionLookup  # noqa: E402
from mecon_reader_backend.http_diagnostics import HttpDiagnosticsCore  # noqa: E402
from mecon_reader_backend.http_nativepush import HttpNativePushCore  # noqa: E402
from mecon_reader_backend.http_tokens import HttpTokenCore  # noqa: E402
from mecon_reader_backend.tokens import PREFIX as TOKENS_PREFIX  # noqa: E402
from replay import (BASE, OFFER_ACTIONS, READER, SAME_ORIGIN, CaseFailed, NotApplicable, Replay,  # noqa: E402
                    apply_offer_action, apply_write_action, set_switch)
from stub_core import StubCore, serve  # noqa: E402
from stub_reader_core import StubReaderCore  # noqa: E402

COOKIE_DOMAIN = httpx.URL(BASE).host
# A fresh id: a short prefix and a tail with a digit in it. Error codes and field names (`path_conflict`, `last_seen_at`)
# have no digit and stay, so two failures that differ only in the code or the field never share a signature.
_IDS = re.compile(r"\b[a-z]{2,4}_(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{6,}")
_TIMES = re.compile(r"\d{4}-\d{2}-\d{2}T[0-9:.]+(Z|[+-]\d{2}:\d{2})")


def failure_signature(detail: str) -> str:
    """The first line of a failure (the exception, the case, the step and the unmet expectation), with the values
    each run makes afresh (ids and times) masked, so two runs of one case can be compared."""
    line = detail.splitlines()[0] if detail else ""
    return _TIMES.sub("<time>", _IDS.sub("<id>", line))


@dataclass
class Endpoint:
    """Where the facade finds the core for one case."""

    core_url: str
    lookup_url: str
    token_file: pathlib.Path
    reader_origins: tuple[str, ...] = (SAME_ORIGIN,)


class Driver(Protocol):
    """The core's side of a case. Every method may raise `NotApplicable` for what the core cannot express.

    `case` opens one case: it seeds the named world (its description from worlds.json is passed for a driver that
    builds it) and yields where the core is. The other methods are the cases' runner actions; `sign_in` returns the
    session credential the client's cookie carries, `end_session` gets that credential back,
    `events_checkpoint` returns the cursor it captures, and `login_link` and `sign_in_link` return the approve token a
    link carries (the one mailed for a login request, and a fresh sign-in link for a user).
    """

    def case(self, world_name: str, world: dict) -> contextlib.AbstractAsyncContextManager[Endpoint]: ...
    async def sign_in(self, user: str) -> str: ...
    async def approve_login(self, request_id: str) -> str | None: ...
    async def invite_link(self, email: str) -> str: ...
    async def login_link(self, request_id: str) -> str: ...
    async def sign_in_link(self, user: str) -> str: ...
    async def unissued_request_id(self, age_s: int) -> str: ...
    async def set_switch(self, switch: str, value: Any) -> None: ...
    async def events_checkpoint(self) -> str: ...
    async def age_out_events(self) -> None: ...
    async def rotate_lease_key(self) -> None: ...
    async def revoke_lease_keys(self) -> None: ...
    async def end_session(self, credential: str) -> None: ...
    async def session_authority(self, up: bool) -> None: ...
    async def set_reachability(self, device: str, online: bool) -> None: ...
    async def read_inventory(self, device: str) -> None: ...
    async def expire_device_writes(self) -> None: ...
    async def expire_invites(self) -> None: ...
    async def native_upload(self, value: str) -> None: ...
    async def delete_account(self, user: str) -> None: ...
    async def native_observations(self, name: str) -> list[dict]: ...
    async def receive_channel(self, identity: str, channel: str, sender_label: str, text: str,
                              packet_hash: str | None = None) -> None: ...
    async def advance_clock(self, *, to: str) -> None: ...
    async def expire_offers(self) -> None: ...
    async def withdraw_offer(self, *, offer: str) -> None: ...
    async def lose_assign_right(self, *, user: str, fleet: str) -> None: ...
    async def leave_fleet(self, *, user: str, fleet: str) -> None: ...
    async def set_update(self, *, device: str, state: str) -> None: ...


# The driver method behind each runner action; `act_async` maps the arguments.
DRIVER_METHODS = {
    "sign-in": "sign_in", "approve-login": "approve_login", "login-link": "login_link",
    "sign-in-link": "sign_in_link", "invite-link": "invite_link", "unissued-request-id": "unissued_request_id",
    "set-switch": "set_switch",
    "events-checkpoint": "events_checkpoint", "age-out-events": "age_out_events",
    "rotate-lease-key": "rotate_lease_key", "revoke-lease-keys": "revoke_lease_keys", "end-session": "end_session",
    "session-authority-down": "session_authority", "session-authority-up": "session_authority",
    "set-reachability": "set_reachability", "read-inventory": "read_inventory", "expire-device-writes": "expire_device_writes",
    "expire-invites": "expire_invites", "native-upload": "native_upload", "delete-account": "delete_account",
    "receive-channel": "receive_channel", "receive-channel-hash": "receive_channel",
    **{name: name.replace("-", "_") for name in OFFER_ACTIONS},  # the device assignment offers: called with the action's own arguments
}


class StubDriver:
    """The stub cores over a fresh fake world per case, on two loopback sockets (session lookup and reader core)."""

    def __init__(self, tmp: pathlib.Path):
        self.tmp = tmp
        self.world = self.lookup_stub = self.core_stub = None

    @contextlib.asynccontextmanager
    async def case(self, world_name: str, world: dict) -> AsyncIterator[Endpoint]:
        self.world, _, _ = build(world)
        self.world.reader_origins = (SAME_ORIGIN,)
        token = "synthetic-service-token-" + secrets.token_hex(12)
        token_file = self.tmp / f"token-{secrets.token_hex(4)}"
        token_file.write_text(token, encoding="utf-8")
        self.lookup_stub = StubCore(self.world, token, heartbeat_s=0.5)
        self.core_stub = StubReaderCore(self.world, token)
        self.core_stub.diagnostics = FakeDiagnosticsCore(self.world)
        if self.world.coverage:
            self.core_stub.coverage = FakeCoverageCore(self.world)
        if self.world.native_push:
            self.core_stub.native_push = FakeNativePushCore(self.world)
        async with serve(self.lookup_stub) as lookup_url, serve(self.core_stub) as core_url:
            yield Endpoint(core_url=core_url, lookup_url=lookup_url, token_file=token_file)

    async def sign_in(self, user: str) -> str:
        return self.world.mint_session(user).credential

    async def agent_token(self, user: str) -> str:
        return self.world.mint_agent_token(user, ["devices", "events", "messaging", "send", "observations"],
                                           "write").credential

    async def approve_login(self, request_id: str) -> str | None:
        return self.core_stub.core.approve_login(request_id)

    async def invite_link(self, email: str) -> str:
        return self.core_stub.core.invite_link(email)

    async def login_link(self, request_id: str) -> str:
        token = self.core_stub.core.login_link(request_id)
        if token is None:
            raise CaseFailed(f"login-link: request {request_id} has no link")
        return token

    async def sign_in_link(self, user: str) -> str:
        return self.core_stub.core.sign_in_link(user)

    async def unissued_request_id(self, age_s: int) -> str:
        return self.core_stub.core.unissued_request_id(age_s)

    async def set_switch(self, switch: str, value: Any) -> None:
        set_switch(self.world, switch, value)

    async def set_reachability(self, device: str, online: bool) -> None:
        apply_write_action(self.core_stub.core, self.world, "set-reachability",
                           {"device": device, "value": "online" if online else "offline"})

    async def read_inventory(self, device: str) -> None:
        apply_write_action(self.core_stub.core, self.world, "read-inventory", {"device": device})

    async def expire_device_writes(self) -> None:
        apply_write_action(self.core_stub.core, self.world, "expire-device-writes", {})

    async def expire_invites(self) -> None:
        apply_write_action(self.core_stub.core, self.world, "expire-invites", {})

    async def native_upload(self, value: str) -> None:
        if self.core_stub.coverage is None:
            raise NotApplicable("this world serves no native coverage credentials")
        self.core_stub.coverage.upload(value)

    async def delete_account(self, user: str) -> None:
        for session in self.world.sessions.values():
            if session.user == user and not session.revoked:
                self.world.revoke(session, "revoked")
        self.core_stub.coverage.delete_account(self.world.users[user].id)

    async def native_observations(self, name: str) -> list[dict]:
        if name == "native-push-tokens":
            return self.core_stub.native_push.tokens()
        cov = self.core_stub.coverage
        return [dict(r) for r in (cov.uploads if name == "native-uploads" else cov.retired)]

    async def advance_clock(self, **args) -> None:
        apply_offer_action(self.world, "advance-clock", args)

    async def expire_offers(self) -> None:
        apply_offer_action(self.world, "expire-offers", {})

    async def withdraw_offer(self, **args) -> None:
        apply_offer_action(self.world, "withdraw-offer", args)

    async def lose_assign_right(self, **args) -> None:
        apply_offer_action(self.world, "lose-assign-right", args)

    async def leave_fleet(self, **args) -> None:
        apply_offer_action(self.world, "leave-fleet", args)

    async def set_update(self, **args) -> None:
        apply_offer_action(self.world, "set-update", args)

    async def events_checkpoint(self) -> str:
        return self.core_stub.core.checkpoint()

    async def age_out_events(self) -> None:
        self.world.age_out()

    async def rotate_lease_key(self) -> None:
        self.world.rotate_lease_key()

    async def revoke_lease_keys(self) -> None:
        self.world.revoke_lease_keys()

    async def end_session(self, credential: str) -> None:
        session = self.world.sessions.get(credential)
        if session is None:
            raise CaseFailed("end-session: the client holds no session the core issued")
        self.world.revoke(session, "ended")

    async def session_authority(self, up: bool) -> None:
        self.lookup_stub.lookup.unavailable = not up


class SocketTransport(httpx.AsyncBaseTransport):
    """Sends every request to the facade's loopback socket, keeping the browser's URL for cookies and Host."""

    def __init__(self, socket_url: str):
        self.target = httpx.URL(socket_url)
        self.inner = httpx.AsyncHTTPTransport()

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        # A copy goes to the socket: the client reads Set-Cookie against the request it sent, so the original must
        # keep the browser's https URL (a cookie stored under the socket's address would never be sent back).
        wire = httpx.Request(request.method,
                             request.url.copy_with(scheme=self.target.scheme, host=self.target.host,
                                                   port=self.target.port),
                             headers=request.headers, stream=request.stream, extensions=request.extensions)
        return await self.inner.handle_async_request(wire)

    async def aclose(self) -> None:
        await self.inner.aclose()


async def read_stream(client: httpx.AsyncClient, url: str, headers: dict[str, str], bound_s: float):
    """GET an event stream over the socket; stop at the first heartbeat (caught up), at its end, or after
    `bound_s`. Returns (status, headers, body bytes)."""
    body = bytearray()
    status, resp_headers = None, httpx.Headers()

    async def read() -> None:
        nonlocal status, resp_headers
        async with client.stream("GET", url, headers=headers) as r:
            status, resp_headers = r.status_code, r.headers
            async for chunk in r.aiter_raw():
                body.extend(chunk)
                if b": heartbeat" in body:
                    return

    try:
        await asyncio.wait_for(read(), bound_s)
    except asyncio.TimeoutError:
        pass
    return status, resp_headers, bytes(body)


class InteropReplay(Replay):
    """`Replay` with the facade on a socket, its HTTP adapters pointed at the driver's core, and the actions sent to
    the driver."""

    def __init__(self, case: dict, driver: Driver, *, stream_bound_s: float = 3.0, revocation_settle_s: float = 0.3):
        # Replay.__init__ builds a fake world; this replay owns no world, so only the shared state is set here.
        self.case, self.contract, self.driver = case, READER, driver
        self.captures: dict[str, Any] = {}
        self.clients: dict[str, httpx.AsyncClient] = {}
        self.stream_bound_s = stream_bound_s
        self.revocation_settle_s = revocation_settle_s
        self.log: list[str] = []
        self.operations_seen: set[str] = set()
        self.csrf_tokens: dict[int, str] = {}
        self.app = None
        self.socket_url = ""

    def client(self, name: str | None) -> httpx.AsyncClient:
        def make() -> httpx.AsyncClient:
            return httpx.AsyncClient(transport=SocketTransport(self.socket_url), base_url=BASE)
        if name is None:
            return make()
        if name not in self.clients:
            self.clients[name] = make()
        return self.clients[name]

    async def stream(self, client: httpx.AsyncClient, url: str, headers: dict[str, str]):
        return await read_stream(client, url, headers, self.stream_bound_s)

    async def act_async(self, step: dict) -> None:
        name, args = step["action"], self.sub(step.get("args", {}))
        d = self.driver
        if name not in READER.actions:
            raise NotApplicable(f"action {name} is not mapped for reader-api")
        if "capture" in step and name not in ("events-checkpoint", "approve-login", "login-link", "sign-in-link",
                                              "invite-link", "unissued-request-id"):
            raise NotApplicable(f"action {name} does not capture")
        method = DRIVER_METHODS.get(name)
        if method is not None and not callable(getattr(d, method, None)):
            # A driver written against an earlier harness lacks the hook: the core cannot express the action yet.
            raise NotApplicable(f"action {name}: the driver has no {method}")
        if name == "sign-in":
            credential = await d.sign_in(args["user"])
            self.client(args["client"]).cookies.set(COOKIE, credential, domain=COOKIE_DOMAIN, path="/")
        elif name == "agent-token":
            hook = getattr(d, "agent_token", None)
            secret = await hook(args["user"]) if callable(hook) else await self.mint_agent_token(args["user"])
            self.client(args["client"]).headers["Authorization"] = "Bearer " + secret
        elif name == "approve-login":
            code = await d.approve_login(args["request_id"])
            if "capture" in step:
                if code is None:
                    raise CaseFailed(f"approve-login: request {args['request_id']} has no code")
                self.captures[step["capture"]] = code
        elif name == "invite-link":
            self.captures[step["capture"]] = await d.invite_link(args["email"])
        elif name == "login-link":
            self.captures[step["capture"]] = await d.login_link(args["request_id"])
        elif name == "sign-in-link":
            self.captures[step["capture"]] = await d.sign_in_link(args["user"])
        elif name == "unissued-request-id":
            self.captures[step["capture"]] = await d.unissued_request_id(int(args["age_s"]))
        elif name == "set-switch":
            await d.set_switch(args["switch"], args["value"])
        elif name in ("receive-channel", "receive-channel-hash"):
            await d.receive_channel(args["identity"], args["channel"], args["sender_label"], args["text"],
                                    args.get("packet_hash"))
        elif name == "native-upload":
            await d.native_upload(args["value"])
        elif name == "delete-account":
            await d.delete_account(args["user"])
        elif name in OFFER_ACTIONS:
            await getattr(d, method)(**args)
        elif name == "events-checkpoint":
            self.captures[step["capture"]] = await d.events_checkpoint()
        elif name == "age-out-events":
            await d.age_out_events()
        elif name == "rotate-lease-key":
            await d.rotate_lease_key()
        elif name == "revoke-lease-keys":
            await d.revoke_lease_keys()
        elif name == "end-session":
            credential = self.client(args["client"]).cookies.get(COOKIE)
            if credential is None:
                raise CaseFailed(f"end-session: client {args['client']} holds no session")
            await d.end_session(credential)
            # The revocation reaches the facade over the core's feed, not in this call: give it a moment, as a
            # person would take between two clicks. A facade that still answers from its cache after this shows
            # as a difference.
            await asyncio.sleep(self.revocation_settle_s)
        elif name == "session-authority-down":
            await d.session_authority(False)
            self.app.state.sessions.drop_cache()  # cached answers are dropped, as if they had timed out
        elif name == "session-authority-up":
            await d.session_authority(True)
        elif name == "set-reachability":
            await d.set_reachability(args["device"], args["value"] == "online")
        elif name == "read-inventory":
            await d.read_inventory(args["device"])
        elif name == "expire-device-writes":
            await d.expire_device_writes()
        elif name == "expire-invites":
            await d.expire_invites()
        else:
            raise NotApplicable(f"action {name} is not mapped by this harness")

    async def mint_agent_token(self, user: str) -> str:
        """An agent token for ``user`` minted through the facade's token routes with a session of theirs, scoped to
        every area the Reader API reads or writes. Answers the secret, which is never logged or kept elsewhere."""
        credential = await self.driver.sign_in(user)
        async with httpx.AsyncClient(transport=SocketTransport(self.socket_url), base_url=BASE) as c:
            c.cookies.set(COOKIE, credential, domain=COOKIE_DOMAIN, path="/")
            s = await c.get(READER.prefix + "/session", headers={"Origin": SAME_ORIGIN})
            if s.status_code != 200:
                raise CaseFailed(f"agent-token: the session of {user} answered {s.status_code}")
            r = await c.post(TOKENS_PREFIX + "/tokens", headers={"Origin": SAME_ORIGIN,
                                                                  "X-CSRF-Token": s.json()["csrf_token"]},
                             json={"class": "agent", "label": "interop agent",
                                   "binding": {"areas": ["devices", "messaging", "send", "events", "observations"],
                                               "access": "write"}})
            if r.status_code != 201:
                raise CaseFailed(f"agent-token: the mint answered {r.status_code} {r.text[:200]}")
            return r.json()["secret"]

    async def observe_async(self, i: int, step: dict) -> None:
        """The native coverage credential observables and the native push tokens the core holds, read from the driver
        (the core's side); no other is mapped."""
        hook = getattr(self.driver, "native_observations", None)
        if step["observe"] not in ("native-uploads", "retired-sources", "native-push-tokens") or not callable(hook):
            raise NotApplicable(f"observe {step['observe']} is not mapped for reader-api")
        records = await hook(step["observe"])
        expect = step["expect"]
        if "count" in expect and len(records) != expect["count"]:
            self.fail(i, f"{len(records)} {step['observe']} observed, expected {expect['count']}")
        for m in expect.get("match") or []:
            self.check_match(i, records, m)

    async def run(self) -> None:
        desc = READER.worlds["worlds"][self.case["world"]]
        async with self.driver.case(self.case["world"], desc) as ep:
            lookup = HttpSessionLookup(ep.lookup_url, str(ep.token_file), timeout_s=10.0)
            core = HttpReaderCore(ep.core_url, str(ep.token_file), timeout_s=5.0, events_margin_s=5.0)
            cfg = FacadeConfig(reader_origins=ep.reader_origins, lookup_timeout_s=12.0, core_timeout_s=11.0)
            tokens = HttpTokenCore(ep.core_url, str(ep.token_file), timeout_s=5.0)
            coverage = HttpCoverageCore(ep.core_url, str(ep.token_file), timeout_s=5.0)
            native_push = HttpNativePushCore(ep.core_url, str(ep.token_file), timeout_s=5.0)
            self.app = create_app(lookup, core, cfg, token_core=tokens, coverage_core=coverage,
                                  native_push_core=native_push,
                                  diagnostics_core=HttpDiagnosticsCore(ep.core_url, str(ep.token_file), timeout_s=5.0))
            async with serve(self.app) as url:
                self.socket_url = url
                try:
                    for i, step in enumerate(self.case["steps"], 1):
                        if "action" in step:
                            await self.act_async(step)
                        elif "observe" in step:
                            await self.observe_async(i, step)
                        else:
                            await self.request(i, step)
                finally:
                    for c in self.clients.values():
                        await c.aclose()
                    feed = self.app.state.sessions._feed_task  # the revocation watcher, started on first use
                    if feed is not None:
                        feed.cancel()
                        with contextlib.suppress(asyncio.CancelledError, Exception):
                            await feed


@dataclass
class Result:
    id: str
    outcome: str  # pass | fail | not_applicable
    detail: str = ""
    seconds: float = 0.0

    @property
    def first_failure(self) -> str | None:
        return failure_signature(self.detail) if self.outcome == "fail" else None


def expected_outcome(case: dict, r: Result) -> str | None:
    """A result as a list of expected outcomes holds it, None for a pass: the first unmet expectation with the operation
    its step calls, or what the driver cannot express."""
    if r.outcome == "pass":
        return None
    if r.outcome == "not_applicable":
        return "not applicable: " + r.detail
    m = re.fullmatch(r"CaseFailed: [\w-]+ step (\d+): (.*)", r.first_failure or "")
    if m is None:  # a fault of the harness or an action, not an unmet expectation of a step
        return r.first_failure
    return f"step {m[1]} {case['steps'][int(m[1]) - 1].get('request', {}).get('operation')}: {m[2]}"


@dataclass
class Report:
    results: list[Result] = field(default_factory=list)

    def summary(self) -> dict[str, int]:
        out = {"pass": 0, "fail": 0, "not_applicable": 0}
        for r in self.results:
            out[r.outcome] += 1
        return out

    def lines(self) -> list[str]:
        rows = [json.dumps({"id": r.id, "outcome": r.outcome, "first_failure": r.first_failure, "detail": r.detail,
                            "seconds": round(r.seconds, 2)})
                for r in self.results]
        return rows + [json.dumps({"summary": self.summary()})]


async def replay_one(case: dict, driver: Driver, **kw) -> Result:
    started = time.monotonic()
    try:
        await InteropReplay(case, driver, **kw).run()
    except NotApplicable as e:
        return Result(case["id"], "not_applicable", str(e), time.monotonic() - started)
    except Exception as e:  # noqa: BLE001 - every unmet expectation, refusal or fault is a reported difference
        return Result(case["id"], "fail", f"{type(e).__name__}: {e}"[:2000], time.monotonic() - started)
    return Result(case["id"], "pass", "", time.monotonic() - started)


async def replay_all(driver: Driver, only: set[str] | None = None, **kw) -> Report:
    report = Report()
    cases = READER.load_cases()
    unknown = (only or set()) - {c["id"] for _, c in cases}
    if unknown:
        raise SystemExit(f"--case names no published case: {', '.join(sorted(unknown))}")
    for _, case in cases:
        if only and case["id"] not in only:
            continue
        report.results.append(await replay_one(case, driver, **kw))
    return report


def load_driver(spec: str) -> Driver:
    module, _, attr = spec.partition(":")
    if not attr:
        raise SystemExit("--driver is module:factory")
    return getattr(importlib.import_module(module), attr)()


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--driver", required=True, help="module:factory returning a Driver; 'stub' for the stub cores")
    p.add_argument("--report", type=pathlib.Path, required=True, help="where to write the JSON lines report")
    p.add_argument("--expected", type=pathlib.Path, help="also write every case that did not pass, with its outcome, here")
    p.add_argument("--case", action="append", default=[], help="replay only this case id (repeatable)")
    p.add_argument("--stream-bound-s", type=float, default=3.0, help="the longest one event stream read waits")
    p.add_argument("--revocation-settle-s", type=float, default=0.3,
                   help="how long to wait after end-session for the core's revocation feed")
    args = p.parse_args(argv)
    with contextlib.ExitStack() as stack:
        if args.driver == "stub":
            import tempfile
            tmp = stack.enter_context(tempfile.TemporaryDirectory(prefix="facade-interop-"))
            driver: Driver = StubDriver(pathlib.Path(tmp))
        else:
            driver = load_driver(args.driver)
        report = asyncio.run(replay_all(driver, set(args.case) or None, stream_bound_s=args.stream_bound_s,
                                        revocation_settle_s=args.revocation_settle_s))
    args.report.write_text("\n".join(report.lines()) + "\n", encoding="utf-8")
    if args.expected:
        cases = {c["id"]: c for _, c in READER.load_cases()}
        rows = [f"{json.dumps(r.id)}: {json.dumps(o)}" for r in report.results if (o := expected_outcome(cases[r.id], r))]
        args.expected.write_text("{\n" + ",\n".join(rows) + "\n}\n", encoding="utf-8")
    print(json.dumps(report.summary()))
    return 1 if report.summary()["fail"] else 0  # a difference is worth a non-zero exit


if __name__ == "__main__":
    sys.exit(main())
