"""The app test endpoint: the facade over the HTTP adapters, in front of the stub cores, over a synthetic world.

One process runs three things in one event loop:

- the stub session lookup and the stub reader core (`fakes.stubs`) on one loopback port, over the world;
- the facade (`create_app` with `HttpSessionLookup` and `HttpReaderCore`) on the configured address, reaching the
  stubs over that loopback port with a service token made at random per start (written to a mode-600 file in a
  private temporary directory, never printed, removed at exit);
- the operator control socket (`control.py`), a unix socket only a process inside the container can reach.

Sign-in has no mailbox. `SignInRules` decides what happens to a `POST /login`:

- an `auto_approve` account's address is approved `approve_after_s` after the request, as if its mailed link were
  confirmed: the request gets its confirmation code, which the operator command `code` (or `approve`) gives, and the
  app sends it to `POST /login/{request_id}/confirm` (Reader API draft 19);
- the `expire` address is no account: its request is never approved and expires after `expire_after_s`;
- the `delivered` address is approved and confirmed elsewhere at once, as its account, so every poll reads
  `delivered` and never carries a session, and a confirmation here is 404;
- any other address is unknown and behaves as the contract says: 202, `pending`, then `expired` once the world's
  login lifetime is over.

Synthetic data only: the world file holds made-up names, keys and example.org addresses.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import logging
import os
import pathlib
import secrets
import shutil
import tempfile
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

from ..fakes import FakeReaderCore, FakeSessionLookup, World
from ..fakes.coverage import FakeCoverageCore, _digest
from ..fakes.discovery import ORIGIN as DISCOVERY_ORIGIN, Discovery
from ..fakes.stubs import StubCore, StubReaderCore, serve
from ..fakes.world import iso, now

log = logging.getLogger("mecon_reader_backend.app_test")

WORLD_FILE = pathlib.Path(__file__).with_name("world.json")
MAX_LOGINS = 10_000  # login requests held at once; past it the oldest are dropped (they then read expired)


class ConfigError(ValueError):
    pass


@dataclass(frozen=True)
class SignInRules:
    auto_approve: frozenset[str]  # account names
    expire_address: str
    delivered_address: str
    delivered_account: str
    approve_after_s: float = 3.0
    expire_after_s: float = 30.0

    @classmethod
    def from_description(cls, desc: dict[str, Any], *, approve_after_s: float, expire_after_s: float) -> "SignInRules":
        s = desc.get("sign_in")
        if not isinstance(s, dict):
            raise ConfigError("the world has no sign_in section")
        users = desc["users"]
        accounts = {u["email"].lower() for u in users.values()}
        auto = s.get("auto_approve", [])
        if not isinstance(auto, list) or any(a not in users for a in auto):
            raise ConfigError("sign_in.auto_approve must name accounts of the world")
        expire = str(s.get("expire", "")).lower()
        delivered = s.get("delivered") or {}
        d_address, d_account = str(delivered.get("address", "")).lower(), delivered.get("account")
        if not expire or "@" not in expire or expire in accounts:
            raise ConfigError("sign_in.expire must be an address that is no account")
        if not d_address or "@" not in d_address or d_address in accounts or d_address == expire:
            raise ConfigError("sign_in.delivered.address must be an address that is no account")
        if d_account not in users:
            raise ConfigError("sign_in.delivered.account must name an account of the world")
        if approve_after_s < 0 or expire_after_s <= 0:
            raise ConfigError("approve_after_s must be 0 or more and expire_after_s more than 0")
        return cls(frozenset(auto), expire, d_address, d_account, approve_after_s, expire_after_s)

    def classify(self, world: World, email: str) -> tuple[str, str | None]:
        """(rule, account name): `expire`, `delivered`, `auto` (an auto-approved account), `account` (an account
        approved only by the operator) or `unknown`."""
        address = email.lower()
        if address == self.expire_address:
            return "expire", None
        if address == self.delivered_address:
            return "delivered", self.delivered_account
        name = next((u.name for u in world.users.values() if u.email.lower() == address), None)
        if name is None:
            return "unknown", None
        return ("auto" if name in self.auto_approve else "account"), name


class AppTestLookup(FakeSessionLookup):
    """The fake session lookup with operator overrides of the reported capabilities."""

    def __init__(self, world: World):
        super().__init__(world)
        self.overrides: dict[str, str] = {}

    def capabilities(self, user) -> dict[str, str]:
        caps = super().capabilities(user)
        for name, state in self.overrides.items():
            if name in caps:
                caps[name] = state
        return caps


class AppTestCore(FakeReaderCore):
    """The fake reader core with the sign-in rules; nothing else differs."""

    def __init__(self, world: World, rules: SignInRules, commit: str | None = None):
        super().__init__(world)
        self.rules = rules
        self.commit = commit
        self.timers: set[asyncio.TimerHandle] = set()

    async def health(self) -> dict[str, Any]:
        self._available()
        return {"status": "ok", "commit": self.commit}

    def _prune_logins(self) -> None:
        w, t = self.world, now()
        for rid in [rid for rid, r in w.logins.items() if r.expires_at <= t]:
            del w.logins[rid]
        while len(w.logins) >= MAX_LOGINS:
            del w.logins[next(iter(w.logins))]

    async def start_login(self, email: str, *, origin: str | None, sec_fetch_site: str | None,
                          client_address: str) -> dict[str, Any]:
        self._prune_logins()
        rule, account = self.rules.classify(self.world, email)
        if rule == "delivered":
            email = self.world.users[account].email
        started = await super().start_login(email, origin=origin, sec_fetch_site=sec_fetch_site,
                                            client_address=client_address)
        rid = started["request_id"]
        req = self.world.logins[rid]
        if rule == "expire":
            # From the exact time, not the world's whole second, so a short lifetime is never already over.
            req.expires_at = datetime.now(timezone.utc) + timedelta(seconds=self.rules.expire_after_s)
            started["expires_at"] = iso(req.expires_at)
        elif rule == "delivered":
            self.approve_login(rid)
            req.state = "delivered"  # its code was typed in elsewhere: this client gets no session
        elif rule == "auto":
            self._approve_later(rid)
        return started

    def _approve_later(self, rid: str) -> None:
        if self.rules.approve_after_s == 0:
            self.approve_login(rid)
            return
        loop = asyncio.get_running_loop()

        def fire() -> None:
            self.timers.discard(handle)
            self.approve_login(rid)
        handle = loop.call_later(self.rules.approve_after_s, fire)
        self.timers.add(handle)

    def cancel_timers(self) -> None:
        for h in self.timers:
            h.cancel()
        self.timers.clear()


@dataclass
class Endpoint:
    """The world, the two fakes and the operator's switches."""

    world: World
    rules: SignInRules
    lookup: AppTestLookup
    core: AppTestCore
    origin: str
    capability_names: tuple[str, ...] = field(default=())
    coverage: Any = field(default=None)  # the FakeCoverageCore, set by `run` when the world serves coverage sources

    @classmethod
    def build(cls, desc: dict[str, Any], *, origin: str, approve_after_s: float = 3.0, expire_after_s: float = 30.0,
              login_lifetime_s: float = 900.0, commit: str | None = None) -> "Endpoint":
        rules = SignInRules.from_description(desc, approve_after_s=approve_after_s, expire_after_s=expire_after_s)
        if login_lifetime_s <= 0:
            raise ConfigError("login_lifetime_s must be more than 0")
        world = World.from_description(desc)
        world.reader_origins = (origin,)
        world.login_lifetime = timedelta(seconds=login_lifetime_s)
        lookup = AppTestLookup(world)
        core = AppTestCore(world, rules, commit)
        if DISCOVERY_ORIGIN.fullmatch(origin):
            # Endpoint discovery for a synthetic Deployment whose one cloud endpoint is this origin (keys from the
            # labels app-test-genesis, app-test-root and app-test-instance). An http origin (a local run) cannot be
            # in a catalogue, so the routes are then not served.
            core.discovery = Discovery(origin, label="app-test")
        any_user = next(iter(world.users.values()))
        return cls(world, rules, lookup, core, origin, tuple(lookup.capabilities(any_user)))

    # ---- operator commands (control.py calls these; each returns a JSON-able answer, never a credential) ----

    def _account(self, address: str) -> str:
        address = address.lower()
        name = next((u.name for u in self.world.users.values() if u.email.lower() == address), None)
        if name is None:
            raise ValueError("no account has that address")
        return name

    def approve(self, target: str) -> dict[str, Any]:
        """Approve a pending login request, by its request id or by an account's address (every pending request of
        that account), and answer the confirmation codes the approval made, oldest request first. A request for no
        account cannot be approved."""
        w, t = self.world, now()
        if "@" in target:
            name = self._account(target)
            ids = [rid for rid, r in w.logins.items() if r.user == name and r.state == "pending" and r.expires_at > t]
        else:
            r = w.logins.get(target)
            if r is None or r.expires_at <= t or r.state != "pending":
                raise ValueError("no pending request has that id")
            if r.user is None:
                raise ValueError("that request is for no account and cannot be approved")
            ids = [target]
        codes = [self.core.approve_login(rid) for rid in ids]
        return {"approved": len(ids), "codes": codes}

    def codes(self, target: str) -> dict[str, Any]:
        """The confirmation codes of approved requests not yet confirmed, by request id or by an account's address
        (oldest first): what the account's mailbox would show after its link was confirmed. A code alone signs no
        one in: it works only with its request id, which only the app that asked holds."""
        w, t = self.world, now()
        if "@" in target:
            name = self._account(target)
            reqs = [r for r in w.logins.values() if r.user == name and r.state == "approved" and r.expires_at > t]
        else:
            r = w.logins.get(target)
            if r is None or r.user is None or r.state != "approved" or r.expires_at <= t:
                raise ValueError("no approved request has that id")
            reqs = [r]
        return {"codes": [r.code for r in reqs]}

    def end_sessions(self, address: str) -> dict[str, Any]:
        """End every live session of an account: the facade hears it on the revocation feed and the app sees the
        session revoked."""
        name = self._account(address)
        t = now()
        live = [s for s in self.world.sessions.values() if s.user == name and not s.revoked and s.expires_at > t]
        for s in live:
            self.world.revoke(s, "revoked")
        return {"ended": len(live)}

    def set_capability(self, name: str, state: str) -> dict[str, Any]:
        """Mark a capability `unavailable` or back `available`. `send` is the world's sending switch, so the core
        refuses sends too; every other capability changes only what GET /session reports."""
        if state not in ("available", "unavailable"):
            raise ValueError("state must be available or unavailable")
        if name not in self.capability_names:
            raise ValueError("unknown capability; one of: " + ", ".join(self.capability_names))
        if name == "send":
            self.world.switches["sending"] = "on" if state == "available" else "off"
        elif state == "available":
            self.lookup.overrides.pop(name, None)
        else:
            self.lookup.overrides[name] = state
        return {"capability": name, "state": state}

    def set_core(self, state: str) -> dict[str, Any]:
        """`down`: the core cannot answer (both the session lookup and the reader core); `up`: it answers again."""
        if state not in ("up", "down"):
            raise ValueError("state must be up or down")
        self.core.unavailable = self.lookup.unavailable = state == "down"
        return {"core": state}

    def set_stale(self, state: str) -> dict[str, Any]:
        """`on`: the instance is stale (session lookup draft 11, reader-core draft 18): it issues no grant, accepts none and
        denies a write on an exchanged session 403 `authorization_stale`; its own sign-ins are unaffected. `off`: not."""
        if state not in ("on", "off"):
            raise ValueError("state must be on or off")
        if self.core.discovery is None:
            raise ValueError("this endpoint serves no endpoint discovery")
        self.world.switches["endpoint_stale"] = state
        return {"stale": state}

    def coverage_uploads(self, last: int | None = None) -> dict[str, Any]:
        """The coverage uploads the ingestion stand-in has received, oldest first: its sequence number, the id of the
        source whose credential was presented (None when none matched), the answer's status and code, and the stored
        count. Never the presented credential or its hash."""
        if self.coverage is None:
            raise ValueError("this endpoint serves no coverage sources")
        known = {c["hash"]: s["id"] for s in self.coverage.sources.values() for c in s["credentials"]}
        items = [{"n": n, "source": known.get(_digest(u["credential"])), "status": u["status"], "code": u["code"],
                  "stored": u["stored"]} for n, u in enumerate(self.coverage.uploads, 1)]
        if last is not None:
            items = items[len(items) - last:] if last else []
        return {"uploads": items} if items else {"uploads": [], "message": "no coverage uploads"}

    def status(self) -> dict[str, Any]:
        """Counts and switches only: no request id, credential or session reference."""
        w, t = self.world, now()
        sessions = {u.email: sum(1 for s in w.sessions.values() if s.user == u.name and not s.revoked
                                 and s.expires_at > t) for u in w.users.values()}
        caps = {n: ("unavailable" if (n == "send" and w.switches.get("sending") != "on") else
                    self.lookup.overrides.get(n, "as the world says")) for n in self.capability_names}
        return {"accounts": {u.email: {"fleet": u.fleet, "devices": len(u.devices),
                                       "auto_approve": u.name in self.rules.auto_approve}
                             for u in w.users.values()},
                "reserved": {"expire": self.rules.expire_address, "delivered": self.rules.delivered_address,
                             "delivered_account": w.users[self.rules.delivered_account].email},
                "pending_logins": sum(1 for r in w.logins.values() if r.state == "pending" and r.expires_at > t),
                "live_sessions": sessions, "capabilities": caps,
                "core": "down" if self.core.unavailable else "up",
                **({"stale": w.switches.get("endpoint_stale", "off")} if self.core.discovery is not None else {})}


