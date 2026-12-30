"""A Fleet Owner's offer of a device to an account and its withdrawal (``device.offer`` and ``device.offer_withdraw``,
``jobs.dm`` and ``devices.offers``) and the list of a device's offers (``listDeviceAssignmentOffers``), against a real SQLite core with every module at its head and the real
resolver.

The contract's own cases (``off-01``, ``off-02``, ``off-03``, ``off-05``, ``off-07``, ``off-17``) are replayed in
``test_devices_enrolment_cases.py``. Here is what they leave out: the audit entries, what an apply checks again, an audit
that is down half way, a broker login that must stay, who may read the list of a revoked or removed device, and the
schema's own rules. Every account and id is made up.
"""
from __future__ import annotations

import sqlite3
import time

import pytest

from devices_helpers import T0, assign, device, tx, unassign
from mecon_core.devices import api as devices_api
from mecon_core.devices import store as dstore
from mecon_core.identity import store as istore
from test_device_lifecycle import ACTIONS, OPS, bw, change, login_state  # noqa: F401 (bw: a fixture)
from test_jobs_dm_routes import World, rig, w  # noqa: F401 (rig and w: fixtures)

WEEK = 604800


def offer(w: World, who=None, to=None, device_id=None, **more):
    return w.preview(who or w.owner, device_id or w.d2, "device.offer", account_id=to or w.member, **more)


def offered(w: World, who=None, to=None, key="k-1", **more) -> dict:
    """A preview and its apply; the offer."""
    status, p = offer(w, who, to, **more)
    assert status == 200, p
    status, a = w.apply(who or w.owner, p, key=key)
    assert status == 202, a
    return a["offer"]


def offers(w: World, who=None, device_id=None):
    return w.post(who or w.owner, "offers/list", device_id=device_id or w.d2)


def stored(w: World) -> list[tuple]:
    return w.rows("SELECT seq, account_id, state FROM devices_offers ORDER BY seq")


def entries(w: World) -> list[tuple]:
    return w.rows("SELECT actor, action, fleet_id, device_id, account_id, preview_id, offer_id, replaced_by_offer_id, job_id "
                  "FROM devices_audit ORDER BY seq")


def revision(w: World, device_id: str) -> int:
    return w.rows("SELECT revision FROM devices_devices WHERE device_id = ?", device_id)[0][0]


# -- the offer ------------------------------------------------------------------------------------------------------------

def test_an_offer_is_made_audited_by_ids_and_changes_nothing_of_the_device(w):
    before = revision(w, w.d2)
    status, p = offer(w)
    assert status == 200 and stored(w) == [] and entries(w) == []
    assert p["change"] == {"offer_account_id": w.member, "offer_expires_at": T0 + WEEK, "withdraws_offer_id": None}
    status, a = w.apply(w.owner, p)
    want = {"id": "aoff-1", "device_id": w.d2, "account_id": w.member, "offered_by": w.owner, "state": "pending",
            "created_at": T0, "expires_at": T0 + WEEK}
    assert status == 202 and set(a) == {"preview_id", "device_rev", "audit_id", "job", "offer"}
    assert (a["job"], a["offer"], a["device_rev"]) == (None, want, before) and revision(w, w.d2) == before
    assert w.jobs() == [] and w.rows("SELECT 1 FROM devices_assignments WHERE device_id = ?", w.d2) == []
    assert entries(w) == [(w.owner, "offer_made", w.north, w.d2, w.member, "prv-1", "aoff-1", None, None)]
    assert offers(w) == (200, {"device_id": w.d2, "items": [want]})


def test_a_replay_answers_the_first_answer_and_makes_no_second_offer(w):
    _, p = offer(w)
    _, first = w.apply(w.owner, p)
    w.rig.clock.advance(400)  # the preview's time is up; a replay is answered before that is looked at
    assert w.apply(w.owner, p) == (200, first) and len(stored(w)) == 1 and len(entries(w)) == 1
    assert w.apply(w.owner, p, key="k-2")[1]["code"] == "preview_consumed"


