"""An Instance Admin's reads of one account (admin-api ``readAccountDiagnostics`` and ``readAccountRequests``): that account's
records and access lines and nobody else's, the filters and the paging, who may read, and the audit entry that is written
before anything is shown."""
import logging
import sqlite3

import pytest

from devices_helpers import tx
from identity_helpers import rig  # noqa: F401
from mecon_core import logring
from mecon_core.db import transaction
from mecon_core.diagnostics import api as diagnostics_api, store
from tokens_world import TokenWorld

DAY = 24 * 3600
RID = "00000000-0000-4000-8000-00000000000{}".format
RECORD = {"at": "2030-01-01T00:00:00.250Z", "kind": "request", "path": "/conversations/{id}", "status": 200,
          "duration_ms": 120, "error_class": None, "request_id": RID(1), "app_version": "1.0.0", "app_build": "100"}
AT = 1893456000.25
PATHS = {"diagnostics": "/admin/diagnostics", "requests": "/admin/requests"}


class DW(TokenWorld):
    def send(self, who, *records):
        r = self.rig.post("/diagnostics/submit", {"caller": self.ref(who), "body": {"records": [
            {**RECORD, **x} for x in records]}})
        assert r.status_code == 200, r.text

    def ask(self, what, of="alice", caller=None, **kw):
        body = {"caller": caller or self.ref("root"), "account_id": self.id.get(of, of), "since": None, "request_id": None,
                "limit": 200, **({"after": None} if what == "diagnostics" else {}), **kw}
        return self.rig.post(PATHS[what], body)

    def builds(self, **kw):
        r = self.ask("diagnostics", **kw)
        assert r.status_code == 200, r.text
        return [x["app_build"] for x in r.json()["records"]], r.json()["next_after"]

    def bearer(self, **token):
        return self.as_token(self.agent("root", **token))

    def audit(self):
        return [(e["actor_id"], e["action"], e["scope"], e["subject_id"]) for e in store.audit_entries(self.c)]


@pytest.fixture
def w(rig):  # noqa: F811
    logger = logging.getLogger("mecon_core")
    before, level = list(logger.handlers), logger.level
    logger.setLevel(logging.INFO)
    world = DW(rig)
    rig.client.app.router.routes += diagnostics_api.admin_routes(rig.identity, logring.attach("mecon_core"))
    yield world
    world.close()
    logger.handlers[:] = before
    logger.setLevel(level)


def line(account, rid=RID(1), name="mecon_core.access", **fields):
    logging.getLogger(name).info("request", extra={"route": "/x", "account": account, "request_id": rid, **fields})


# -- the records ------------------------------------------------------------------------------------------------------

def test_the_records_of_one_account_are_read_as_stored_and_nobody_elses(w):
    w.send("dora", {"app_build": "d"})
    w.send("alice", {}, {"kind": "error", "status": None, "error_class": "URLError.timedOut", "request_id": None})
    r = w.ask("diagnostics")
    now = int(w.rig.clock())
    base = {k: v for k, v in RECORD.items()} | {"received_at": now}
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    assert r.json() == {"records": [
        {"id": "dia-2-0", **base},
        {"id": "dia-2-1", **base, "kind": "error", "status": None, "error_class": "URLError.timedOut", "request_id": None}],
        "next_after": None}
    assert w.builds(of="dora") == (["d"], None) and w.builds(of="carol") == ([], None)


@pytest.mark.parametrize("sent,shown", [
    ("2030-01-01T01:00:00+01:00", "2030-01-01T00:00:00.000Z"), ("1969-12-31T23:59:59.999Z", "1969-12-31T23:59:59.999Z"),
    ("0001-01-01T00:00:00+23:59", "0001-01-01T00:00:00.000Z"), ("9999-12-31T23:59:59-23:59", "9999-12-31T23:59:59.999Z")])
def test_the_time_of_a_record_is_shown_in_utc(w, sent, shown):
    w.send("alice", {"at": sent})
    assert w.ask("diagnostics").json()["records"][0]["at"] == shown


