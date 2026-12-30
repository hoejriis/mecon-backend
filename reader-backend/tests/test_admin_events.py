"""``GET /api/admin/v1/events`` in the facade: who may read, the query, the merge with the core's events, and the HTTP
adapter. What the ring itself keeps is tested in core/tests/test_events.py (the two copies are one text)."""
import asyncio
import json
import logging
import os
import re
from datetime import timedelta

import httpx
import pytest
import yaml
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

from mecon_reader_backend import FacadeConfig, create_app
from mecon_reader_backend.__main__ import build as build_entry
from mecon_reader_backend.__main__ import parse
from mecon_reader_backend.admin_events import LIMIT_DEFAULT, LIMIT_MAX, PATH, TEXT_MAX, merge
from mecon_reader_backend.app import COOKIE
from mecon_reader_backend.fakes import FakeEventCore, FakeTokenCore, build
from mecon_reader_backend.fakes.world import now
from mecon_reader_backend.http_events import HttpEventCore, valid_answer
from mecon_reader_backend.logring import MAX_SIZE, Ring, to_us
from mecon_reader_backend.ports import Caller, CoreError
from replay import BASE, REPO, SAME_ORIGIN, WORLDS
from stub_core import serve
from test_http_lookup import Scripted, answer

ADMIN, OWNER = "dora", "alice"
SERVICE_TOKEN = "synthetic-service-token-for-event-adapter-tests-51c0"
T0 = 1_800_000_000


def run(coro, bound=30):
    return asyncio.run(asyncio.wait_for(coro, bound))


def record(ring, at, msg="something happened", level=logging.INFO, **fields):
    r = logging.LogRecord("mecon_x.y", level, __file__, 1, msg, (), None)
    r.created = T0 + at
    for k, v in fields.items():
        setattr(r, k, v)
    ring.handle(r)


class Clock:
    def __init__(self, at=0.0):
        self.at = at

    def __call__(self):
        return T0 + self.at


class Rig:
    def __init__(self, event_core=None):
        self.world, self.lookup, self.core = build(WORLDS["worlds"]["fleet-roles"])
        self.world.reader_origins = (SAME_ORIGIN,)
        self.clock = Clock()
        self.ring, self.core_ring = Ring(50, clock=self.clock), Ring(50, clock=self.clock)
        self.events = event_core or FakeEventCore(self.world, self.core_ring)
        self.app = create_app(self.lookup, self.core, FacadeConfig(reader_origins=(SAME_ORIGIN,), core_timeout_s=0.5),
                              token_core=FakeTokenCore(self.world), event_core=self.events, log_ring=self.ring)

    def client(self, user=None, bearer=None):
        c = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url=BASE,
                              headers={"Authorization": "Bearer " + bearer} if bearer else {})
        if user:
            c.cookies.set(COOKIE, self.world.mint_session(user).credential, domain="reader.example.test", path="/")
        return c

    async def get(self, user=None, bearer=None, **params):
        async with self.client(user, bearer) as c:
            return await c.get(PATH, params=params)

    def token(self, areas=("admin",), user=ADMIN, access="read"):
        return self.world.mint_agent_token(user, list(areas), access)


def assert_error(r, status, code, retryable=False):
    assert r.status_code == status, r.text
    body = r.json()
    assert set(body) == {"code", "message", "request_id", "retryable"}
    assert body["code"] == code and body["retryable"] is retryable, body
    assert re.fullmatch(r"req-[0-9]+", body["request_id"])
    assert r.headers["cache-control"] == "no-store"


# ---- who may read ----

