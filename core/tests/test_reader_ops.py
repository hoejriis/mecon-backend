"""reader-core listDevices and readEvents on the core (contracts/reader-core/v1): the transport order, the list scoped in
SQL with full pages and signed cursors, a reassignment taking effect on the next call, the event log filtered when it
is read (an older cursor replays nothing about a device the caller no longer holds), authorization_changed to the old
and the new assignee and nobody else, device_status to the assignee only, cursors that were never issued or have aged
out, coalescing, and the long poll.

The world: fleet north (owner nora, who holds no device; olga, an owner who also holds dev_o; members alice, dora and
bram) and fleet south (owner sam, member carol); root, an Instance Admin in no fleet. alice holds dev_a, carol dev_c."""
from __future__ import annotations

import json
import secrets
import threading
import time

import pytest

from devices_helpers import account, assign, device, enrolled, fleet, member, migrated, tx, unassign
from identity_helpers import rig  # noqa: F401
from mecon_core import access
from mecon_core.db import connect
from mecon_core.devices import api as devices_api
from mecon_core.devices import store as dstore
from mecon_core.errors import CoreUnavailable
from mecon_core.identity import store as istore
from mecon_core.messaging import store as mstore

LIST = "/reader/devices/list"
EVENTS = "/reader/events/read"
NOT_FOUND = {"code": "not_found", "retryable": False}
MALFORMED = {"code": "malformed_request", "retryable": False}
SESSION_ENDED = {"code": "session_ended", "retryable": False}
UNAVAILABLE = {"code": "core_unavailable", "retryable": True}
INVALID = {"code": "invalid", "retryable": False}
EXPIRED = {"code": "cursor_expired", "retryable": False}

DEVICE_KEYS = {"id", "role", "label", "capability_evidence", "battery_pct", "reachability", "last_seen",
               "firmware_version", "enrolment_state", "observed_at"}
ENVELOPE_KEYS = {"event_id", "kind", "occurred_at", "resource_id", "version"}


class World:
    def __init__(self, rig):  # noqa: F811
        self.rig = rig
        self.c = connect(rig.core.path("core"))
        self.now = int(rig.clock())
        names = ("alice", "carol", "dora", "bram", "nora", "olga", "sam", "root")
        self.id = {n: account(self.c, n, admin=(n == "root")) for n in names}
        self.north = fleet(self.c, self.id["nora"], "north", self.now)
        self.south = fleet(self.c, self.id["sam"], "south", self.now)
        for n in ("alice", "dora", "bram"):
            member(self.c, self.north, self.id[n], now=self.now)
        member(self.c, self.north, self.id["olga"], "owner", now=self.now)
        member(self.c, self.south, self.id["carol"], now=self.now)
        self.dev = {"a": self.device(self.north, "Alice companion"), "o": self.device(self.north, "Olga companion"),
                    "c": self.device(self.south, "Carol companion"), "n": self.device(self.north, "Spare")}
        assign(self.c, self.dev["a"], self.id["alice"], self.now)
        assign(self.c, self.dev["o"], self.id["olga"], self.now)
        assign(self.c, self.dev["c"], self.id["carol"], self.now)
        self.ref = {n: self.session(n) for n in names}

    def device(self, fleet_id: str, label: str) -> str:
        return device(self.c, fleet_id, label=label, now=self.now)

    def _raw(self, fleet_id: str, label: str, device_id: str | None) -> str:
        device_id = device_id or f"dev_{secrets.token_hex(16)}"
        self.c.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, created_at, updated_at) "
                       "VALUES (?, ?, 'companion', ?, ?, ?)", (device_id, fleet_id, label, self.now, self.now))
        return device_id

    def session(self, name: str) -> dict:
        s = tx(self.c, istore.create_session, self.id[name], self.now)
        return {"user_id": self.id[name], "session_ref": s.session_ref}

    def list(self, who: str, **kw):
        return self.rig.post(LIST, {"caller": self.ref[who], **kw})

    def labels(self, who: str) -> set[str]:
        r = self.list(who)
        assert r.status_code == 200, r.text
        return {d["label"] for d in r.json()["items"]}

    def events(self, who: str, cursor=None, wait_s=0):
        return self.rig.post(EVENTS, {"caller": self.ref[who], "cursor": cursor, "wait_s": wait_s})

    def cursor(self, who: str) -> str:
        r = self.events(who)
        assert r.status_code == 200 and r.json()["events"] == [], r.text
        return r.json()["cursor"]

    def status(self, key: str) -> None:
        tx(self.c, devices_api.record_device_status, self.dev[key], int(self.rig.clock()))

    def reassign(self, key: str, to: str) -> None:
        unassign(self.c, self.dev[key], self.now)
        assign(self.c, self.dev[key], self.id[to], self.now)


