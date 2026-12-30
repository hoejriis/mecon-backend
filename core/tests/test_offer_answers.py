"""The account a device is offered to lists its open offers and accepts or declines one (``listAssignmentOffers``,
``acceptAssignmentOffer`` and ``declineAssignmentOffer`` of contracts/reader-core/v1, ``devices.offer_answers``), against a real SQLite core with every
module at its head and the real resolver. The offers are made through the Fleet Owner's own routes.

The device-management contract's cases are replayed in ``test_devices_enrolment_cases.py`` and reader-core's in
``test_reader_offer_cases.py``. Every account and id is
made up.
"""
from __future__ import annotations

import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor

import pytest

from devices_helpers import T0, account, assign, device, tx, unassign
from mecon_core.config import ConfigError, parse
from mecon_core.db import transaction
from mecon_core.devices import commands
from mecon_core.devices import store as dstore
from mecon_core.identity import store as istore
from test_device_offers import WEEK, entries, offered, offers, stored, withdrawal
from test_jobs_dm_routes import World, rig, w  # noqa: F401 (rig and w: fixtures)
from tokens_world import TokenWorld

NOT_FOUND = (404, {"code": "not_found", "retryable": False})
MALFORMED = (422, {"code": "malformed_request", "retryable": False})


@pytest.fixture
def o(w):  # noqa: F811
    w.rig.identity.assignment_offers = True
    return w


def post(o: World, who: str, path: str, **body):
    r = o.rig.post(f"/reader/assignment-offers/{path}", {"caller": o.caller(who), **body})
    return r.status_code, r.json()


def listed(o: World, who: str) -> list[dict]:
    status, a = post(o, who, "list")
    assert status == 200 and set(a) == {"items", "next_cursor", "as_of"} and a["next_cursor"] is None, a
    return a["items"]


def decline(o: World, who: str, offer="aoff-1", key="k-d"):
    return post(o, who, "decline", offer_id=offer, idempotency_key=key)


def accept(o: World, who: str, offer="aoff-1", key="k-d"):
    return post(o, who, "accept", offer_id=offer, idempotency_key=key)


def held(o: World, device_id=None) -> list[tuple]:
    return o.rows("SELECT account_id, started_by FROM devices_assignments WHERE device_id = ? AND ended_at IS NULL",
                  device_id or o.d2)


def refused(code: str) -> tuple[int, dict]:
    return 409, {"code": code, "retryable": False}


def answers(o: World) -> list[tuple]:
    return o.rows("SELECT account_id, idem_key, operation, offer_seq FROM devices_offer_answers ORDER BY offer_seq")


# -- the list -------------------------------------------------------------------------------------------------------------

def test_the_list_has_what_the_contract_says_of_an_offer_and_no_account_or_address(o):
    offered(o)
    assert listed(o, o.member) == [{
        "id": "aoff-1", "device": {"id": o.d2, "role": "companion", "label": "two"},
        "offered_by": {"display_name": "Owner"}, "created_at": "2030-03-17T17:46:40Z",
        "expires_at": "2030-03-24T17:46:40Z", "state": "pending"}]
    assert (T0, WEEK) == (1900000000, 604800)  # the times above
    assert post(o, o.member, "list")[1]["as_of"] == "2030-03-17T17:46:40Z"


def test_each_account_lists_its_own_open_offers_newest_first_and_nobody_elses(o):
    d4, d5 = device(o.c, o.north, "companion", "four"), device(o.c, o.north, "companion", "five")
    offered(o, key="k-1")
    offered(o, to=o.user, device_id=d4, key="k-2")
    o.rig.clock.advance(1)
    offered(o, device_id=d5, key="k-3")
    assert [i["id"] for i in listed(o, o.member)] == ["aoff-3", "aoff-1"]
    assert [i["id"] for i in listed(o, o.user)] == ["aoff-2"]
    for who in (o.owner, o.owner2, o.outsider, o.other_owner):
        assert listed(o, who) == []