def test_an_offer_is_not_made_without_its_confirmation(w):
    _, p = offer(w)
    assert w.apply(w.owner, p, token=False)[1]["code"] == "confirmation_required"
    assert w.apply(w.owner, p, token="ct_" + "0" * 32)[1]["code"] == "confirmation_invalid"
    assert stored(w) == [] and entries(w) == []


def test_an_offer_is_the_changes_of_an_owner_of_the_fleet_at_its_apply_too(w):
    for who, code in ((w.member, "forbidden"), (w.other_owner, "not_found")):
        assert offer(w, who)[1]["code"] == code
    _, p = offer(w, w.owner2)
    tx(w.c, dstore.grant_role, w.north, w.owner2, "member", T0)
    assert w.apply(w.owner2, p)[1]["code"] == "forbidden" and stored(w) == []


@pytest.mark.parametrize("body", [
    {}, {"account_id": ""}, {"account_id": ".."}, {"account_id": "a b"}, {"account_id": 5}, {"account_id": None},
    {"account_id": "x", "address": "a@example.org"}, {"account_id": "x", "note": "hello"},
    {"account_id": "x", "expires_in_s": True}, {"account_id": "x", "expires_in_s": None},
    {"account_id": "x", "expires_in_s": WEEK + 1}, {"account_id": "x", "expires_in_s": 299},
    {"address": "a@example.org", "expires_in_s": 1}])
def test_a_request_that_is_not_an_offers_is_an_invalid_value(w, body):
    assert w.preview(w.owner, w.d2, "device.offer", **body) == (422, {"code": "invalid_value", "retryable": False})
    assert w.previews() == []


def test_an_offer_to_an_address_is_not_enabled_and_says_nothing_of_the_address(w):
    got = [w.preview(w.owner, w.d2, "device.offer", address=a) for a in ("member@example.org", "nobody@example.org")]
    assert got == [(501, {"code": "not_enabled", "retryable": False})] * 2 and w.previews() == []


def test_an_account_named_only_in_another_fleet_is_not_of_this_one(w):
    assert offer(w, to=w.other_owner) == (422, {"code": "user_not_in_fleet", "retryable": False})
    assert offer(w, to=w.owner2)[0] == 200  # a co-owner can hold a device of the fleet


# -- what an apply checks again ---------------------------------------------------------------------------------------------

def test_an_account_that_left_the_fleet_or_was_disabled_after_the_preview_is_not_offered_the_device(w):
    _, p = offer(w)
    tx(w.c, dstore.remove_role, w.north, w.member, T0)
    assert w.apply(w.owner, p)[1]["code"] == "user_not_in_fleet"
    _, p = offer(w, to=w.owner2)
    tx(w.c, istore.disable, w.owner2, T0)
    assert w.apply(w.owner, p)[1]["code"] == "user_not_in_fleet" and stored(w) == []


def test_an_account_that_reached_five_devices_after_the_preview_is_not_offered_a_sixth(w):
    devs = [device(w.c, w.north, label=f"m{i}") for i in range(5)]
    for d in devs[:4]:
        assign(w.c, d, w.member)
    _, p = offer(w)
    assign(w.c, devs[4], w.member)
    assert w.apply(w.owner, p) == (409, {"code": "assignment_limit", "retryable": False}) and stored(w) == []
    unassign(w.c, devs[0])  # an ended assignment is not counted
    assert w.apply(w.owner, p)[0] == 202


def test_a_device_assigned_after_the_preview_makes_it_stale(w):
    _, p = offer(w)
    assign(w.c, w.d2, w.user)
    assert w.apply(w.owner, p)[1]["code"] == "stale_preview" and stored(w) == []
    assert offer(w) == (409, {"code": "device_assigned", "retryable": False})


def test_an_apply_checks_the_account_before_the_confirmation(w):
    _, p = offer(w)
    tx(w.c, dstore.remove_role, w.north, w.member, T0)
    assert w.apply(w.owner, p, token=False)[1]["code"] == "user_not_in_fleet"


