"""The account a device is offered to lists its open offers and declines one (``listAssignmentOffers`` and
``declineAssignmentOffer`` of contracts/reader-core/v1, ``devices.offer_answers``), against a real SQLite core with every
module at its head and the real resolver. The offers are made through the Fleet Owner's own routes.

The device-management contract's case ``off-07`` is replayed in ``test_devices_enrolment_cases.py``. Every account and id is
made up.
"""
from __future__ import annotations

import json
import sqlite3

import pytest

from devices_helpers import T0, account, assign, device, tx, unassign
from mecon_core.config import ConfigError, parse
from mecon_core.db import transaction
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
    tx(o.c, dstore.remove_role, o.north, o.member, T0)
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
    # an accept (Issue #491) under a key is another operation
    o.c.execute("INSERT INTO devices_offer_answers VALUES (?, 'k-a', 'accept', 2, '{}', ?)", (o.member, T0))
    assert decline(o, o.member, "aoff-2", key="k-a") == refused("conflict")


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
    ("decline", {"offer_id": "aoff-1", "idempotency_key": "k", "note": "x"})])
def test_a_body_outside_the_schema_is_malformed_and_changes_nothing(o, path, body):
    offered(o)
    assert post(o, o.member, path, **body) == MALFORMED
    assert len(listed(o, o.member)) == 1


@pytest.mark.parametrize("switch", [None, False])
def test_a_core_that_does_not_serve_offers_answers_404_after_the_session(o, switch):
    offered(o)
    o.rig.identity.assignment_offers = switch
    assert post(o, o.member, "list") == NOT_FOUND == decline(o, o.member)
    ended = {"user_id": o.member, "session_ref": "sref_" + "0" * 32}
    for path, more in (("list", {}), ("decline", {"offer_id": "aoff-1", "idempotency_key": "k"})):
        for on in (switch, True):
            o.rig.identity.assignment_offers = on
            r = o.rig.post(f"/reader/assignment-offers/{path}", {"caller": ended, **more})
            assert (r.status_code, r.json()["code"]) == (403, "session_ended")
    assert stored(o) == [(1, o.member, "pending")]


def test_the_lookup_names_the_capability_only_when_configured_and_never_available_without_the_accept(rig):  # noqa: F811
    t = TokenWorld(rig)
    try:
        credential = tx(t.c, istore.create_session, t.id["alice"], t.now).credential
        token = t.agent("root", areas=("devices", "events", "observations", "fleet", "admin"), access="write")

        def reported(kind="cookie") -> str | None:
            r = rig.lookup(credential) if kind == "cookie" else t.lookup(token["secret"])
            assert r.status_code == 200, r.text
            return r.json()["capabilities"].get("assignment_offers")
        assert (reported(), reported("token")) == (None, None)
        for switch in (True, False):
            rig.identity.assignment_offers = switch
            assert (reported(), reported("token")) == ("unavailable", "forbidden")
        rig.identity.assignment_offers = True
        caller = {"user_id": t.id["root"], "session_ref": token["token"]["id"]}
        for path, more in (("list", {}), ("decline", {"offer_id": "aoff-1", "idempotency_key": "k"})):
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