def test_an_instance_admin_lists_no_offer_of_another(o):
    with transaction(o.c):
        admin = account(o.c, "admin", admin=True)
    offered(o)
    assert listed(o, admin) == [] and decline(o, admin) == NOT_FOUND


def test_an_offer_whose_time_is_up_or_that_was_withdrawn_or_declined_is_not_listed(o):
    offered(o, expires_in_s=300)
    o.rig.clock.advance(299)
    assert len(listed(o, o.member)) == 1
    o.rig.clock.advance(1)
    assert listed(o, o.member) == [] and stored(o) == [(1, o.member, "pending")]  # by the clock, with nothing run
    offered(o, key="k-2")
    assert [i["id"] for i in listed(o, o.member)] == ["aoff-2"]
    _, p = withdrawal(o, "aoff-2")
    assert o.apply(o.owner, p, key="k-3")[0] == 202 and listed(o, o.member) == []
    offered(o, key="k-4")
    assert decline(o, o.member, "aoff-3")[0] == 200 and listed(o, o.member) == []


@pytest.mark.parametrize("name, shown", [
    ("owner@example.org", "a fleet owner"), (" OWNER@example.org ", "a fleet owner"), ("  ", "a fleet owner"),
    ("Åse " + "x" * 80, "Åse " + "x" * 60), (" Olga ", "Olga")])
def test_the_offerer_is_named_by_display_name_and_never_by_address(o, name, shown):
    offered(o)
    o.c.execute("UPDATE identity_accounts SET display_name = ? WHERE account_id = ?", (name, o.owner))
    assert listed(o, o.member)[0]["offered_by"] == {"display_name": shown}
    assert decline(o, o.member)[1]["offered_by"] == {"display_name": shown}


# -- the decline ----------------------------------------------------------------------------------------------------------

def test_a_decline_ends_the_offer_audited_by_ids_and_assigns_nothing(o):
    offered(o)
    o.rig.clock.advance(5)
    open_offer = listed(o, o.member)[0]
    rev = o.rows("SELECT revision FROM devices_devices WHERE device_id = ?", o.d2)
    assert decline(o, o.member) == (200, {**open_offer, "state": "declined"})
    assert [(i["state"], i["answered_at"]) for i in offers(o)[1]["items"]] == [("declined", T0 + 5)]
    assert entries(o)[1:] == [(o.member, "offer_declined", o.north, o.d2, o.member, None, "aoff-1", None, None)]
    assert o.rows("SELECT at FROM devices_audit ORDER BY seq")[-1] == (T0 + 5,)
    assert o.rows("SELECT 1 FROM devices_assignments WHERE device_id = ?", o.d2) == [] and o.jobs() == []
    assert o.rows("SELECT revision FROM devices_devices WHERE device_id = ?", o.d2) == rev


def test_an_offer_to_another_account_is_not_found_for_its_offerer_too_and_stays_open(o):
    offered(o)
    for who in (o.owner, o.owner2, o.user, o.outsider):
        assert decline(o, who) == NOT_FOUND == decline(o, who, "aoff-9")
    for wanted in ("aoff-0", "aoff-01", "1", "other", "aoff-" + "9" * 30):
        assert decline(o, o.member, wanted) == NOT_FOUND
    assert [i["id"] for i in listed(o, o.member)] == ["aoff-1"] and len(entries(o)) == 1 and answers(o) == []


def test_a_decline_asks_nothing_of_the_offerer_the_fleet_or_the_devices_holder(o):
    offered(o)
    assign(o.c, o.d2, o.user)
    tx(o.c, istore.disable, o.owner, T0)
    leave(o)
    assert decline(o, o.member)[0] == 200
    unassign(o.c, o.d2)