# -- one pending offer per device -------------------------------------------------------------------------------------------

def test_a_newer_offer_withdraws_the_older_and_both_are_audited(w):
    offered(w)
    w.rig.clock.advance(10)
    new = offered(w, w.owner2, w.user, key="k-2")
    assert new["id"] == "aoff-2" and stored(w) == [(1, w.member, "withdrawn"), (2, w.user, "pending")]
    items = offers(w)[1]["items"]
    assert [i["id"] for i in items] == ["aoff-2", "aoff-1"]
    assert items[1]["withdrawn_at"] == T0 + 10 and "withdrawn_at" not in items[0] and "answered_at" not in items[1]
    assert entries(w)[1:] == [
        (w.owner2, "offer_made", w.north, w.d2, w.user, "prv-2", "aoff-2", None, None),
        (w.owner2, "offer_withdrawn", w.north, w.d2, w.member, "prv-2", "aoff-1", "aoff-2", None)]


def test_an_offer_made_or_replaced_since_a_preview_makes_it_stale(w):
    _, none_yet = offer(w)
    offered(w)
    _, names_first = offer(w)
    assert names_first["change"]["withdraws_offer_id"] == "aoff-1"
    offered(w, key="k-2")
    for i, p in enumerate((none_yet, names_first)):
        assert w.apply(w.owner, p, key=f"s-{i}")[1]["code"] == "stale_preview"
    assert [s for _, _, s in stored(w)] == ["withdrawn", "pending"]


def test_an_offer_of_another_device_is_left_alone(w):
    offered(w)
    d = device(w.c, w.north, label="four")
    assert offer(w, device_id=d)[1]["change"]["withdraws_offer_id"] is None
    offered(w, device_id=d, key="k-2")
    assert [s for _, _, s in stored(w)] == ["pending", "pending"]


# -- a Fleet Owner's withdrawal ---------------------------------------------------------------------------------------------

def withdrawal(w: World, offer_id="aoff-1", who=None, device_id=None, **more):
    return w.preview(who or w.owner, device_id or w.d2, "device.offer_withdraw", offer_id=offer_id, **more)


def test_a_co_owner_withdraws_an_offer_and_it_is_audited_and_changes_nothing_of_the_device(w):
    offered(w)
    before = revision(w, w.d2)
    w.rig.clock.advance(10)
    status, p = withdrawal(w, who=w.owner2)
    assert status == 200 and p["change"] == {"offer_id": "aoff-1", "offer_account_id": w.member}
    assert stored(w) == [(1, w.member, "pending")] and len(entries(w)) == 1  # a preview withdraws nothing
    status, a = w.apply(w.owner2, p)
    assert status == 202 and a["job"] is None and a["device_rev"] == before == revision(w, w.d2)
    assert a["offer"] == {"id": "aoff-1", "device_id": w.d2, "account_id": w.member, "offered_by": w.owner,
                          "state": "withdrawn", "created_at": T0, "expires_at": T0 + WEEK, "withdrawn_at": T0 + 10}
    assert offers(w)[1]["items"] == [a["offer"]] and w.jobs() == []
    assert entries(w)[1:] == [(w.owner2, "offer_withdrawn", w.north, w.d2, w.member, "prv-2", "aoff-1", None, None)]
    assert w.apply(w.owner2, p) == (200, a) and len(entries(w)) == 2  # the replay withdraws nothing again
    assert offer(w)[1]["change"]["withdraws_offer_id"] is None  # the device can be offered again


@pytest.mark.parametrize("offer_id, status, code", [
    ("aoff-9", 404, "not_found"), ("aoff-0", 404, "not_found"), ("other", 404, "not_found"),
    ("aoff-" + "9" * 30, 404, "not_found"), ("", 422, "invalid_value"), ("a b", 422, "invalid_value"),
    (5, 422, "invalid_value"), (None, 422, "invalid_value")])
def test_an_offer_that_does_not_exist_is_not_found_and_a_bad_id_is_an_invalid_value(w, offer_id, status, code):
    offered(w)
    assert withdrawal(w, offer_id) == (status, {"code": code, "retryable": False}) and len(w.previews()) == 1