def test_the_filters_match_the_request_and_the_records_own_time(w):
    w.send("alice", {"app_build": "a", "request_id": RID(2)}, {"app_build": "b", "at": "2030-01-01T00:00:01Z"},
           {"app_build": "c", "request_id": None, "at": "2029-12-31T00:00:00Z"})
    w.send("dora", {"app_build": "d", "request_id": RID(2)})
    assert w.builds(request_id=RID(2))[0] == ["a"]
    assert w.builds(since=AT)[0] == ["b"] and w.builds(since=AT - 0.001)[0] == ["a", "b"] and w.builds(since=0)[0] == list("abc")
    assert w.builds(since=AT, request_id=RID(2))[0] == []


def test_reading_on_from_the_cursor_meets_every_record_once_across_batches(w):
    for b in range(3):
        w.send("alice", *({"app_build": f"{b}.{i}"} for i in range(11)))
        w.send("dora", {})
    everything = [f"{b}.{i}" for b in range(3) for i in range(11)]
    for limit in (1, 4, 11, 33):
        seen, after = [], None
        while True:
            page, after = w.builds(limit=limit, after=after)
            assert len(page) <= limit
            seen += page
            if after is None:
                break
        assert seen == everything, limit
    assert w.builds(limit=33) == (everything, None)


def test_a_record_is_shown_for_14_days_though_it_is_not_yet_pruned(w):
    w.send("alice", {})
    batch = w.c.execute("SELECT received_at FROM diagnostics_batches").fetchone()[0]
    for age, shown in ((14 * DAY - 1, 1), (14 * DAY, 0)):
        page = store.read(w.c, w.id["alice"], batch + age, since=None, request_id=None, after=None, limit=10)
        assert len(page["records"]) == shown


# -- the access lines --------------------------------------------------------------------------------------------------

def test_the_access_lines_of_one_accounts_requests_and_no_other_line(w):
    alice = w.id["alice"]
    since = w.ask("requests", limit=1000).json()["through"]
    line(alice, n=1)
    line(w.id["dora"], n=2)
    line(None, n=3)
    line(alice, name="mecon_core.identity", n=4)
    line(alice, RID(2), n=5)

    def ns(**kw):
        r = w.ask("requests", **{"since": since, **kw})
        assert r.status_code == 200
        return [e["fields"].get("n") for e in r.json()["events"]]
    assert ns() == [1, 5] and ns(of="dora") == [2] and ns(of="carol") == []
    assert ns(request_id=RID(2)) == [5] and ns(limit=1) == [1]
    first = w.ask("requests", since=since, limit=1).json()
    assert ns(since=first["through"]) == [5]
    assert set(first) == {"started_at", "held_from", "through", "events"}


# -- the audit ----------------------------------------------------------------------------------------------------------

def test_each_read_is_one_entry_with_ids_only_and_a_refused_read_is_none(w):
    w.send("alice", {})
    w.ask("diagnostics", request_id=RID(1))
    w.ask("requests", caller=w.ref("rho"))
    entries = [(w.id["root"], "diagnostics_read", "account", w.id["alice"]),
               (w.id["rho"], "requests_read", "account", w.id["alice"])]
    assert w.audit() == entries
    for what in PATHS:
        assert w.ask(what, of="acc_none").status_code == 404
        assert w.ask(what, caller=w.ref("alice")).status_code == 403
        assert w.ask(what, limit=0).status_code == 422
    assert w.audit() == entries
    assert RID(1) not in str(w.c.execute("SELECT * FROM diagnostics_audit").fetchall())


@pytest.mark.parametrize("what", PATHS)
def test_without_the_entry_nothing_is_shown(w, what):
    w.send("alice", {"app_version": "seen-1"})
    line(w.id["alice"], app="seen-1")
    w.c.execute("CREATE TRIGGER down BEFORE INSERT ON diagnostics_audit BEGIN SELECT RAISE(ABORT, 'down'); END")
    r = w.ask(what)
    assert (r.status_code, r.json()["code"]) == (503, "core_unavailable") and "seen-1" not in r.text
    w.c.execute("DROP TRIGGER down")
    r = w.ask(what)
    assert r.status_code == 200 and "seen-1" in r.text