def test_an_offer_no_longer_open_is_refused_by_its_state(o):
    offered(o, expires_in_s=300)
    o.rig.clock.advance(300)
    assert decline(o, o.member) == refused("offer_expired")
    offered(o, key="k-2")
    _, p = withdrawal(o, "aoff-2")
    o.apply(o.owner, p, key="k-3")
    assert decline(o, o.member, "aoff-2") == refused("offer_withdrawn")
    offered(o, key="k-4")
    assert decline(o, o.member, "aoff-3")[0] == 200
    assert decline(o, o.member, "aoff-3", key="k-other") == refused("offer_answered")
    assert [e[1] for e in entries(o)].count("offer_declined") == 1


# -- the accept -----------------------------------------------------------------------------------------------------------

def test_an_accept_assigns_the_device_as_its_offerer_would_have_and_is_audited_by_ids(o):
    offered(o, who=o.owner2)
    o.rig.clock.advance(5)
    open_offer = listed(o, o.member)[0]
    rev = o.rows("SELECT revision FROM devices_devices WHERE device_id = ?", o.d2)[0][0]
    assert accept(o, o.member) == (200, {**open_offer, "state": "accepted"})
    assert held(o) == [(o.member, o.owner2)] and listed(o, o.member) == []
    assert o.rows("SELECT revision FROM devices_devices WHERE device_id = ?", o.d2)[0][0] == rev + 1
    assert [(i["state"], i["answered_at"]) for i in offers(o)[1]["items"]] == [("accepted", T0 + 5)]
    assert entries(o)[1:] == [
        (o.owner2, "device_assigned", o.north, o.d2, o.member, None, None, None, None),
        (o.member, "offer_accepted", o.north, o.d2, o.member, None, "aoff-1", None, None)]
    (assignment,) = o.rows("SELECT assignment_id FROM devices_assignments WHERE device_id = ?", o.d2)
    assert o.rows("SELECT assignment_id FROM devices_audit WHERE action = 'offer_accepted'") == [assignment]
    r = o.rig.post("/reader/devices/list", {"caller": o.caller(o.member)})
    assert [d["id"] for d in r.json()["items"]] == [o.d2]


def test_an_accept_repeated_under_its_key_answers_the_first_answer_and_assigns_once(o):
    offered(o)
    first, log = accept(o, o.member), entries(o)
    unassign(o.c, o.d2)
    assert accept(o, o.member) == first and first[0] == 200 and held(o) == []  # a replay gives nothing back
    assert accept(o, o.member, key="k-2") == refused("offer_answered") == decline(o, o.member, key="k-3")
    assert [e[1] for e in entries(o)].count("offer_accepted") == 1 and entries(o)[:len(log)] == log


def test_an_accept_of_a_device_the_account_holds_already_assigns_nothing_again(o):
    offered(o)
    assign(o.c, o.d2, o.member)
    was = o.rows("SELECT * FROM devices_assignments ORDER BY rowid")
    assert accept(o, o.member)[1]["state"] == "accepted"
    assert o.rows("SELECT * FROM devices_assignments ORDER BY rowid") == was
    assert entries(o)[-1][:2] == (o.member, "offer_accepted")
    assert o.rows("SELECT assignment_id FROM devices_audit ORDER BY seq")[-1] == (None,)


def test_an_account_with_five_devices_accepts_one_of_them(o):
    offered(o)
    for d in (o.d2, *(device(o.c, o.north, "companion", f"n{i}") for i in range(4))):
        assign(o.c, d, o.member)
    assert accept(o, o.member)[0] == 200


def lose_right(o):
    tx(o.c, dstore.grant_role, o.north, o.owner, "member", T0)


def disable_offerer(o):
    tx(o.c, istore.disable, o.owner, T0)


def give_away(o):
    assign(o.c, o.d2, o.user)


def leave(o):
    """The account is out of the fleet and its offers are not withdrawn yet: a removal the core made withdraws them."""
    o.c.execute("DELETE FROM devices_fleet_roles WHERE fleet_id = ? AND account_id = ?", (o.north, o.member))


