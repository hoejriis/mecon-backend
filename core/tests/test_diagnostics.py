"""App diagnostics (Reader API draft 29, ``POST /diagnostics``) in the core: the batch against the contract's schema, all
or nothing; the hourly limit per session, which only accepted batches count against; the records kept per account and
dropped after 14 days or with the account; no agent token; and nothing of a batch in an answer, a log line or the
audit. That the check agrees with the contract's schema is tested in ``reader-backend/tests/test_diagnostics.py``, which can
read the document."""
import asyncio
import json
import logging

import pytest

from devices_helpers import tx
from identity_helpers import rig  # noqa: F401
from mecon_core.app import create_app
from mecon_core.diagnostics import store
from mecon_core.identity import store as istore
from tokens_world import TokenWorld

RID = "00000000-0000-4000-8000-000000000001"
RECORD = {"at": "2030-01-01T00:00:00Z", "kind": "request", "path": "/conversations/{id}", "status": 200,
          "duration_ms": 120, "error_class": None, "request_id": RID, "app_version": "1.0.0", "app_build": "100"}
DAY = 24 * 3600


def rec(**kw):
    return {**RECORD, **kw}


class DW(TokenWorld):
    def __init__(self, rig):
        super().__init__(rig)
        self.refs = {}

    def session(self, who):
        if who not in self.refs:
            self.refs[who] = self.ref(who)
        return self.refs[who]

    def send(self, who, *records, body=None, caller=None):
        return self.rig.post("/diagnostics/submit", {"caller": caller or self.session(who), "body": (
            {"records": list(records) or [RECORD]} if body is None else body)})

    def rows(self, who=None):
        return self.c.execute("SELECT r.kind, r.path, r.status, r.duration_ms, r.error_class, r.request_id, "
                              "r.app_version, r.app_build, r.at_ms FROM diagnostics_records r "
                              "JOIN diagnostics_batches b USING (batch_id) WHERE ?1 IS NULL OR b.account_id = ?1 "
                              "ORDER BY b.batch_id, r.seq", (None if who is None else self.id[who],)).fetchall()

    def batches(self):
        return self.c.execute("SELECT count(*) FROM diagnostics_batches").fetchone()[0]


@pytest.fixture
def w(rig):  # noqa: F811
    world = DW(rig)
    yield world
    world.close()


# -- what is stored ----------------------------------------------------------------------------------------------

def test_a_batch_is_stored_in_order_for_the_account_and_answered_with_its_count(w):
    r = w.send("alice", RECORD, rec(kind="stall", path="/events", status=None, duration_ms=600000, request_id=None),
               rec(kind="error", path="/send-attempts", status=503, error_class="URLError.timedOut"))
    assert r.status_code == 200 and r.json() == {"accepted": 3} and r.headers["cache-control"] == "no-store"
    at = 1893456000000
    assert w.rows() == w.rows("alice") == [
        ("request", "/conversations/{id}", 200, 120, None, RID, "1.0.0", "100", at),
        ("stall", "/events", None, 600000, None, None, "1.0.0", "100", at),
        ("error", "/send-attempts", 503, 120, "URLError.timedOut", RID, "1.0.0", "100", at)]
    assert w.c.execute("SELECT account_id, session_ref, received_at FROM diagnostics_batches").fetchall() == [
        (w.id["alice"], w.session("alice")["session_ref"], int(w.rig.clock()))]


@pytest.mark.parametrize("at,ms", [
    ("2030-01-01T01:00:00+01:00", 1893456000000), ("2030-01-01t00:00:00.1239z", 1893456000123),
    ("1969-12-31T23:59:59.999Z", -1), ("0001-01-01T00:00:00+23:59", -62135683140000),
    ("9999-12-31T23:59:59-23:59", 253402387139000)])
def test_the_time_of_a_record_is_kept_as_an_instant(w, at, ms):
    assert w.send("alice", rec(at=at)).status_code == 200
    assert w.rows()[0][-1] == ms


def test_the_records_of_two_accounts_are_kept_apart(w):
    w.send("alice", rec(app_build="a"))
    w.send("dora", rec(app_build="d"))
    assert [r[7] for r in w.rows("alice")] == ["a"] and [r[7] for r in w.rows("dora")] == ["d"]


def test_no_answer_to_any_account_holds_another_accounts_record(w, caplog):
    """The only route that knows the records answers a count; the audit and the log hold nothing of them."""
    caplog.set_level(logging.DEBUG)
    mark = "canary-build-of-alice"
    w.send("alice", rec(app_build=mark))
    answers = [w.send("dora"), w.send("root"), w.send("dora", rec(kind="x")), w.send("alice", rec(app_build=mark))]
    assert [a.status_code for a in answers] == [200, 200, 422, 200] and not any(mark in a.text for a in answers)
    assert mark not in caplog.text
    assert mark not in str(w.c.execute("SELECT * FROM identity_audit").fetchall())


