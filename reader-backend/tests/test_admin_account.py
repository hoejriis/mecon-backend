"""An Instance Admin's two reads of one account in the facade (``admin_account``): who may read, the query, that nothing is
shown unless the core answered, the merge of the access lines, the adapter's checks, and the contract's cases."""
import json
import logging

import httpx
import pytest
from jsonschema import Draft202012Validator

from mecon_reader_backend import FacadeConfig, create_app
from mecon_reader_backend.admin_account import DIAGNOSTICS, REQUESTS
from mecon_reader_backend.app import COOKIE
from mecon_reader_backend.fakes import FakeEventCore
from mecon_reader_backend.http_events import HttpEventCore, valid_page
from mecon_reader_backend.ports import CoreError
from replay import SAME_ORIGIN
from stub_core import serve
from test_admin_events import (ADMIN, DOC, OWNER, REGISTRY, ROOT, SERVICE_TOKEN, SHARED, T0, C, Rig, assert_error, code, holds,
                               merged, ring_of, run)
from test_http_lookup import Scripted, answer

PATHS = {"readAccountDiagnostics": DIAGNOSTICS, "readAccountRequests": REQUESTS}
RECORD = {"id": "dia-1-0", "received_at": T0, "at": "2027-01-15T08:00:00.250Z", "kind": "request", "path": "/devices",
          "status": 200, "duration_ms": 12, "error_class": None, "request_id": "r-1", "app_version": "1.0", "app_build": "1"}
every_path = pytest.mark.parametrize("path", PATHS.values(), ids=PATHS)


def line(ring, at, account, msg="request", logger="mecon_x.access", **fields):
    r = logging.LogRecord(logger, logging.INFO, "f", 1, msg, (), None)
    r.created = T0 + at
    vars(r).update({"account": account, **fields})
    ring.handle(r)


class AccountRig(Rig):
    def __init__(self, event_core=None):
        super().__init__(event_core)
        self.owner = self.world.users[OWNER].id

    async def read(self, path, user=None, bearer=None, **params):
        async with self.client(user, bearer) as c:
            return await c.get(path, params={k: v for k, v in {"account_id": self.owner, **params}.items() if v is not None})


# ---- who may read ----

@every_path
def test_only_an_instance_admin_reads_and_the_rest_is_refused_before_the_core_is_asked(path):
    rig = AccountRig()
    line(rig.ring, 1, rig.owner, "hidden")
    for who in ({"user": ADMIN}, {"bearer": rig.token().credential}):
        r = run(rig.read(path, **who))
        assert r.status_code == 200 and r.headers["cache-control"] == "no-store" and "set-cookie" not in r.headers
    assert len(rig.events.calls) == len(rig.events.audit) == 2
    for who, status, c in (({}, 401, "unauthenticated"), ({"user": OWNER}, 403, "forbidden"),
                           ({"user": OWNER, "limit": 0}, 403, "forbidden"),
                           ({"bearer": rig.token(areas=("devices", "events", "fleet"), access="write").credential}, 403, "forbidden"),
                           ({"bearer": rig.token(user=OWNER).credential}, 403, "forbidden")):
        r = run(rig.read(path, **who))
        assert_error(r, status, c)
        assert "hidden" not in r.text
    assert len(rig.events.calls) == 2


@every_path
def test_the_cores_refusal_is_the_answer(path):
    rig = AccountRig()
    line(rig.ring, 1, rig.owner, "hidden")
    t = rig.token()
    rig.events.fleet_tokens.add(t.id)
    r = run(rig.read(path, bearer=t.credential))
    assert_error(r, 403, "forbidden")
    assert "hidden" not in r.text
    line(rig.ring, 1, "usr-nobody", "hidden")
    r = run(rig.read(path, user=ADMIN, account_id="usr-nobody"))
    assert_error(r, 404, "not_found")
    assert "hidden" not in r.text and "usr-nobody" not in r.text