def fill(o):
    for i in range(5):
        assign(o.c, device(o.c, o.north, "companion", f"n{i}"), o.member)


def update(o, state="accepted", device_id=None, operation="firmware.update", expires=T0 + 100):
    with transaction(o.c):
        seq = o.c.execute(
            "INSERT INTO jobs_jobs (caller, device, command, request_body, state, created_at, updated_at, expires_at, "
            "outcome_reason, outcome_at) VALUES (?, ?, '{}', '{}', 'accepted', ?, ?, ?, NULL, NULL)",
            (o.owner, device_id or o.d2, T0, T0, expires)).lastrowid
        o.c.execute("INSERT INTO jobs_dm_jobs (job_seq, operation, fleet_id, args) VALUES (?, ?, ?, '{}')",
                    (seq, operation, o.north))
        if state != "accepted":
            o.c.execute("UPDATE jobs_jobs SET state = 'dispatched' WHERE seq = ?", (seq,))
        if state == "running":
            o.c.execute("UPDATE jobs_jobs SET state = 'running' WHERE seq = ?", (seq,))


RULES = [(lose_right, "offer_authority_lost"), (give_away, "device_assigned"), (leave, "user_not_in_fleet"),
         (fill, "assignment_limit"), (update, "device_busy")]


@pytest.mark.parametrize("change, code", [*RULES, (disable_offerer, "offer_authority_lost")])
def test_a_rule_that_changed_while_the_offer_waited_refuses_the_accept_and_changes_nothing(o, change, code):
    offered(o)
    change(o)
    before = held(o), entries(o)
    assert accept(o, o.member) == refused(code)
    assert (held(o), entries(o)) == before and answers(o) == [] and stored(o) == [(1, o.member, "pending")]
    assert [i["id"] for i in listed(o, o.member)] == ["aoff-1"]
    assert decline(o, o.member)[0] == 200  # under the same key: the refusal did not use it


def test_the_refusals_of_an_accept_come_in_the_contracts_order(o):
    offered(o, expires_in_s=300)
    update(o)
    got = [accept(o, o.member)[1]["code"]]
    fill(o)
    got.append(accept(o, o.member)[1]["code"])
    for (d,) in o.rows("SELECT device_id FROM devices_assignments WHERE account_id = ? AND ended_at IS NULL", o.member):
        unassign(o.c, d)
    leave(o)
    got.append(accept(o, o.member)[1]["code"])
    give_away(o)
    got.append(accept(o, o.member)[1]["code"])
    lose_right(o)
    got.append(accept(o, o.member)[1]["code"])
    o.rig.clock.advance(300)
    got.append(accept(o, o.member)[1]["code"])
    assert got == ["device_busy", "assignment_limit", "user_not_in_fleet", "device_assigned", "offer_authority_lost",
                   "offer_expired"]


@pytest.mark.parametrize("job, busy", [
    ({"state": "dispatched"}, True), ({"state": "running"}, True), ({"expires": T0}, False),
    ({"operation": "device.reboot"}, False), ({"state": "dispatched", "expires": T0}, True)])
def test_only_an_update_that_waits_or_runs_makes_the_device_busy(o, job, busy):
    offered(o)
    update(o, **job)
    assert accept(o, o.member)[0] == (409 if busy else 200)


def test_an_update_of_another_device_does_not_hold_the_accept(o):
    offered(o)
    update(o, device_id=o.d3)
    assert accept(o, o.member)[0] == 200


def test_an_owner_offers_a_device_to_an_owner_and_the_offerer_may_accept_their_own(o):
    offered(o, to=o.owner)
    assert accept(o, o.owner)[0] == 200 and held(o) == [(o.owner, o.owner)]