def test_an_instance_admin_reads_both_services_events_with_a_session_or_an_admin_token():
    rig = Rig()
    record(rig.core_ring, 1, "device online", device="dev-1")
    record(rig.ring, 2, "core slow", level=logging.WARNING, operation="listDevices")
    rig.clock.at = 3
    for who in ({"user": ADMIN}, {"bearer": rig.token().credential}):
        r = run(rig.get(**who))
        assert r.status_code == 200, r.text
        assert r.headers["cache-control"] == "no-store" and "set-cookie" not in r.headers
        assert r.json() == {
            "events": [{"ts": T0 + 1, "service": "core", "level": "info", "logger": "mecon_x.y", "msg": "device online",
                        "fields": {"device": "dev-1"}},
                       {"ts": T0 + 2, "service": "facade", "level": "warn", "logger": "mecon_x.y", "msg": "core slow",
                        "fields": {"operation": "listDevices"}}],
            "next_since": T0 + 3,
            "sources": [{"service": "core", "state": "ok", "started_at": T0, "held_from": T0},
                        {"service": "facade", "state": "ok", "started_at": T0, "held_from": T0}]}


def test_every_other_caller_is_refused_before_the_core_is_asked():
    rig = Rig()
    record(rig.ring, 1, "hidden")
    assert_error(run(rig.get()), 401, "unauthenticated")
    assert_error(run(rig.get(user=OWNER)), 403, "forbidden")
    assert_error(run(rig.get(bearer="mtk_" + "0" * 64)), 401, "unauthenticated")
    assert_error(run(rig.get(bearer=rig.token(areas=("devices", "events", "fleet"), access="write").credential)), 403, "forbidden")
    assert_error(run(rig.get(bearer=rig.token(user=OWNER).credential)), 403, "forbidden")
    assert rig.events.calls == []


def test_the_cores_refusal_is_the_answer_and_nothing_of_the_facade_is_shown():
    rig = Rig()
    record(rig.ring, 1, "hidden")
    t = rig.token()
    rig.events.fleet_tokens.add(t.id)
    r = run(rig.get(bearer=t.credential))
    assert_error(r, 403, "forbidden")
    assert "hidden" not in r.text


class Failing:
    def __init__(self, exc):
        self.exc = exc

    async def read_events(self, caller, **q):
        if self.exc is None:
            await asyncio.sleep(60)
        raise self.exc


@pytest.mark.parametrize("exc", [CoreError("unavailable", "core_unavailable"), None, ConnectionError()],
                         ids=["unavailable", "a stall", "refused connection"])
def test_without_the_core_a_session_sees_the_facades_events_and_a_token_sees_none(exc):
    rig = Rig(Failing(exc))
    record(rig.ring, 1, "the core cannot be reached")
    r = run(rig.get(user=ADMIN))
    assert r.status_code == 200, r.text
    b = r.json()
    assert [(e["service"], e["msg"]) for e in b["events"]] == [("facade", "the core cannot be reached")]
    assert b["next_since"] is None
    assert b["sources"][0] == {"service": "core", "state": "unavailable", "started_at": None, "held_from": None}
    assert b["sources"][1]["state"] == "ok"
    r = run(rig.get(bearer=rig.token().credential))  # it may name a fleet: only the core knows
    assert_error(r, 503, "unavailable", retryable=True)
    assert "cannot be reached" not in r.text


def test_a_session_that_ended_and_a_rate_limit_keep_their_meaning():
    rig = Rig(Failing(CoreError("forbidden", "session_ended", retryable=False)))
    r = run(rig.get(user=ADMIN))
    assert_error(r, 401, "unauthenticated")
    assert COOKIE in r.headers["set-cookie"]
    r = run(rig.get(bearer=rig.token().credential))
    assert_error(r, 401, "unauthenticated")
    assert "set-cookie" not in r.headers
    for wait, header in ((7, "7"), (None, "60")):
        rig = Rig(Failing(CoreError("throttled", "rate_limited", retry_after_s=wait)))
        r = run(rig.get(bearer=rig.token().credential))
        assert_error(r, 429, "rate_limited", retryable=True)
        assert r.headers["retry-after"] == header


# ---- the query ----