@pytest.fixture
def w(rig):  # noqa: F811
    world = World(rig)
    yield world
    world.c.close()


EVERYONE = ("alice", "carol", "dora", "bram", "nora", "olga", "sam", "root")


# -- listDevices ------------------------------------------------------------------------------------------------------

def test_each_caller_lists_only_the_devices_assigned_to_them(w):
    seen = {who: w.labels(who) for who in EVERYONE}
    assert seen == {"alice": {"Alice companion"}, "olga": {"Olga companion"}, "carol": {"Carol companion"},
                    "dora": set(), "bram": set(), "nora": set(), "sam": set(), "root": set()}


def test_a_device_answer_has_the_contracts_shape(w):
    r = w.list("alice")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    body = r.json()
    assert set(body) == {"items", "next_cursor", "as_of"} and body["as_of"].endswith("Z")
    assert all(set(d) == DEVICE_KEYS for d in body["items"])
    assert body["next_cursor"] is None and body["items"] == [{
        "id": w.dev["a"], "role": "companion", "label": "Alice companion", "capability_evidence": {},
        "battery_pct": None, "reachability": "unknown", "last_seen": None, "firmware_version": None,
        "enrolment_state": "not_enrolled", "observed_at": "2030-03-17T17:46:40Z"}]


def listed(w, who: str, key: str) -> dict:
    return next(d for d in w.list(who).json()["items"] if d["id"] == w.dev[key])


def test_reachability_and_last_seen_are_the_last_live_status_held(w):
    t, heard = w.now + 5, "2030-03-17T17:46:45Z"  # later than the record's own change
    for online, source, after, want in ((True, "device", 0, "online"), (True, "device", 600, "online"),
                                        (True, "device", 601, "stale"), (True, "connector", 86400, "online"),
                                        (False, "device", 0, "offline"), (False, "device", 86400, "offline")):
        tx(w.c, lambda c: c.execute("DELETE FROM devices_presence"))
        tx(w.c, devices_api.record_presence, w.dev["a"], online, source, "b:1", t)
        w.rig.clock.t = t + after
        d = listed(w, "alice", "a")
        assert (d["reachability"], d["last_seen"]) == (want, heard), (online, source, after)
        assert d["observed_at"] == "2030-03-17T17:46:40Z"  # the record's own time does not move with a status
        w.rig.clock.t = t
    assert listed(w, "olga", "o")["reachability"] == "unknown"  # never another device's status


def test_a_device_whose_credentials_are_not_accepted_is_never_online():
    held = {"online": True, "said_online": True, "live_at": 1}
    assert [dstore.reachability(held, s) for s in ("active", "revoked", "lost")] == ["online", "offline", "offline"]
    assert dstore.reachability(None, "revoked") == "unknown"


def test_an_enrolled_device_shows_the_version_it_reported(w):
    enrolled(w.c, w.dev["a"], ["health.read"], w.id["nora"])
    d = listed(w, "alice", "a")
    assert (d["enrolment_state"], d["firmware_version"]) == ("enrolled", "0.3.20")
    w.c.execute("UPDATE devices_enrolments SET hello = '{}'")  # one that named no version: null, never a placeholder
    d = listed(w, "alice", "a")
    assert (d["enrolment_state"], d["firmware_version"]) == ("enrolled", None)
    assert listed(w, "olga", "o")["enrolment_state"] == "not_enrolled"