def test_a_withdrawal_names_an_offer_and_nothing_else(w):
    offered(w)
    assert w.preview(w.owner, w.d2, "device.offer_withdraw")[1]["code"] == "invalid_value"
    assert withdrawal(w, reason="x")[1]["code"] == "invalid_value"


def test_an_offer_of_another_device_is_not_found(w):
    offered(w)
    d = device(w.c, w.north, label="four")
    assert withdrawal(w, device_id=d)[1]["code"] == "not_found" and stored(w)[0][2] == "pending"


def test_only_an_owner_of_the_fleet_withdraws_an_offer_and_the_right_is_asked_again_at_the_apply(w):
    offered(w, w.owner2)
    for who, code in ((w.member, "forbidden"), (w.other_owner, "not_found")):  # the account offered it declines instead
        assert withdrawal(w, who=who)[1]["code"] == code
    _, p = withdrawal(w, who=w.owner2)
    tx(w.c, dstore.grant_role, w.north, w.owner2, "member", T0)  # the offerer has no right of their own over the offer
    assert w.apply(w.owner2, p)[1]["code"] == "forbidden" and stored(w)[0][2] == "pending"


@pytest.mark.parametrize("close, code", [
    ("state = 'withdrawn', withdrawn_at = 1", "offer_withdrawn"), ("state = 'accepted', answered_at = 1", "offer_answered"),
    ("state = 'declined', answered_at = 1", "offer_answered"), ("state = 'expired'", "offer_expired")])
def test_an_offer_no_longer_pending_is_refused_by_its_state_at_the_preview_and_at_the_apply(w, close, code):
    offered(w)
    _, p = withdrawal(w)
    w.c.execute(f"UPDATE devices_offers SET {close}")
    assert w.apply(w.owner, p, key="k-2", token=False) == (409, {"code": code, "retryable": False})  # before the confirmation
    assert withdrawal(w) == (409, {"code": code, "retryable": False}) and len(entries(w)) == 1


def test_an_offer_whose_time_is_up_is_not_withdrawn(w):
    offered(w, expires_in_s=300)
    w.rig.clock.advance(299)
    _, p = withdrawal(w)
    w.rig.clock.advance(1)
    assert w.apply(w.owner, p, key="k-2")[1]["code"] == "offer_expired" and withdrawal(w)[1]["code"] == "offer_expired"


def test_a_withdrawal_needs_its_confirmation_and_an_audit(w):
    offered(w)
    _, p = withdrawal(w)
    assert w.apply(w.owner, p, key="k-2", token=False)[1]["code"] == "confirmation_required"
    w.c.execute("CREATE TRIGGER test_down BEFORE INSERT ON devices_audit BEGIN SELECT RAISE(ABORT, 'down'); END")
    assert w.apply(w.owner, p, key="k-2") == (503, {"code": "unavailable", "retryable": True})
    assert stored(w)[0][2] == "pending"
    w.c.execute("DROP TRIGGER test_down")
    assert w.apply(w.owner, p, key="k-2")[0] == 202


# -- the end of a device's credentials --------------------------------------------------------------------------------------

@pytest.mark.parametrize("kind", list(OPS))
def test_a_removal_a_revocation_and_a_report_of_loss_withdraw_the_pending_offer_audited_after_the_change(w, kind):
    offered(w)
    w.rig.clock.advance(5)
    _, a = change(w, w.d2, kind, w.owner2, key="k-2")
    assert w.rows("SELECT state, withdrawn_at FROM devices_offers") == [("withdrawn", T0 + 5)]
    assert entries(w)[1:] == [
        (w.owner2, ACTIONS[kind], w.north, w.d2, None, "prv-2", None, None, None),
        (w.owner2, "offer_withdrawn", w.north, w.d2, w.member, "prv-2", "aoff-1", None, None)]
    assert a["audit_id"] == "aud-2" and "offer" not in a  # the answer names the change's own entry