def test_the_query_reaches_the_core_and_narrows_both():
    rig = Rig()
    for ring in (rig.core_ring, rig.ring):
        for at, device, rid in ((1, "dev-1", "req_a"), (2, "dev-2", "req_a"), (3, "dev-1", "req_b"), (4, "dev-1", "req_a")):
            record(ring, at, device=device, request_id=rid)
    rig.clock.at = 5

    def seen(**q):
        return [(e["ts"] - T0, e["service"]) for e in run(rig.get(user=ADMIN, **q)).json()["events"]]
    assert seen(device="dev-2") == [(2, "core"), (2, "facade")]
    assert seen(request_id="req_b") == [(3, "core"), (3, "facade")]
    assert seen(device="dev-1", request_id="req_a", since=f"{T0 + 1}.000001") == [(4, "core"), (4, "facade")]
    assert rig.events.calls[-1] == {"since": T0 + 1.000001, "device": "dev-1", "request_id": "req_a", "limit": 200}
    run(rig.get(user=ADMIN))
    assert rig.events.calls[-1] == {"since": None, "device": None, "request_id": None, "limit": 200}


@pytest.mark.parametrize("query", ["since=x", "since=-1", "since=1e3", "since=", "since=1.0000001", "since=1234567890123",
                                   "since=%D9%A1", "limit=0", "limit=1001", "limit=1.5", "limit=", "limit=%D9%A1", "device=",
                                   "device=" + "d" * 129, "request_id=", "request_id=" + "r" * 129, "limit=1&limit=2"])
def test_a_value_that_is_not_valid_is_refused(query):
    rig = Rig()

    async def go():
        async with rig.client(ADMIN) as c:
            return await c.get(PATH + "?" + query)
    assert_error(run(go()), 422, "invalid_value")
    assert rig.events.calls == []


def test_the_limits_themselves_are_accepted():
    rig = Rig()
    for q in ({"limit": 1}, {"limit": 1000}, {"device": "d" * 128}, {"since": "999999999999.999999"}):
        assert run(rig.get(user=ADMIN, **q)).status_code == 200, q


# ---- the merge ----

def part(through, *times):
    return {"started_at": 0.0, "held_from": 0.0, "through": through,
            "events": [{"ts": t, "level": "info", "logger": "l", "msg": str(t), "fields": {}} for t in times]}


def times(m):
    return [(e["ts"], e["service"]) for e in m["events"]]


def test_an_event_after_the_time_either_answer_is_complete_through_waits_for_the_next_read():
    m = merge(part(10, 1, 9), part(5, 2, 4), since=None, limit=100)
    assert times(m) == [(1, "core"), (2, "facade"), (4, "facade")] and m["next_since"] == 5
    m = merge(part(5, 5), part(10, 5, 6), since=None, limit=100)
    assert times(m) == [(5, "core"), (5, "facade")] and m["next_since"] == 5


def test_a_cut_answer_ends_at_its_last_event_and_never_splits_two_at_the_same_time():
    m = merge(part(9, 1, 3), part(9, 2, 4), since=None, limit=2)
    assert times(m) == [(1, "core"), (2, "facade")] and m["next_since"] == 2
    m = merge(part(9, 1, 3), part(9, 1, 4), since=None, limit=1)
    assert times(m) == [(1, "core"), (1, "facade")] and m["next_since"] == 1
    m = merge(part(9, 1, 3), part(9), since=None, limit=2)  # exactly full, with nothing left out
    assert m["next_since"] == 9


def test_next_since_never_goes_back():
    assert merge(part(5), part(5), since=7.5, limit=5)["next_since"] == 7.5


@pytest.mark.parametrize("limit", [1, 2, 3, 7])
def test_reading_on_from_next_since_meets_every_event_once(limit):
    rig = Rig()
    want = []
    for i in range(12):
        ring, name = (rig.core_ring, "core") if i % 3 else (rig.ring, "facade")
        record(ring, i + 1, f"e{i}")
        want.append((name, f"e{i}"))
    record(rig.core_ring, 20, "both")
    record(rig.ring, 20, "both")
    want += [("core", "both"), ("facade", "both")]
    got, since = [], 0
    for step in range(30):
        rig.clock.at = 30 + step
        b = run(rig.get(user=ADMIN, since=f"{since:.6f}", limit=limit)).json()
        got += [(e["service"], e["msg"]) for e in b["events"]]
        since = b["next_since"]
        if step == 14:
            record(rig.ring, 5, "late")  # logged now, with an old time: it is stamped after what was answered
            want.append(("facade", "late"))
    assert got == want