def test_the_transport_checks_come_in_the_contracts_order(w, monkeypatch):
    alice = w.ref["alice"]
    r = w.rig.post(LIST, {"caller": alice}, token="synthetic-wrong-token-" + "x" * 16)
    assert r.status_code == 401 and r.json() == {"code": "service_unauthorized"}
    for bad in ({"caller": alice, "limit": 0}, {"caller": alice, "limit": 201}, {"caller": alice, "limit": True},
                {"caller": alice, "limit": 1.5}, {"caller": alice, "cursor": ""}, {"caller": alice, "cursor": 7},
                {"caller": alice, "cursor": "c" * 513}, {"caller": alice, "extra": 1}, {}, []):
        r = w.rig.post(LIST, bad)
        assert r.status_code == 422 and r.json() == MALFORMED, bad
    for bad in ({"caller": alice, "cursor": None, "wait_s": 26}, {"caller": alice, "cursor": None, "wait_s": -1},
                {"caller": alice, "cursor": "", "wait_s": 0}, {"caller": alice, "wait_s": 0},
                {"caller": alice, "cursor": None, "wait_s": True}, {"caller": alice, "cursor": None, "wait_s": "1"},
                {"caller": alice, "cursor": None}, {"caller": alice, "cursor": None, "wait_s": 0, "x": 1}):
        r = w.rig.post(EVENTS, bad)
        assert r.status_code == 422 and r.json() == MALFORMED, bad
    w.rig.logout(alice["user_id"], alice["session_ref"])

    def down(fn):
        raise CoreUnavailable("degraded (test)")
    monkeypatch.setattr(w.rig.identity, "_read", down)
    for path, body in ((LIST, {"caller": alice}), (EVENTS, {"caller": alice, "cursor": None, "wait_s": 0})):
        r = w.rig.post(path, body)  # unavailable before the (ended) session
        assert r.status_code == 503 and r.json() == UNAVAILABLE and r.headers["retry-after"] == "1"
        assert w.rig.post(path, {**body, "caller": {"user_id": "u"}}).status_code == 422
    monkeypatch.undo()
    for path, body in ((LIST, {"caller": alice}), (EVENTS, {"caller": alice, "cursor": None, "wait_s": 0})):
        r = w.rig.post(path, body)
        assert r.status_code == 403 and r.json() == SESSION_ENDED


def test_another_users_session_ref_or_a_disabled_account_is_session_ended(w):
    forged = {"user_id": w.id["carol"], "session_ref": w.ref["alice"]["session_ref"]}
    assert w.rig.post(LIST, {"caller": forged}).json() == SESSION_ENDED
    tx(w.c, istore.disable, w.id["alice"], w.now)
    assert w.list("alice").json() == SESSION_ENDED
    assert w.labels("dora") == set()  # the system unassignment moved nothing to anyone


def give(w, who: str, n: int, fleet_id=None) -> list[str]:
    """``n`` devices assigned to ``who``, with ids chosen so that out-of-scope devices sort between them."""
    out = []
    for i in range(n):
        d = w._raw(fleet_id or w.north, f"{who} {i}", f"dev_{who}_{2 * i + 1:02d}")
        w._raw(w.north, f"between {i}", f"dev_{who}_{2 * i + 2:02d}")  # in no one's scope
        assign(w.c, d, w.id[who], w.now)
        out.append(d)
    return out


def test_pages_are_full_while_devices_in_scope_remain_and_cursors_hold_only_keys_shown(w):
    mine = sorted(give(w, "dora", 4))
    cursors = access.Cursors.from_file(w.rig.identity.cfg.hmac_key_file)
    with w.rig.core.read() as c:
        dora = access.authorize(c, access.CallerRef(**w.ref["dora"]), "devices.list", now=w.now)
    seen, cursor = [], None
    while True:
        r = w.list("dora", limit=1, **({"cursor": cursor} if cursor else {}))
        assert r.status_code == 200, r.text
        body = r.json()
        assert len(body["items"]) == 1, body  # a page is never short while devices in scope remain
        seen.append(body["items"][0]["id"])
        cursor = body["next_cursor"]
        if cursor is None:
            break
        assert cursors.decode(dora, "listDevices", cursor) == seen[-1]  # only the last key shown, for this list
    assert seen == mine
    r = w.list("dora", limit=3)
    assert [d["id"] for d in r.json()["items"]] == mine[:3] and r.json()["next_cursor"] is not None
    assert [d["id"] for d in w.list("dora", limit=4).json()["items"]] == mine
    assert w.list("dora", limit=4).json()["next_cursor"] is None


def test_a_cursor_from_another_list_another_account_or_changed_is_invalid_never_the_first_page(w):
    give(w, "dora", 2)
    give(w, "bram", 2)
    cursors = access.Cursors.from_file(w.rig.identity.cfg.hmac_key_file)
    with w.rig.core.read() as c:
        dora = access.authorize(c, access.CallerRef(**w.ref["dora"]), "devices.list", now=w.now)
    good = w.list("dora", limit=1).json()["next_cursor"]
    for bad in (cursors.encode(dora, "listContacts", ""), cursors.encode(dora, "listConversations", ""),
                w.list("bram", limit=1).json()["next_cursor"], good[:-2] + ("AA" if good[-2:] != "AA" else "BB"),
                "synthetic_cursor_never_issued", "evc_1"):
        r = w.list("dora", cursor=bad)
        assert r.status_code == 422 and r.json() == INVALID, bad
    assert w.list("dora", cursor=good).status_code == 200