def test_an_offer_no_longer_open_is_not_accepted_and_another_accounts_is_not_found(o):
    offered(o, expires_in_s=300)
    for who in (o.owner, o.user, o.outsider):
        assert accept(o, who) == NOT_FOUND == accept(o, who, "aoff-9")
    o.rig.clock.advance(300)
    assert accept(o, o.member) == refused("offer_expired")
    offered(o, key="k-2")
    _, p = withdrawal(o, "aoff-2")
    o.apply(o.owner, p, key="k-3")
    assert accept(o, o.member, "aoff-2") == refused("offer_withdrawn")
    offered(o, key="k-4")
    decline(o, o.member, "aoff-3")
    assert accept(o, o.member, "aoff-3", key="k-5") == refused("offer_answered") and held(o) == []


def test_two_accepts_at_once_give_one_assignment(o):
    offered(o)
    caller = o.caller(o.member)
    with ThreadPoolExecutor(2) as pool:
        got = list(pool.map(lambda k: o.rig.post("/reader/assignment-offers/accept", {
            "caller": caller, "offer_id": "aoff-1", "idempotency_key": k}), ("k-1", "k-2")))
    assert sorted(r.status_code for r in got) == [200, 409] and held(o) == [(o.member, o.owner)]
    assert [e[1] for e in entries(o)] == ["offer_made", "device_assigned", "offer_accepted"]


@pytest.mark.parametrize("fails", [
    "INSERT ON devices_assignments", "INSERT ON devices_offer_answers", "UPDATE ON devices_offers",
    "INSERT ON devices_audit WHEN NEW.action = 'device_assigned'",
    "INSERT ON devices_audit WHEN NEW.action = 'offer_accepted'"])
def test_an_accept_that_fails_at_any_step_leaves_the_offer_open_and_the_device_unassigned(o, fails):
    offered(o)
    o.c.execute(f"CREATE TRIGGER test_fails BEFORE {fails} BEGIN SELECT RAISE(ABORT, 'down'); END")
    assert accept(o, o.member) == (503, {"code": "core_unavailable", "retryable": True})
    assert stored(o) == [(1, o.member, "pending")] and held(o) == [] and len(entries(o)) == 1 and answers(o) == []
    o.c.execute("DROP TRIGGER test_fails")
    assert accept(o, o.member)[0] == 200


def test_a_reason_the_contract_has_no_code_for_is_unavailable_and_changes_nothing(o):
    """A revoked device has no pending offer, so the database's own refusal is reached only by a hand edit."""
    offered(o)
    o.c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (o.d2,))
    assert accept(o, o.member) == (503, {"code": "core_unavailable", "retryable": True})
    assert stored(o) == [(1, o.member, "pending")] and held(o) == []


# -- the account leaves the fleet -----------------------------------------------------------------------------------------

def remove(o, who=None, fleet_id=None):
    return tx(o.c, dstore.remove_role, fleet_id or o.north, who or o.member, int(o.rig.clock()), o.owner2)


def gone(o, who, offer, device_id):
    return ("system", "offer_withdrawn", o.north, device_id, who, None, offer, None, None)


@pytest.mark.parametrize("co_owner", [False, True])
def test_an_account_removed_from_a_fleet_loses_its_open_offers_there_by_the_system(o, co_owner):
    who = o.owner2 if co_owner else o.member
    offered(o, to=who)
    second = device(o.c, o.north, "companion", "second")
    offered(o, to=who, device_id=second, key="k-2")
    log = len(o.rows("SELECT 1 FROM devices_audit"))
    o.rig.clock.advance(7)
    tx(o.c, dstore.remove_role, o.north, who, T0 + 7, o.owner)
    assert stored(o) == [(1, who, "withdrawn"), (2, who, "withdrawn")]
    assert o.rows("SELECT withdrawn_at, answered_at FROM devices_offers") == [(T0 + 7, None)] * 2
    assert o.rows("SELECT actor, action, fleet_id, device_id, account_id, preview_id, offer_id, replaced_by_offer_id, job_id "
                  "FROM devices_audit ORDER BY seq")[log:] == [
        (o.owner, "fleet_role_removed", o.north, None, who, None, None, None, None),
        gone(o, who, "aoff-1", o.d2), gone(o, who, "aoff-2", second)]
    assert listed(o, who) == []
    assert accept(o, who) == refused("offer_withdrawn") == decline(o, who)