# ---- the route, and the entry point ----

def test_the_route_is_absent_without_its_ports_and_needs_both():
    world, lookup, core = build(WORLDS["worlds"]["fleet-roles"])
    assert PATH not in [r.path for r in create_app(lookup, core).routes]
    for half in ({"event_core": FakeEventCore(world)}, {"log_ring": Ring(5)}):
        with pytest.raises(ValueError):
            create_app(lookup, core, **half)


def test_it_is_not_among_the_token_operations():
    assert set(Rig().app.state.token_operations) == {"mintToken", "listTokens", "revokeToken"}


def test_the_entry_point_keeps_this_packages_events_and_serves_them(tmp_path, monkeypatch):
    path = tmp_path / "worlds.json"
    path.write_text(json.dumps(WORLDS))
    logger = logging.getLogger("mecon_reader_backend")
    level = logger.level
    logger.setLevel(logging.INFO)
    try:
        app, lookup, _ = build_entry(parse(["--world", str(path), "--name", "fleet-roles", "--log-ring", "3"]))
        for i in range(5):
            logging.getLogger("mecon_reader_backend.app").info("line %s", i)

        async def go():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=BASE) as c:
                c.cookies.set(COOKIE, lookup.world.mint_session(ADMIN).credential, domain="reader.example.test", path="/")
                return await c.get(PATH)
        b = run(go()).json()
    finally:
        logger.setLevel(level)
        for h in [h for h in logger.handlers if isinstance(h, Ring)]:
            logger.removeHandler(h)
    assert [e["msg"] for e in b["events"] if e["service"] == "facade"] == ["line 2", "line 3", "line 4"]
    assert b["sources"][1]["held_from"] > b["sources"][1]["started_at"]


def test_the_ring_size_option(monkeypatch, capsys):
    assert parse(["--world", "x"]).log_ring == 2000
    monkeypatch.setenv("MECON_READER_LOG_RING", "9")
    assert parse(["--world", "x"]).log_ring == 9
    for bad in ("0", str(MAX_SIZE + 1)):
        with pytest.raises(SystemExit):
            parse(["--world", "x", "--log-ring", bad])


# ---- the contract's cases (contracts/admin-api/v1/cases/events.json) ----

ROOT = REPO / "contracts" / "admin-api" / "v1"
DOC = yaml.safe_load((ROOT / "openapi.yaml").read_text(encoding="utf-8"))
REGISTRY = Registry().with_resource("urn:admin-api", Resource.from_contents(DOC, default_specification=DRAFT202012))
CASES = json.loads((ROOT / "cases" / "events.json").read_text(encoding="utf-8"))["cases"]
SHARED = json.loads((ROOT / "cases" / "world.json").read_text(encoding="utf-8"))["world"]


def merged(base, patch):
    if not (isinstance(base, dict) and isinstance(patch, dict)):
        return patch
    return {**base, **{k: merged(base[k], v) if k in base else v for k, v in patch.items()}}


def holds(want, have):
    if isinstance(want, dict):
        return isinstance(have, dict) and all(k in have and holds(v, have[k]) for k, v in want.items())
    if isinstance(want, list):
        return isinstance(have, list) and len(want) == len(have) and all(map(holds, want, have))
    return want == have


def ring_of(service):
    """A ring that holds what the case's world says the service holds."""
    ring = Ring(50, clock=lambda: service["through"])
    ring.started_us, ring._held_from, ring._last = to_us(service["started_at"]), to_us(service["held_from"]), 0
    for e in service["events"]:
        r = logging.LogRecord(e["logger"], getattr(logging, e["level"].upper().replace("WARN", "WARNING")), "f", 1, e["msg"], (), None)
        r.created = e["ts"]
        vars(r).update(e["fields"])
        ring.handle(r)
    return ring