@pytest.mark.parametrize("kind", ["revoke", "lost"])
def test_a_revoked_or_lost_device_is_offered_nothing_and_its_offers_stay_readable(w, kind):
    offered(w)
    change(w, w.d2, kind, key="k-2")
    assert offer(w)[1]["code"] == "device_revoked" and withdrawal(w)[1]["code"] == "device_revoked"
    status, a = offers(w)
    assert status == 200 and [(i["id"], i["state"], i["withdrawn_at"]) for i in a["items"]] == [("aoff-1", "withdrawn", T0)]


def test_the_offer_of_another_device_stays_and_an_offer_whose_time_is_up_is_not_withdrawn(w):
    d = device(w.c, w.north, label="four")
    offered(w, device_id=d)
    offered(w, key="k-2", expires_in_s=300)
    w.rig.clock.advance(300)
    change(w, w.d2, "revoke", key="k-3")
    assert offers(w)[1]["items"][0]["state"] == "expired" and offers(w, device_id=d)[1]["items"][0]["state"] == "pending"
    assert [e[1] for e in entries(w)] == ["device_registered", "offer_made", "offer_made", "credentials_revoked"]


@pytest.mark.parametrize("fails", [
    "BEFORE INSERT ON devices_audit WHEN NEW.action != 'offer_withdrawn'",  # the change's own entry
    "BEFORE UPDATE OF state ON devices_offers",
    "BEFORE INSERT ON devices_audit WHEN NEW.action = 'offer_withdrawn'",
    "BEFORE UPDATE OF consumed ON jobs_dm_previews"])  # the very last step
@pytest.mark.parametrize("kind", list(OPS))
def test_a_failure_at_any_step_keeps_the_device_and_its_offer_as_they_were(w, kind, fails):
    offered(w)
    before = w.rows("SELECT lifecycle, removed_at, revision FROM devices_devices WHERE device_id = ?", w.d2)
    _, p = w.preview(w.owner, w.d2, OPS[kind])
    w.c.execute(f"CREATE TRIGGER test_fails {fails} BEGIN SELECT RAISE(ABORT, 'down'); END")
    assert w.apply(w.owner, p, key="k-2") == (503, {"code": "unavailable", "retryable": True})
    assert w.rows("SELECT lifecycle, removed_at, revision FROM devices_devices WHERE device_id = ?", w.d2) == before
    assert stored(w) == [(1, w.member, "pending")] and len(entries(w)) == 1
    w.c.execute("DROP TRIGGER test_fails")
    assert w.apply(w.owner, p, key="k-2")[0] == 202 and stored(w) == [(1, w.member, "withdrawn")]


# -- the clock ----------------------------------------------------------------------------------------------------------------

def test_an_offer_whose_time_is_up_reads_expired_with_nothing_run_and_is_not_withdrawn_by_the_next(w):
    offered(w, expires_in_s=300)
    w.rig.clock.advance(299)
    _, p = offer(w)
    assert p["change"]["withdraws_offer_id"] == "aoff-1" and offers(w)[1]["items"][0]["state"] == "pending"
    w.rig.clock.advance(1)
    assert offers(w)[1]["items"][0]["state"] == "expired" and stored(w)[0][2] == "pending"  # the row is as it was
    assert w.apply(w.owner, p, key="k-2")[0] == 202  # the offer it named is gone by itself
    first = offers(w)[1]["items"][1]
    assert first["state"] == "expired" and "withdrawn_at" not in first
    assert [e[1] for e in entries(w)] == ["offer_made", "offer_made"]  # an expiry writes no entry


# -- all or nothing -----------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("fails_on", ["offer_made", "offer_withdrawn"])
def test_an_audit_that_is_down_refuses_the_offer_and_keeps_the_older_one(w, fails_on):
    offered(w)
    _, p = offer(w, to=w.user)
    w.c.execute(f"CREATE TRIGGER test_down BEFORE INSERT ON devices_audit WHEN NEW.action = '{fails_on}' "
                "BEGIN SELECT RAISE(ABORT, 'down'); END")
    assert w.apply(w.owner, p, key="k-2") == (503, {"code": "unavailable", "retryable": True})
    assert stored(w) == [(1, w.member, "pending")] and len(entries(w)) == 1 and w.previews()[-1][1] == 0
    w.c.execute("DROP TRIGGER test_down")
    assert w.apply(w.owner, p, key="k-2")[0] == 202  # the same preview and key, once it is back