def load_world(path: str | os.PathLike[str] | None) -> dict[str, Any]:
    with open(path or WORLD_FILE, encoding="utf-8") as f:
        return json.load(f)


class InternalApp:
    """The two stub cores on one loopback port: `/reader/...` and `/coverage-sources/...` are the reader core, the
    rest the session lookup."""

    def __init__(self, lookup_stub: StubCore, core_stub: StubReaderCore):
        self.lookup_stub, self.core_stub = lookup_stub, core_stub

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope["path"].startswith(("/reader/", "/coverage-sources/")):
            return await self.core_stub(scope, receive, send)
        return await self.lookup_stub(scope, receive, send)


def new_service_token() -> str:
    """The service token between the facade and the stubs: random per start, never printed."""
    return secrets.token_urlsafe(32)


def facade_args(core_url: str, token_file: str, origin: str, trusted_proxies: list[str],
                endpoint_discovery: bool = False) -> argparse.Namespace:
    """The options `mecon_reader_backend.__main__.build` takes for a facade over the HTTP adapters."""
    return argparse.Namespace(world=None, core_url=core_url, lookup_url=None, token_file=token_file, lookup_token_file=None,
                              core_timeout_s=5.0, events_margin_s=5.0, lookup_timeout_s=2.0, origin=origin,
                              trusted_proxy=list(trusted_proxies), endpoint_discovery=endpoint_discovery,
                              identity_rate_per_min=600)