def test_the_offers_of_other_accounts_and_fleets_and_the_closed_ones_stay(o):
    offered(o, to=o.user)
    tx(o.c, dstore.grant_role, o.south, o.member, "member", T0)
    far = device(o.c, o.south, "companion", "far")
    old = device(o.c, o.north, "companion", "old")
    with transaction(o.c):
        for d, state, ends, answered in ((far, "pending", T0 + 300, None), (old, "declined", T0 + 300, T0),
                                         (o.d3, "pending", T0 + 1, None)):
            o.c.execute("INSERT INTO devices_offers (device_id, account_id, offered_by, state, created_at, expires_at, "
                        "answered_at) VALUES (?, ?, ?, ?, ?, ?, ?)", (d, o.member, o.owner, state, T0 - 300, ends, answered))
    before = stored(o)
    o.rig.clock.advance(1)  # the last of them expires
    remove(o)
    assert stored(o) == before
    assert o.rows("SELECT 1 FROM devices_audit WHERE action = 'offer_withdrawn'") == []


def test_a_change_of_role_keeps_the_offers_and_a_return_does_not_bring_them_back(o):
    offered(o)
    tx(o.c, dstore.grant_role, o.north, o.member, "owner", T0)
    assert stored(o) == [(1, o.member, "pending")]
    remove(o)
    tx(o.c, dstore.grant_role, o.north, o.member, "member", T0)
    assert accept(o, o.member) == refused("offer_withdrawn")


def test_a_removal_that_cannot_be_audited_withdraws_nothing_and_a_later_one_does(o):
    offered(o)
    for action in ("offer_withdrawn", "fleet_role_removed"):
        o.c.execute(f"CREATE TRIGGER test_fails BEFORE INSERT ON devices_audit WHEN NEW.action = '{action}' "
                    "BEGIN SELECT RAISE(ABORT, 'down'); END")
        with pytest.raises(sqlite3.DatabaseError):
            remove(o)
        o.c.execute("DROP TRIGGER test_fails")
        assert stored(o) == [(1, o.member, "pending")] and dstore.role_of(o.c, o.north, o.member) == "member"
    remove(o)
    assert stored(o) == [(1, o.member, "withdrawn")]


def test_a_removal_reported_again_withdraws_what_is_left_once_and_writes_no_second_removal(o):
    offered(o)
    leave(o)
    remove(o)
    assert stored(o) == [(1, o.member, "withdrawn")]
    assert o.rows("SELECT 1 FROM devices_audit WHERE action = 'fleet_role_removed'") == []
    with pytest.raises(dstore.DevicesRefused) as r:
        remove(o)
    assert r.value.code == "not_in_fleet"


def test_the_operator_command_withdraws_them_and_a_refused_removal_does_not(o):
    offered(o)
    mine = device(o.c, o.north, "companion", "mine")
    assign(o.c, mine, o.member)
    with pytest.raises(dstore.DevicesRefused):
        commands.fleet_remove(o.c, o.north, o.member, T0)
    assert stored(o) == [(1, o.member, "pending")]
    unassign(o.c, mine)
    commands.fleet_remove(o.c, o.north, o.member, T0)
    assert stored(o) == [(1, o.member, "withdrawn")]


# -- the key ----------------------------------------------------------------------------------------------------------------

def test_the_same_request_under_its_key_answers_the_first_answer_and_writes_nothing_more(o):
    offered(o)
    first, log = decline(o, o.member), entries(o)
    o.rig.clock.advance(WEEK)
    o.c.execute("UPDATE devices_devices SET label = 'renamed' WHERE device_id = ?", (o.d2,))
    assert decline(o, o.member) == first and first[0] == 200
    assert entries(o) == log and answers(o) == [(o.member, "k-d", "decline", 1)]