class Failing:
    def __init__(self, exc):
        self.exc = exc

    async def account_diagnostics(self, caller, **q):
        if self.exc is None:
            await __import__("asyncio").sleep(60)
        raise self.exc

    account_requests = account_diagnostics


@every_path
@pytest.mark.parametrize("exc", [CoreError("unavailable", "core_unavailable"), None, ConnectionError()],
                         ids=["unavailable", "a stall", "refused connection"])
def test_without_the_core_nobody_is_shown_the_facades_lines(path, exc):
    rig = AccountRig(Failing(exc))
    line(rig.ring, 1, rig.owner, "hidden")
    for who in ({"user": ADMIN}, {"bearer": rig.token().credential}):
        r = run(rig.read(path, **who))
        assert_error(r, 503, "unavailable", retryable=True)
        assert "hidden" not in r.text


@every_path
def test_a_session_that_ended_and_a_rate_limit_keep_their_meaning(path):
    rig = AccountRig(Failing(CoreError("forbidden", "session_ended", retryable=False)))
    r = run(rig.read(path, user=ADMIN))
    assert_error(r, 401, "unauthenticated")
    assert COOKIE in r.headers["set-cookie"]
    r = run(rig.read(path, bearer=rig.token().credential))
    assert_error(r, 401, "unauthenticated")
    assert "set-cookie" not in r.headers
    r = run(AccountRig(Failing(CoreError("throttled", "rate_limited", retry_after_s=7))).read(path, user=ADMIN))
    assert_error(r, 429, "rate_limited", retryable=True)
    assert r.headers["retry-after"] == "7"


# ---- the query and the answer ----

@every_path
@pytest.mark.parametrize("bad", [{"account_id": None}, {"account_id": ""}, {"account_id": "a" * 129}, {"limit": "0"},
                                 {"limit": "1001"}, {"since": "x"}, {"request_id": ""}, {"request_id": "r" * 129},
                                 {"account_id": ["a", "b"]}, {"request_id": ["a", "b"]}])
def test_a_value_that_is_not_valid_is_refused(path, bad):
    rig = AccountRig()
    assert_error(run(rig.read(path, user=ADMIN, **bad)), 422, "invalid_value")
    assert rig.events.calls == []


@pytest.mark.parametrize("after", ["", "x", "dia-1", "dia-1-", "dia-1-2x", "dia-1-\u0661", "dia-1-" + "9" * 19, ["dia-1-1", "dia-1-2"]])
def test_a_cursor_that_is_not_one_is_refused(after):
    rig = AccountRig()
    assert_error(run(rig.read(DIAGNOSTICS, user=ADMIN, after=after)), 422, "invalid_value")
    assert rig.events.calls == []


def test_the_query_reaches_the_core():
    rig = AccountRig()
    assert run(rig.read(DIAGNOSTICS, user=ADMIN)).json() == {"records": [], "next_after": None}
    run(rig.read(DIAGNOSTICS, user=ADMIN, since="5.25", request_id="r", after="dia-1-2", limit="7"))
    run(rig.read(REQUESTS, user=ADMIN))
    run(rig.read(REQUESTS, user=ADMIN, since="5.25", request_id="r", limit="7"))
    empty = {"account_id": rig.owner, "since": None, "request_id": None, "limit": 200}
    full = {"account_id": rig.owner, "since": 5.25, "request_id": "r", "limit": 7}
    assert rig.events.calls == [{**empty, "after": None}, {**full, "after": "dia-1-2"}, empty, full]