async def run(endpoint: Endpoint, *, host: str, port: int, control_socket: str, trusted_proxies: list[str],
              stop: asyncio.Event, ready: asyncio.Future | None = None, tls_cert: str | None = None,
              tls_key: str | None = None) -> None:
    """Serve until `stop` is set. `ready` (if given) gets the facade's base URL once everything listens. With
    `tls_cert` and `tls_key` the facade itself serves TLS (for a client that keeps a Secure cookie only over https,
    with no reverse proxy in front); the internal port stays plain loopback."""
    from .. import __main__ as facade_main
    from .control import serve_control

    token = new_service_token()
    tmp = tempfile.mkdtemp(prefix="mecon-app-test-")  # mode 700
    try:
        token_file = os.path.join(tmp, "service-token")
        fd = os.open(token_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(token)
        reader_stub = StubReaderCore(endpoint.world, token, core=endpoint.core)
        if endpoint.world.coverage:  # the world lists the `coverage_sources` switch: serve the native credentials
            reader_stub.coverage = endpoint.coverage = FakeCoverageCore(endpoint.world)
        internal = InternalApp(StubCore(endpoint.world, token, heartbeat_s=15.0, lookup=endpoint.lookup),
                               reader_stub)
        async with serve(internal, "127.0.0.1", 0, capture_signals=False) as internal_url:
            app, lookup, core = facade_main.build(facade_args(internal_url, token_file, endpoint.origin,
                                                              trusted_proxies,
                                                              endpoint_discovery=endpoint.core.discovery is not None))
            try:
                async with serve_control(endpoint, control_socket):
                    async with serve(app, host, port, log_level="info", capture_signals=False,
                                     proxy_headers=False, ssl_certfile=tls_cert, ssl_keyfile=tls_key) as url:
                        log.warning("app test endpoint: facade on %s, origin %s; synthetic world, sign-in "
                                    "auto-approved after %ss", url, endpoint.origin, endpoint.rules.approve_after_s)
                        if ready is not None and not ready.done():
                            ready.set_result(url)
                        await stop.wait()
            finally:
                # The facade's revocation feed holds a stream open on the internal port: end it before that closes.
                feed = getattr(app.state.sessions, "_feed_task", None)
                if feed is not None:
                    feed.cancel()
                    with contextlib.suppress(BaseException):
                        await feed
                await lookup.aclose()
                await core.aclose()
    finally:
        endpoint.core.cancel_timers()
        shutil.rmtree(tmp, ignore_errors=True)