def test_a_key_used_for_another_offer_or_operation_is_a_conflict_and_changes_nothing(o):
    d4 = device(o.c, o.north, "companion", "four")
    offered(o, key="k-1")
    offered(o, device_id=d4, key="k-2")
    assert decline(o, o.member)[0] == 200
    assert decline(o, o.member, "aoff-2") == refused("conflict")
    assert decline(o, o.member, "aoff-9") == NOT_FOUND  # an offer that is not the caller's comes before the key
    assert [i["id"] for i in listed(o, o.member)] == ["aoff-2"]
    assert accept(o, o.member, "aoff-2", key="k-a")[0] == 200
    assert decline(o, o.member, "aoff-2", key="k-a") == refused("conflict") == accept(o, o.member, "aoff-1", key="k-a")


def test_a_key_is_its_callers_alone(o):
    d4 = device(o.c, o.north, "companion", "four")
    offered(o, key="k-1")
    offered(o, to=o.user, device_id=d4, key="k-2")
    assert decline(o, o.member)[0] == 200 and decline(o, o.user, "aoff-2")[0] == 200


def test_a_refused_decline_leaves_its_key_free(o):
    offered(o, expires_in_s=300)
    o.rig.clock.advance(300)
    assert decline(o, o.member) == refused("offer_expired") and answers(o) == []
    offered(o, key="k-2")
    assert decline(o, o.member, "aoff-2")[0] == 200


@pytest.mark.parametrize("fails", ["INSERT ON devices_audit", "INSERT ON devices_offer_answers", "UPDATE ON devices_offers"])
def test_a_decline_that_fails_at_any_step_leaves_the_offer_open_and_its_key_free(o, fails):
    offered(o)
    o.c.execute(f"CREATE TRIGGER test_fails BEFORE {fails} BEGIN SELECT RAISE(ABORT, 'down'); END")
    assert decline(o, o.member) == (503, {"code": "core_unavailable", "retryable": True})
    assert stored(o) == [(1, o.member, "pending")] and len(entries(o)) == 1 and answers(o) == []
    o.c.execute("DROP TRIGGER test_fails")
    assert decline(o, o.member)[0] == 200


# -- the request, the switch, the session ------------------------------------------------------------------------------------

@pytest.mark.parametrize("path, body", [
    ("list", {"limit": 5}), ("decline", {}), ("decline", {"offer_id": "aoff-1"}), ("decline", {"idempotency_key": "k"}),
    ("decline", {"offer_id": "aoff-1", "idempotency_key": ""}), ("decline", {"offer_id": "", "idempotency_key": "k"}),
    ("decline", {"offer_id": 1, "idempotency_key": "k"}), ("decline", {"offer_id": "aoff-1", "idempotency_key": "k" * 129}),
    ("decline", {"offer_id": "aoff-1", "idempotency_key": "k", "note": "x"}), ("accept", {"offer_id": "aoff-1"}),
    ("accept", {"offer_id": "aoff-1", "idempotency_key": ""})])
def test_a_body_outside_the_schema_is_malformed_and_changes_nothing(o, path, body):
    offered(o)
    assert post(o, o.member, path, **body) == MALFORMED
    assert len(listed(o, o.member)) == 1


@pytest.mark.parametrize("switch", [None, False])
def test_a_core_that_does_not_serve_offers_answers_404_after_the_session(o, switch):
    offered(o)
    o.rig.identity.assignment_offers = switch
    assert post(o, o.member, "list") == NOT_FOUND == decline(o, o.member) == accept(o, o.member)
    ended = {"user_id": o.member, "session_ref": "sref_" + "0" * 32}
    for path, more in (("list", {}), ("decline", {"offer_id": "aoff-1", "idempotency_key": "k"}),
                       ("accept", {"offer_id": "aoff-1", "idempotency_key": "k"})):
        for on in (switch, True):
            o.rig.identity.assignment_offers = on
            r = o.rig.post(f"/reader/assignment-offers/{path}", {"caller": ended, **more})
            assert (r.status_code, r.json()["code"]) == (403, "session_ended")
    assert stored(o) == [(1, o.member, "pending")]