def test_the_access_lines_of_that_account_in_both_services_are_one_list_and_no_other_line_is_in_it():
    rig = AccountRig()
    for ring, first in ((rig.core_ring, 1), (rig.ring, 2)):
        line(ring, first, rig.owner, "one", request_id="r-1")
        line(ring, first + 2, "usr-other", "hidden", request_id="r-1")
        line(ring, first + 4, None, "hidden", request_id="r-1")
        line(ring, first + 6, rig.owner, "hidden", logger="mecon_x.identity", request_id="r-1")
        line(ring, first + 8, rig.owner, "two", request_id="r-2")
    rig.clock.at = 20

    def seen(**q):
        b = run(rig.read(REQUESTS, user=ADMIN, **q)).json()
        return [(e["ts"] - T0, e["service"], e["msg"]) for e in b["events"]], b["next_since"]
    both = [(1, "core", "one"), (2, "facade", "one"), (9, "core", "two"), (10, "facade", "two")]
    assert seen() == (both, T0 + 20)
    assert seen(request_id="r-1")[0] == both[:2] and seen(limit=1) == (both[:1], T0 + 1)
    assert seen(since=f"{T0 + 2}")[0] == both[2:]


# ---- the HTTP adapter ----

Q = {"account_id": "usr-2", "since": 5.5, "request_id": "r-1", "limit": 2}
LOG = {"started_at": 1.0, "held_from": 1.0, "through": 9.0, "events": []}
PAGE = {"records": [RECORD, {**RECORD, "id": "dia-1-1"}], "next_after": "dia-1-1"}


def adapter(tmp_path, call, handlers):
    token = tmp_path / "service-token"
    token.write_text(SERVICE_TOKEN + "\n")
    token.chmod(0o600)
    left = list(handlers)

    async def go():
        app, got = Scripted(lambda *a, **k: left.pop(0)(*a, **k)), []
        async with serve(app) as base:
            core = HttpEventCore(base + "/prefix", token, timeout_s=5.0)
            try:
                for _ in handlers:
                    try:
                        got.append(await getattr(core, call)(C, **Q, **({"after": None} if call == "account_diagnostics" else {})))
                    except CoreError as e:
                        got.append((e.kind, e.code, e.retryable))
            finally:
                await core.aclose()
        return got, app.seen
    return run(go(), 60)


@pytest.mark.parametrize("call,path,ok,more", [("account_diagnostics", "/admin/diagnostics", PAGE, {"after": None}),
                                               ("account_requests", "/admin/requests", LOG, {})])
def test_the_adapter_sends_the_query_with_the_service_token_and_keeps_each_refusal(tmp_path, call, path, ok, more):
    down = ("unavailable", "core_unavailable", True)
    got, seen = adapter(tmp_path, call, [
        answer(200, ok), answer(404, code("not_found")), answer(404, {"detail": "Not Found"}), answer(403, code("forbidden")),
        answer(403, code("session_ended")), answer(422, code("malformed_request")), answer(200, {**ok, "more": 1}),
        answer(403, code("not_found")), answer(503, code("core_unavailable", True))])
    assert got == [ok, ("not_found", "not_found", False), down, ("forbidden", "forbidden", False),
                   ("forbidden", "session_ended", False), down, down, down, down]
    assert (seen[0]["method"], seen[0]["path"]) == ("POST", "/prefix" + path)
    assert seen[0]["headers"]["authorization"] == "Bearer " + SERVICE_TOKEN
    assert seen[0]["body"] == {"caller": {"user_id": "usr-1", "session_ref": "ses-1"}, **Q, **more}


@pytest.mark.parametrize("body", [
    None, [], {"records": []}, {**PAGE, "more": 1}, {**PAGE, "records": {}}, {**PAGE, "next_after": "dia-1-0"},
    {"records": [], "next_after": "dia-1-1"}, {"records": [RECORD] * 3, "next_after": None},
    *({"records": [{**RECORD, **x}], "next_after": None} for x in (
        {"text": "x"}, {"id": "1"}, {"id": None}, {"received_at": 1.5}, {"received_at": -1}, {"at": "2027-01-15"}, {"kind": "message"},
        {"path": None}, {"path": "p" * 257}, {"status": 99}, {"status": True}, {"duration_ms": -1}, {"duration_ms": 600_001},
        {"error_class": "e" * 65}, {"request_id": "r" * 37}, {"app_version": ""}, {"app_build": "b" * 33}))])