class ContractRig(Rig):
    """The case's accounts: an Instance Admin, or not. Its services' logs are given to the two rings."""

    def __init__(self, world):
        super().__init__()
        self.shared = world
        self.load()

    def load(self):
        log = self.shared["log"]
        self.events.ring, self.events.unavailable = ring_of(log["core"]), not log["core"]["up"]
        self.app = create_app(self.lookup, self.core, FacadeConfig(reader_origins=(SAME_ORIGIN,)),
                              event_core=self.events, log_ring=ring_of(log["facade"]))

    async def step(self, step):
        account = self.shared["users"].get(step["actor"])
        signed_in = account is not None and not account.get("disabled")
        user = ADMIN if signed_in and account.get("admin") else OWNER
        token = step.get("token")
        if token is None:
            return await self.get(user=user if signed_in else None, **step.get("query", {}))
        t = self.token(areas=token["areas"], user=user)
        t.revoked = not signed_in  # the core ends the tokens of a disabled account
        if token["fleet_id"] is not None:
            self.events.fleet_tokens.add(t.id)
        return await self.get(bearer=t.credential, **step.get("query", {}))


@pytest.mark.parametrize("case", CASES, ids=[c["id"] for c in CASES])
def test_the_facade_answers_the_contracts_cases(case):
    rig = ContractRig(merged(json.loads(json.dumps(SHARED)), case.get("setup", {})))
    for i, step in enumerate(case["steps"]):
        if step["do"] == "world":
            kind = {"log": "log", "user": "users"}[step["change"]]
            rig.shared[kind][step["id"]].update(step["set"])
            rig.load()
            continue
        assert (step["do"], step["op"]) == ("call", "readEvents")
        r, want = run(rig.step(step)), step["expect"]
        where = f"{case['id']} step {i + 1}: {r.text}"
        assert r.status_code == want["status"], where
        body = r.json()
        name = "Error" if "code" in body else "EventPage"
        schema = Draft202012Validator({"$ref": f"urn:admin-api#/components/schemas/{name}"}, registry=REGISTRY)
        assert not list(schema.iter_errors(body)), where
        assert body.get("code") == want.get("code"), where
        assert "retryable" not in want or body["retryable"] is want["retryable"], where
        assert holds(want.get("body", {}), body), where


def test_the_route_is_the_documents():
    operations = {(m.upper(), "/api/admin/v1" + p): o for p, item in DOC["paths"].items() for m, o in item.items()}
    op = operations["GET", PATH]
    assert op["operationId"] == "readEvents" and set(op["responses"]) == {"200", "401", "403", "422", "503"}
    by = {p["name"]: p["schema"] for p in op["parameters"]}
    assert (by["limit"]["default"], by["limit"]["maximum"], by["device"]["maxLength"]) == (LIMIT_DEFAULT, LIMIT_MAX, TEXT_MAX)


# ---- the HTTP adapter ----

C = Caller(session_ref="ses-1", user_id="usr-1", display_name="D", role="instance_admin", break_glass=False,
           capabilities={"admin": "available"}, expires_at=now() + timedelta(hours=1))
Q = {"since": 1.5, "device": "dev-1", "request_id": None, "limit": 2}
UNAVAILABLE = ("unavailable", "core_unavailable", True, None)
OK = part(9.0, 1.0, 2.0)


def adapter(tmp_path, handlers, timeout_s=2.0):
    token = tmp_path / "core.token"
    token.write_text(SERVICE_TOKEN + "\n")
    os.chmod(token, 0o600)
    pending = list(handlers)

    async def handler(req, receive, send):
        await pending.pop(0)(req, receive, send)

    async def go():
        app, got = Scripted(handler), []
        async with serve(app) as base:
            core = HttpEventCore(base + "/prefix", token, timeout_s=timeout_s)
            try:
                for _ in handlers:
                    try:
                        got.append(await core.read_events(C, **Q))
                    except CoreError as e:
                        got.append((e.kind, e.code, e.retryable, e.retry_after_s))
            finally:
                await core.aclose()
        return got, app.seen
    return run(go(), 60)