def test_the_lookup_names_the_capability_only_when_configured_and_says_what_the_switch_says(rig):  # noqa: F811
    t = TokenWorld(rig)
    try:
        credential = tx(t.c, istore.create_session, t.id["alice"], t.now).credential
        token = t.agent("root", areas=("devices", "events", "observations", "fleet", "admin"), access="write")

        def reported(kind="cookie") -> str | None:
            r = rig.lookup(credential) if kind == "cookie" else t.lookup(token["secret"])
            assert r.status_code == 200, r.text
            return r.json()["capabilities"].get("assignment_offers")
        assert (reported(), reported("token")) == (None, None)
        for switch, want in ((True, "available"), (False, "unavailable")):
            rig.identity.assignment_offers = switch
            assert (reported(), reported("token")) == (want, "forbidden")
        rig.identity.assignment_offers = True
        caller = {"user_id": t.id["root"], "session_ref": token["token"]["id"]}
        for path, more in (("list", {}), ("decline", {"offer_id": "aoff-1", "idempotency_key": "k"}),
                           ("accept", {"offer_id": "aoff-1", "idempotency_key": "k"})):
            r = rig.post(f"/reader/assignment-offers/{path}", {"caller": caller, **more})
            assert (r.status_code, r.json()) == NOT_FOUND  # a person's own act: no token reaches it
    finally:
        t.close()


def test_an_agent_token_never_declines_an_offer_made_to_its_account(rig):  # noqa: F811
    t = TokenWorld(rig)
    try:
        rig.identity.assignment_offers = True
        token = t.agent("root", areas=("devices", "events", "observations", "fleet", "admin"), access="write")
        t.c.execute("INSERT INTO devices_offers (device_id, account_id, offered_by, created_at, expires_at) "
                    "VALUES (?, ?, ?, ?, ?)", (t.dev["n"], t.id["root"], t.id["nora"], t.now, t.now + WEEK))
        body = {"offer_id": "aoff-1", "idempotency_key": "k"}
        caller = {"user_id": t.id["root"], "session_ref": token["token"]["id"]}
        assert rig.post("/reader/assignment-offers/decline", {"caller": caller, **body}).status_code == 404
        assert rig.post("/reader/assignment-offers/decline", {"caller": t.ref("root"), **body}).status_code == 200
    finally:
        t.close()


def test_the_switch_is_a_table_of_the_configuration_and_absent_by_default(tmp_path):
    base = {"config_version": 1, "storage": {"data_dir": str(tmp_path)}}
    assert parse(base).assignment_offers is None
    for value in (True, False):
        assert parse({**base, "assignment_offers": {"enabled": value}}).assignment_offers is value
    for bad in ({}, {"enabled": "yes"}, {"enabled": True, "more": 1}):
        with pytest.raises(ConfigError):
            parse({**base, "assignment_offers": bad})


def test_the_database_keeps_one_answer_per_offer_and_never_changes_one(o):
    offered(o)
    decline(o, o.member)
    with pytest.raises(sqlite3.IntegrityError, match="answer_fixed"):
        o.c.execute("UPDATE devices_offer_answers SET body = '{}'")
    with pytest.raises(sqlite3.IntegrityError, match="UNIQUE"):
        o.c.execute("INSERT INTO devices_offer_answers VALUES (?, 'k-2', 'accept', 1, '{}', ?)", (o.member, T0))
    assert "@" not in json.dumps(o.rows("SELECT * FROM devices_offer_answers"))