def test_a_reassignment_moves_the_device_on_the_next_call_and_an_old_cursor_shows_none_of_it(w):
    first, second = sorted(give(w, "dora", 2))
    old = w.list("dora", limit=1).json()["next_cursor"]  # dora was shown `first`
    unassign(w.c, second, w.now)
    assign(w.c, second, w.id["bram"], w.now)
    r = w.list("dora", cursor=old)
    assert r.status_code == 200 and r.json()["items"] == [] and r.json()["next_cursor"] is None
    assert [d["id"] for d in w.list("dora").json()["items"]] == [first]
    assert second in {d["id"] for d in w.list("bram").json()["items"]}
    w.reassign("a", "dora")
    assert w.labels("alice") == set() and "Alice companion" in w.labels("dora")


# -- readEvents -------------------------------------------------------------------------------------------------------

def kinds(r) -> list[tuple]:
    assert r.status_code == 200, r.text
    assert set(r.json()) == {"events", "cursor"} and all(set(e) == ENVELOPE_KEYS for e in r.json()["events"])
    return [(e["kind"], e["resource_id"]) for e in r.json()["events"]]


def test_a_read_from_now_is_empty_and_a_caller_with_nothing_is_served(w):
    for who in EVERYONE:
        r = w.events(who)
        assert kinds(r) == [] and r.json()["cursor"].startswith("evc_")


def test_device_status_reaches_the_assignee_and_nobody_else(w):
    cur = {who: w.cursor(who) for who in EVERYONE}
    w.status("a")
    w.status("c")
    got = {who: kinds(w.events(who, cur[who])) for who in EVERYONE}
    assert got == {"alice": [("device_status", w.dev["a"])], "carol": [("device_status", w.dev["c"])],
                   "dora": [], "bram": [], "nora": [], "olga": [], "sam": [], "root": []}


def test_a_reassignment_tells_both_assignees_and_nobody_else(w):
    cur = {who: w.cursor(who) for who in EVERYONE}
    w.reassign("a", "dora")
    got = {who: kinds(w.events(who, cur[who])) for who in EVERYONE}
    assert got == {**{who: [] for who in EVERYONE}, "alice": [("authorization_changed", None)],
                   "dora": [("authorization_changed", None)]}


def test_an_older_cursor_replays_nothing_about_a_device_the_caller_no_longer_holds(w):
    alice_old, dora_old = w.cursor("alice"), w.cursor("dora")
    w.status("a")  # while alice holds it
    w.reassign("a", "dora")
    w.status("a")  # now dora's
    assert kinds(w.events("alice", alice_old)) == [("authorization_changed", None)]
    got = kinds(w.events("dora", dora_old))
    assert got == [("authorization_changed", None), ("device_status", w.dev["a"])]  # coalesced: one per resource
    r = w.events("dora", dora_old)
    statuses = [e for e in r.json()["events"] if e["kind"] == "device_status"]
    assert statuses[0]["event_id"] == r.json()["cursor"]  # the newest change's own envelope, and the cursor past it


def test_one_envelope_per_resource_the_newest_and_the_cursor_past_all(w):
    cur = w.cursor("alice")
    w.status("a")
    w.status("a")
    w.reassign("o", "alice")  # olga loses dev_o; alice gains it: one authorization_changed for alice
    w.status("a")
    r = w.events("alice", cur)
    events = r.json()["events"]
    assert kinds(r) == [("authorization_changed", None), ("device_status", w.dev["a"])]
    assert int(events[-1]["event_id"][4:]) > int(events[0]["event_id"][4:])
    assert r.json()["cursor"] == events[-1]["event_id"]
    assert kinds(w.events("alice", r.json()["cursor"])) == []
    assert all(e["version"] == 1 and e["occurred_at"].endswith("Z") for e in events)


def test_an_event_id_is_a_cursor(w):
    cur = w.cursor("alice")
    w.status("a")
    first = w.events("alice", cur).json()["events"][0]["event_id"]
    w.status("a")
    assert kinds(w.events("alice", first)) == [("device_status", w.dev["a"])]