def test_an_entry_is_never_changed_or_removed_and_outlives_the_account(w):
    w.ask("diagnostics", of="stella")
    for sql in ("UPDATE diagnostics_audit SET actor_id = 'x'", "DELETE FROM diagnostics_audit"):
        with pytest.raises(sqlite3.IntegrityError), transaction(w.c):
            w.c.execute(sql)
    tx(w.c, lambda c: c.execute("DELETE FROM identity_accounts WHERE account_id = ?", (w.id["stella"],)))
    assert w.audit() == [(w.id["root"], "diagnostics_read", "account", w.id["stella"])]


# -- who may read -------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("what", PATHS)
def test_only_an_instance_admin_reads_and_an_existing_and_a_missing_account_are_refused_alike(w, what):
    for who in ("nora", "alice", "stella"):
        for of in ("alice", "acc_none"):
            r = w.ask(what, of=of, caller=w.ref(who))
            assert (r.status_code, r.json()) == (403, {"code": "forbidden", "retryable": False})
    r = w.ask(what, caller=w.ref(None))
    assert (r.status_code, r.json()["code"]) == (403, "session_ended")
    caller = w.ref("rho")
    assert w.ask(what, caller=caller).status_code == 200
    w.c.execute("UPDATE identity_accounts SET instance_admin = 0 WHERE account_id = ?", (w.id["rho"],))
    assert w.ask(what, caller=caller).status_code == 403


@pytest.mark.parametrize("what", PATHS)
def test_a_token_reads_with_the_admin_area_and_no_fleet(w, what):
    assert w.ask(what, caller=w.bearer(areas=("admin",), access="read")).status_code == 200
    every_other = ("devices", "messaging", "send", "events", "observations", "fleet")
    for token in ({"areas": every_other, "access": "write"}, {"areas": ("admin", "fleet"), "access": "read", "fleet_id": w.north}):
        r = w.ask(what, caller=w.bearer(**token))
        assert (r.status_code, r.json()["code"]) == (403, "forbidden")
    assert [e[0] for e in w.audit()] == [w.id["root"]]


@pytest.mark.parametrize("what", PATHS)
def test_a_role_that_ends_after_the_first_check_reads_nothing_and_writes_no_entry(w, what, monkeypatch):
    caller = w.ref("rho")
    ident = w.rig.identity
    read = ident.read

    async def then_demoted(fn):
        out = await read(fn)
        w.c.execute("UPDATE identity_accounts SET instance_admin = 0 WHERE account_id = ?", (w.id["rho"],))
        return out
    monkeypatch.setattr(ident, "read", then_demoted)
    assert w.ask(what, caller=caller).status_code == 403 and w.audit() == []


@pytest.mark.parametrize("what", PATHS)
@pytest.mark.parametrize("bad", [{"limit": 0}, {"limit": 1001}, {"limit": True}, {"limit": 1.0}, {"since": -1}, {"since": 1e12},
                                 {"since": True}, {"since": "1"}, {"request_id": ""}, {"request_id": "r" * 129},
                                 {"account_id": ""}, {"account_id": None}, {"account_id": "a" * 129}, {"more": 1}])
def test_a_request_that_breaks_the_schema_is_malformed(w, what, bad):
    r = w.ask(what, **bad)
    assert (r.status_code, r.json()["code"]) == (422, "malformed_request") and w.audit() == []


@pytest.mark.parametrize("after", ["", "x", "dia-1", "dia-1-", "dia-1-2x", "dia-1-2\n", "aud-1-2", 7, "dia-" + "9" * 19 + "-1"])
def test_a_cursor_that_is_not_one_is_malformed(w, after):
    assert w.ask("diagnostics", after=after).status_code == 422


@pytest.mark.parametrize("path", PATHS.values())
def test_the_routes_need_the_service_token(w, path):
    r = w.rig.client.post(path, json={"caller": w.ref("root")})
    assert (r.status_code, r.json()) == (401, {"code": "service_unauthorized"})