# -- the schema --------------------------------------------------------------------------------------------------

BAD = {
    "not an object": 5, "a list": [], "no records": {}, "records not a list": {"records": {}},
    "no record": {"records": []}, "201 records": {"records": [RECORD] * 201},
    "an unknown top member": {"records": [RECORD], "device": "x"},
    "an unknown record member": {"records": [RECORD, rec(message="x")]},
    "a record not an object": {"records": ["x"]},
    **{f"without {k}": {"records": [{m: v for m, v in RECORD.items() if m != k}]} for k in RECORD},
    **{f"{k}={v!r}"[:60]: {"records": [rec(**{k: v})]} for k, v in [
        ("at", "2030-01-01"), ("at", "2030-01-01T00:00:00"), ("at", "2030-13-01T00:00:00Z"), ("at", 5), ("at", None),
        ("at", "2030-01-01 00:00:00Z"), ("kind", "Phase"), ("kind", None), ("kind", []),
        ("path", "conversations"), ("path", "/conversations/12345"), ("path", "/conversations/"), ("path", "/a?b=c"),
        ("path", "/Fay"), ("path", "/abcdefab-abcd-"), ("path", "/a\n"), ("path", None), ("path", "/" + "a" * 41),
        ("path", ("/" + "a" * 31) * 8 + "/"), ("path", ("/" + "a" * 31) * 8 + "/a"),
        ("status", 99), ("status", 600), ("status", "200"), ("status", True), ("status", 200.5),
        ("duration_ms", -1), ("duration_ms", 600001), ("duration_ms", None), ("duration_ms", False),
        ("error_class", ""), ("error_class", "a b"), ("error_class", "E" * 65), ("error_class", "1E"),
        ("request_id", "x"), ("request_id", RID + "0"), ("request_id", RID + "\n"), ("request_id", 1),
        ("app_version", ""), ("app_version", "1" * 33), ("app_version", None), ("app_build", ""),
        ("app_build", "1" * 33), ("app_build", 100), ("app_build", "\ud800")]},
}


@pytest.mark.parametrize("body", BAD.values(), ids=BAD)
def test_a_batch_that_breaks_the_schema_is_422_and_nothing_of_it_is_stored(w, body):
    r = w.rig.client.post("/diagnostics/submit", headers={**w.rig.auth(), "content-type": "application/json"},
                          content=json.dumps({"caller": w.session("alice"), "body": body}))
    assert r.status_code == 422 and r.json() == {"code": "invalid", "retryable": False}
    assert w.batches() == 0 and w.rows() == []


def test_the_edges_of_the_schema_are_accepted(w):
    good = [rec(status=100), rec(status=599), rec(status=200.0), rec(duration_ms=0), rec(duration_ms=600000),
            rec(path=("/" + "a" * 31) * 8), rec(path="/v1/devices/{device_id}"), rec(path="/" + "a" * 40),
            rec(error_class="E" * 64), rec(request_id=RID.upper()), rec(app_version="1" * 32, app_build="x"),
            rec(app_version="é" * 32)]
    assert w.send("alice", *good).json() == {"accepted": len(good)}
    assert w.send("alice", *[RECORD] * 200).json() == {"accepted": 200}


# -- the limit --------------------------------------------------------------------------------------------------

def test_the_31st_batch_of_an_hour_is_throttled_until_the_oldest_is_an_hour_old(w):
    for _ in range(30):
        assert w.send("alice").status_code == 200
        w.rig.clock.advance(10)
    r = w.send("alice")
    assert r.status_code == 429
    assert r.json() == {"code": "throttled", "retryable": True, "retry_after_s": 3600 - 300}
    w.rig.clock.advance(3600 - 301)
    assert w.send("alice").json()["retry_after_s"] == 1
    w.rig.clock.advance(1)  # the first batch is an hour old, the second is not
    assert w.send("alice").status_code == 200
    assert w.send("alice").json()["retry_after_s"] == 10
    assert w.batches() == 31


def test_a_refused_batch_does_not_count(w):
    for _ in range(29):
        assert w.send("alice").status_code == 200
    for _ in range(3):
        assert w.send("alice", rec(status=1)).status_code == 422
    assert w.send("alice").status_code == 200
    for _ in range(3):
        assert w.send("alice").status_code == 429
    assert w.batches() == 30