def test_the_adapter_sends_the_caller_and_the_query_with_the_service_token(tmp_path):
    got, seen = adapter(tmp_path, [answer(200, OK)])
    assert got == [OK]
    assert (seen[0]["method"], seen[0]["path"]) == ("POST", "/prefix/admin/events")
    assert seen[0]["headers"]["authorization"] == "Bearer " + SERVICE_TOKEN
    assert seen[0]["body"] == {"caller": {"user_id": "usr-1", "session_ref": "ses-1"}, **Q}


def code(c, retryable=False, **extra):
    return {"code": c, "retryable": retryable, **extra}


ANSWERS = [
    ("the session ended", 401, code("unauthenticated"), ("forbidden", "session_ended", False, None)),
    ("the session ended, as the core says it", 403, code("session_ended"), ("forbidden", "session_ended", False, None)),
    ("forbidden", 403, code("forbidden"), ("forbidden", "forbidden", False, None)),
    ("rate limited", 429, code("rate_limited", True, retry_after_s=12), ("throttled", "rate_limited", True, 12)),
    ("our service token was refused", 401, code("service_unauthorized"), UNAVAILABLE),
    ("an older core", 404, code("not_found"), UNAVAILABLE),
    ("a code its status does not carry", 404, code("forbidden"), UNAVAILABLE),
    ("a bug of this adapter", 422, code("malformed_request"), UNAVAILABLE),
    ("the core is down", 503, code("core_unavailable", True), UNAVAILABLE),
    ("not JSON", 200, b"<html>", UNAVAILABLE),
    ("a status with no code", 500, {}, UNAVAILABLE),
    ("more than was asked for", 200, part(9.0, 1.0, 2.0, 3.0), UNAVAILABLE),
]


def test_each_answer_of_the_core_keeps_its_meaning(tmp_path):
    got, _ = adapter(tmp_path, [answer(status, body) for _, status, body, _ in ANSWERS])
    assert {n: g for (n, _, _, want), g in zip(ANSWERS, got) if g != want} == {}


def test_a_wait_only_in_the_header_is_kept(tmp_path):
    got, _ = adapter(tmp_path, [answer(429, code("rate_limited", True), extra=[(b"retry-after", b"33")])])
    assert got == [("throttled", "rate_limited", True, 33)]


def test_a_core_that_stalls_is_unavailable_within_the_timeout(tmp_path):
    async def stall(req, receive, send):
        await asyncio.sleep(5)
    assert adapter(tmp_path, [stall], timeout_s=0.3)[0] == [UNAVAILABLE]


def broken(**changes):
    return {**OK, **changes}


def event(**changes):
    return broken(events=[{**OK["events"][0], **changes}])


@pytest.mark.parametrize("body", [
    None, [], {k: v for k, v in OK.items() if k != "through"}, broken(more=1), broken(through=None), broken(through=True),
    broken(started_at="1"), broken(held_from=-1), broken(events={}), part(9.0, 2.0, 1.0), part(9.0, 1.0, 1.0), part(1.5, 1.0, 2.0),
    event(level="debug"), event(fields=[]), event(fields={"a": {}}), event(msg=None), event(logger=1), event(ts="1"), event(more=1)])
def test_an_answer_of_another_shape_is_not_valid(body):
    assert valid_answer(OK, 2) and valid_answer(part(2.0, 1.0, 2.0), 2) and valid_answer(part(9.0), 2)
    assert not valid_answer(body, 2)


def test_a_real_ring_answer_is_valid():
    ring = Ring(5)
    ring.handle(logging.LogRecord("a", logging.CRITICAL, "f", 1, "m", (), None))
    assert valid_answer(ring.read(limit=5), 5) and ring.read(limit=5)["events"][0]["level"] == "error"