def test_a_cursor_never_issued_is_cursor_expired(w):
    w.status("a")
    newest = w.events("alice").json()["cursor"]
    n = int(newest[4:])
    for bad in ("synthetic_event_cursor_never_issued", f"evc_{n + 1}", f"evc_0{n}", "evc_-1", f"evc_{n} ",
                "evc_", "EVC_1", "evc_" + "9" * 30):
        r = w.events("alice", bad)
        assert r.status_code == 410 and r.json() == EXPIRED, bad
    assert w.events("alice", newest).status_code == 200


def test_a_cursor_whose_rows_were_pruned_is_cursor_expired_and_the_newest_row_is_kept(w):
    old = w.cursor("alice")
    t = int(w.rig.clock())
    with w.rig.core.read() as c:
        start = mstore.newest(c)
    w.status("a")
    w.status("c")
    gone = tx(w.c, mstore.prune, t + mstore.RETENTION_S + 1)
    assert gone >= 1
    with w.rig.core.read() as c:
        assert mstore.newest(c) == start + 2  # the newest row stays, so positions never restart
    assert w.events("alice", old).json() == EXPIRED
    assert w.events("alice", f"evc_{start + 1}").status_code == 200  # nothing after it was pruned
    assert kinds(w.events("alice")) == []


def test_a_fresh_log_answers_its_first_cursor_and_the_first_event_after_it(tmp_path):
    c = migrated(str(tmp_path / "core.sqlite3"))
    try:
        assert mstore.newest(c) == 0 and mstore.position(c, "evc_0") == 0 and mstore.position(c, "evc_1") is None
        mstore.append(c, "authorization_changed", None, "account", "acc_x", 1)
        assert mstore.position(c, "evc_0") == 0 and mstore.position(c, "evc_1") == 1
    finally:
        c.close()


def test_a_long_poll_answers_as_soon_as_an_event_arrives(w):
    cur = w.cursor("alice")
    timer = threading.Timer(0.3, lambda: w.status("a"))
    started = time.monotonic()
    timer.start()
    try:
        r = w.events("alice", cur, wait_s=5)
    finally:
        timer.join()
    assert kinds(r) == [("device_status", w.dev["a"])]
    assert time.monotonic() - started < 3


def test_a_long_poll_with_nothing_waits_and_answers_empty(w):
    cur = w.cursor("alice")
    w.status("c")  # not alice's
    started = time.monotonic()
    r = w.events("alice", cur, wait_s=1)
    assert kinds(r) == [] and time.monotonic() - started >= 0.9
    assert int(r.json()["cursor"][4:]) > int(cur[4:])  # past what it read, though none of it was hers


def test_a_long_poll_reads_the_scope_as_it_is_on_each_round(w):
    cur = w.cursor("alice")

    def later():
        w.reassign("a", "dora")
        w.status("a")
    timer = threading.Timer(0.3, later)
    timer.start()
    try:
        r = w.events("alice", cur, wait_s=3)
    finally:
        timer.join()
    assert ("device_status", w.dev["a"]) not in kinds(r)


def test_a_session_that_ends_during_a_long_poll_is_session_ended(w):
    cur = w.cursor("alice")
    alice = w.ref["alice"]
    timer = threading.Timer(0.3, lambda: w.rig.logout(alice["user_id"], alice["session_ref"]))
    timer.start()
    try:
        r = w.events("alice", cur, wait_s=3)
    finally:
        timer.join()
    assert r.status_code == 403 and r.json() == SESSION_ENDED


def test_an_aged_out_cursor_and_a_new_read_from_now(w):
    old = w.cursor("alice")
    for _ in range(2):
        tx(w.c, mstore.append, "device_status", w.dev["n"], "device", w.dev["n"], w.now)
    w.c.execute("DELETE FROM messaging_events WHERE seq < (SELECT max(seq) FROM messaging_events)")
    assert w.events("alice", old).json() == EXPIRED
    assert w.events("alice").status_code == 200


def test_record_device_status_refuses_a_device_that_does_not_exist(w):
    with pytest.raises(devices_api.DevicesRefused):
        tx(w.c, devices_api.record_device_status, "dev_" + "0" * 32, w.now)


def test_lookup_reports_devices_and_events_available(w):
    cred = tx(w.c, istore.create_session, w.id["dora"], w.now).credential
    caps = w.rig.lookup(cred).json()["capabilities"]
    assert caps["devices"] == caps["events"] == "available"
    assert len(caps) == 8 and json.dumps(caps).count('"unavailable"') == 5 and caps["push_native"] == "available"