def test_an_offer_leaves_the_devices_broker_login_alone(bw, monkeypatch):  # noqa: F811
    asked = []
    monkeypatch.setattr(devices_api, "broker_retire_login", lambda *a: asked.append(a) or "none")
    unassign(bw.c, bw.d1)
    sent = len(bw.dynsec.payloads)
    offered(bw, device_id=bw.d1)
    time.sleep(0.2)  # a removal would run in a task of its own after the answer
    assert login_state(bw) == "created" and bw.login in bw.dynsec.clients and len(bw.dynsec.payloads) == sent
    assert asked == []  # nor is its removal tried
    change(bw, bw.d1, "revoke", key="k-r")
    end = time.monotonic() + 10
    while not asked and time.monotonic() < end:
        time.sleep(0.02)
    assert len(asked) == 1  # a revocation asks for it


# -- the list -----------------------------------------------------------------------------------------------------------------

def test_the_offers_of_a_revoked_device_are_still_read_and_of_a_removed_one_not(w):
    offered(w)
    change(w, w.d2, "revoke", key="k-r")
    assert offers(w)[0] == 200 and offer(w)[1]["code"] == "device_revoked"
    change(w, w.d2, "remove", key="k-x")
    assert offers(w) == (404, {"code": "not_found", "retryable": False})


def test_only_a_fleet_owner_reads_a_devices_offers_not_even_the_account_offered_it(w):
    offered(w)
    assert offers(w, w.owner2)[0] == 200
    for who, code in ((w.member, "forbidden"), (w.outsider, "not_found"), (w.other_owner, "not_found")):
        assert offers(w, who)[1]["code"] == code
    assert w.post(None, "offers/list", device_id=w.d2)[0] == 401


# -- the schema ---------------------------------------------------------------------------------------------------------------

INSERT = "INSERT INTO devices_offers (device_id, account_id, offered_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)"


def test_the_database_holds_one_pending_offer_per_device_and_the_bounds_of_its_life(w):
    offered(w)
    with pytest.raises(sqlite3.IntegrityError, match="UNIQUE"):
        w.c.execute(INSERT, (w.d2, w.user, w.owner, T0, T0 + 300))
    for ttl in (299, WEEK + 1):
        with pytest.raises(sqlite3.IntegrityError, match="CHECK"):
            w.c.execute(INSERT, (w.d3, w.user, w.owner, T0, T0 + ttl))


@pytest.mark.parametrize("sql, refused", [
    ("UPDATE devices_offers SET account_id = offered_by", "offer_fixed"),
    ("UPDATE devices_offers SET expires_at = expires_at - 1", "offer_fixed"),
    ("DELETE FROM devices_offers", "offer_history"),
    ("UPDATE devices_offers SET state = 'accepted'", "CHECK"),
    ("UPDATE devices_offers SET state = 'withdrawn'", "CHECK")])
def test_what_an_offer_says_never_changes_and_none_is_deleted(w, sql, refused):
    offered(w)
    with pytest.raises(sqlite3.IntegrityError, match=refused):
        w.c.execute(sql)


@pytest.mark.parametrize("close", ["state = 'withdrawn', withdrawn_at = 1", "state = 'accepted', answered_at = 1",
                                   "state = 'declined', answered_at = 1", "state = 'expired'"])
def test_a_closed_offer_is_final(w, close):
    offered(w)
    w.c.execute(f"UPDATE devices_offers SET {close}")
    with pytest.raises(sqlite3.IntegrityError, match="offer_closed"):
        w.c.execute("UPDATE devices_offers SET state = 'pending', withdrawn_at = NULL, answered_at = NULL")