def test_a_page_of_another_shape_is_not_valid(body):
    assert valid_page(PAGE, 2) and valid_page({"records": [], "next_after": None}, 1)
    assert not valid_page(body, 2)


# ---- the contract's cases (contracts/admin-api/v1/cases/diagnostics.json) ----

CASES = json.loads((ROOT / "cases" / "diagnostics.json").read_text(encoding="utf-8"))["cases"]
OF_THE_CORE = {"dia-04"}  # the 14 days and the end of an account: core/tests/test_diagnostics_admin.py and test_diagnostics.py


class ContractRig(Rig):
    def __init__(self, world):
        super().__init__(FakeEventCore(None))
        self.events.world = self.world
        self.shared = world
        self.events.accounts = set(world["users"])
        self.events.records = world["diagnostics"]
        self.load()

    def load(self):
        log = self.shared["log"]
        self.events.ring, self.events.unavailable = ring_of(log["core"]), not log["core"]["up"]
        self.app = create_app(self.lookup, self.core, FacadeConfig(reader_origins=(SAME_ORIGIN,)),
                              event_core=self.events, log_ring=ring_of(log["facade"]))

    def change(self, step):
        if step["change"] == "audit":
            self.events.audit_down = step["down"]
        else:
            assert step["change"] == "log"
            self.shared["log"][step["id"]].update(step["set"])
            self.load()

    async def step(self, step):
        account = self.shared["users"].get(step["actor"])
        user = None if account is None else ADMIN if account.get("admin") else OWNER
        token, bearer = step.get("token"), None
        if token is not None:
            t = self.token(areas=token["areas"], user=user)
            if token["fleet_id"] is not None:
                self.events.fleet_tokens.add(t.id)
            user, bearer = None, t.credential
        async with self.client(user, bearer) as c:
            return await c.get(PATHS[step["op"]], params={"account_id": step["id"], **step.get("query", {})})


@pytest.mark.parametrize("case", [c for c in CASES if c["id"] not in OF_THE_CORE], ids=lambda c: c["id"])
def test_the_facade_answers_the_contracts_cases(case):
    rig = ContractRig(merged(json.loads(json.dumps(SHARED)), case.get("setup", {})))
    for i, step in enumerate(case["steps"]):
        want = step.get("expect", {})
        if step["do"] == "world":
            rig.change(step)
        elif step["do"] == "peek":
            assert step["what"] == "audit" and len(rig.events.audit) == want["count"]
        elif step["op"] == "readAudit":  # not served here: what the core was asked to write down
            assert [e[1:] for e in rig.events.audit] == [(e["action"], e["subject_id"]) for e in want["body"]["entries"]]
        else:
            r = run(rig.step(step))
            body, where = r.json(), f"{case['id']} step {i + 1}: {r.text}"
            assert r.status_code == want["status"], where
            name = "Error" if "code" in body else {"readAccountDiagnostics": "DiagnosticsPage"}.get(step["op"], "EventPage")
            schema = Draft202012Validator({"$ref": f"urn:admin-api#/components/schemas/{name}"}, registry=REGISTRY)
            assert not list(schema.iter_errors(body)), where
            assert body.get("code") == want.get("code"), where
            assert "retryable" not in want or body["retryable"] is want["retryable"], where
            assert "count" not in want or len(body.get("records", body.get("events"))) == want["count"], where
            assert holds(want.get("body", {}), body), where


def test_the_routes_are_the_documents():
    operations = {(m.upper(), "/api/admin/v1" + p): o["operationId"] for p, item in DOC["paths"].items() for m, o in item.items()
                  if isinstance(o, dict) and "operationId" in o}
    app = Rig().app
    for op, path in PATHS.items():
        assert operations["GET", path] == op
        assert [(r.name, r.methods) for r in app.routes if getattr(r, "path", None) == path] == [(op, {"GET", "HEAD"})]