def test_the_limit_is_the_sessions(w):
    for _ in range(30):
        w.send("alice")
    assert w.send("alice").status_code == 429
    assert w.send("alice", caller=w.ref("alice")).status_code == 200  # another session of the account
    assert w.send("dora").status_code == 200


def test_a_restart_forgets_no_batch_of_the_hour(w):
    from starlette.testclient import TestClient
    for _ in range(30):
        w.send("alice")
    from mecon_core.identity import api as identity_api
    ident = identity_api.Identity(w.rig.core, w.rig.identity.cfg, clock=w.rig.clock)
    again = TestClient(create_app(w.rig.core, close_on_shutdown=False, identity=ident))
    r = again.post("/diagnostics/submit", headers=w.rig.auth(),
                   json={"caller": w.session("alice"), "body": {"records": [RECORD]}})
    assert r.status_code == 429


def test_a_clock_set_back_never_asks_for_more_than_an_hour(w):
    for _ in range(30):
        w.send("alice")
    w.rig.clock.advance(-DAY)
    assert w.send("alice").json()["retry_after_s"] == 3600


# -- who ---------------------------------------------------------------------------------------------------------

def test_an_agent_token_is_refused_whatever_its_scope_and_nothing_is_stored(w):
    agent = w.agent("root", areas=("devices", "events", "observations", "fleet", "admin"), access="write")
    r = w.send("root", caller={"user_id": w.id["root"], "session_ref": agent["token"]["id"]})
    assert r.status_code == 404 and w.batches() == 0


def test_an_ended_session_and_another_accounts_reference_are_refused(w):
    ref = w.session("alice")
    assert w.send("dora", caller={**w.session("dora"), "session_ref": ref["session_ref"]}).json()["code"] == \
        "session_ended"
    tx(w.c, istore.logout, w.id["alice"], ref["session_ref"], int(w.rig.clock()))
    r = w.send("alice")
    assert (r.status_code, r.json()["code"]) == (403, "session_ended") and w.batches() == 0


def test_a_session_that_ends_between_the_check_and_the_write_stores_nothing(w, monkeypatch):
    ref, check = w.session("alice"), store.check

    def ends_meanwhile(body):
        tx(w.c, istore.logout, w.id["alice"], ref["session_ref"], int(w.rig.clock()))
        return check(body)
    monkeypatch.setattr(store, "check", ends_meanwhile)
    r = w.send("alice")
    assert (r.status_code, r.json()["code"]) == (403, "session_ended") and w.batches() == 0


@pytest.mark.parametrize("body", [{}, {"body": {}}, {"caller": {}}, {"caller": {}, "body": {}, "x": 1}])
def test_a_request_the_facade_would_not_send_is_malformed(w, body):
    if body.get("caller") == {}:
        body = {**body, "caller": w.session("alice")}
    r = w.rig.post("/diagnostics/submit", body)
    assert r.status_code == 422 and r.json()["code"] == "malformed_request"


def test_the_service_token_is_required(w):
    r = w.rig.post("/diagnostics/submit", {"caller": w.session("alice"), "body": {"records": [RECORD]}}, token="x" * 40)
    assert r.status_code == 401 and w.batches() == 0


# -- the retention ----------------------------------------------------------------------------------------------

def test_a_batch_goes_with_its_records_14_days_after_it_was_received(w):
    w.send("alice", RECORD, RECORD)
    w.rig.clock.advance(5)
    w.send("alice", rec(app_build="later", at="1970-01-01T00:00:00Z"))  # its age is the core's clock, not the app's
    t0 = int(w.rig.clock()) - 5
    assert tx(w.c, store.prune, t0 + 14 * DAY - 1) == 0 and len(w.rows()) == 3
    assert tx(w.c, store.prune, t0 + 14 * DAY) == 1
    assert [r[7] for r in w.rows()] == ["later"]
    assert w.c.execute("SELECT count(*) FROM diagnostics_records").fetchone()[0] == 1


def test_the_running_core_drops_what_is_past_the_retention(w):
    w.send("alice")
    w.rig.clock.advance(14 * DAY)
    w.rig.identity.sweep_s = 0.02

    async def serve_a_moment():
        app = create_app(w.rig.core, close_on_shutdown=False, identity=w.rig.identity)
        async with app.router.lifespan_context(app):
            for _ in range(250):
                await asyncio.sleep(0.02)
                if w.batches() == 0:
                    return
    asyncio.run(serve_a_moment())
    assert w.batches() == 0 and w.rows() == []


def test_the_records_go_with_the_account(w):
    w.send("stella")
    w.send("dora")
    w.c.execute("DELETE FROM identity_accounts WHERE account_id = ?", (w.id["stella"],))
    assert w.batches() == 1 and len(w.rows()) == 1 == len(w.rows("dora"))
