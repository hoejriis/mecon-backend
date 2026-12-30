"""A Fleet Owner's move of a device to another fleet (``device.move``, contracts/device-management/v1 ``dm-move``; ``jobs.dm``,
``devices.offers`` and ``devices.store``), against a real SQLite core with every module at its head and the real resolver.

The contract's own cases (``lc-01``, ``lc-02``, ``lc-04``, ``lc-06`` in part and ``lc-14``) are replayed in
``test_device_lifecycle_cases.py``. Here is what they leave out: what an apply checks again, the pending offer, tokens and
jobs, the audit of both fleets, a change that fails half way, and a move that would end an assignment, which this core
does not carry yet. Every account and id is made up.
"""
from __future__ import annotations

import json
import sqlite3

import pytest

from devices_helpers import T0, assign, device, fleet, member, tx, unassign
from mecon_core.db import transaction
from mecon_core.devices import commands
from mecon_core.devices import store as dstore
from mecon_core.tokens import store as tokens_store
from test_device_lifecycle import make_sent, mint, tokens
from test_device_offers import offered, offers
from test_devices_enrolment_cases import CASES, replay
from test_devices_enrolment_cases import rig as case_rig  # noqa: F401 (a fixture)
from test_jobs_dm_routes import World, rig, w  # noqa: F401 (rig and w: fixtures)

MOVE = "device.move"


@pytest.fixture
def m(w):  # noqa: F811
    """The world with ``east``: a second fleet of ``owner``, where ``user`` (who holds ``d1``) is a member. In ``south``
    ``owner2`` is a member."""
    w.east = fleet(w.c, w.owner, "east", T0)
    member(w.c, w.east, w.user)
    member(w.c, w.south, w.owner2)
    with transaction(w.c):
        w.c.execute("DELETE FROM devices_audit")
    return w


def move(w: World, to: str, device_id=None, who=None):
    return w.preview(who or w.owner, device_id or w.d2, MOVE, fleet_id=to)


def moved(w: World, to: str, device_id=None, who=None, key="k-1") -> dict:
    status, p = move(w, to, device_id, who)
    assert status == 200, p
    status, a = w.apply(who or w.owner, p, key=key)
    assert status == 202, a
    return a


def fleet_of(w: World, device_id: str) -> tuple:
    return w.rows("SELECT fleet_id, lifecycle, revision FROM devices_devices WHERE device_id = ?", device_id)[0]


def entries(w: World) -> list[tuple]:
    return w.rows("SELECT actor, action, fleet_id, from_fleet_id, device_id, account_id, preview_id, offer_id "
                  "FROM devices_audit ORDER BY seq")


# -- the move ---------------------------------------------------------------------------------------------------------

def test_a_move_names_both_fleets_is_in_force_at_once_and_makes_no_job(m):
    before = fleet_of(m, m.d2)
    status, p = move(m, m.east)
    assert status == 200 and fleet_of(m, m.d2) == before and entries(m) == []  # a preview writes only itself
    assert p["change"] == {"fleet_before": m.north, "fleet_after": m.east, "assigned_user_before": None,
                           "assigned_user_after": None, "authorization_revoked_for": []}
    status, a = m.apply(m.owner, p)
    assert status == 202 and set(a) == {"preview_id", "device_rev", "audit_id", "job"} and a["job"] is None
    assert fleet_of(m, m.d2) == (m.east, "active", before[2] + 1) and a["device_rev"] == before[2] + 1
    assert entries(m) == [(m.owner, "device_moved", m.east, m.north, m.d2, None, "prv-1", None)] and m.jobs() == []
    assert m.apply(m.owner, p) == (200, a) and len(entries(m)) == 1  # a replay is the first answer
    assert m.apply(m.owner, p, key="k-2")[1]["code"] == "preview_consumed"


def test_a_move_keeps_an_assignee_who_may_hold_the_device_there_and_what_the_device_holds(m):
    def held():
        return m.rows("SELECT assignment_id, account_id, ended_at FROM devices_assignments"), \
            m.rows("SELECT * FROM devices_identities"), m.rows("SELECT * FROM devices_broker_logins")
    tx(m.c, dstore.record_broker_login, m.d1, "login-a", "created", T0)
    before = held()
    status, p = move(m, m.east, m.d1)
    assert (p["change"]["assigned_user_before"], p["change"]["assigned_user_after"]) == (m.user, m.user)
    assert m.apply(m.owner, p)[0] == 202 and held() == before and fleet_of(m, m.d1)[0] == m.east


def test_a_move_that_would_end_the_assignment_is_not_enabled_and_changes_nothing(m):
    tx(m.c, dstore.create_fleet, "west", m.owner, T0)
    west = m.rows("SELECT fleet_id FROM devices_fleets WHERE name = 'west'")[0][0]
    was, log = fleet_of(m, m.d1), entries(m)
    assert move(m, west, m.d1) == (501, {"code": "not_enabled", "retryable": False})
    assert m.previews() == [] and fleet_of(m, m.d1) == was and entries(m) == log
    unassign(m.c, m.d1)  # the owner ends the assignment first
    assert moved(m, west, m.d1)["job"] is None and fleet_of(m, m.d1)[0] == west


@pytest.mark.parametrize("body", [{}, {"fleet_id": None}, {"fleet_id": 5}, {"fleet_id": ""}, {"fleet_id": ".."},
                                  {"fleet_id": "a b"}, {"fleet_id": "x", "note": "hello"}])
def test_a_request_that_is_not_a_moves_is_an_invalid_value(m, body):
    assert m.preview(m.owner, m.d2, MOVE, **body) == (422, {"code": "invalid_value", "retryable": False})
    assert m.previews() == []


def test_the_fleet_the_device_is_in_is_an_invalid_value(m):
    assert move(m, m.north)[1]["code"] == "invalid_value" and m.previews() == []


# -- who, and where to ------------------------------------------------------------------------------------------------

def test_only_an_owner_of_both_fleets_moves_a_device_and_a_fleet_unknown_to_them_is_not_found(m):
    for who, code in ((m.member, "forbidden"), (m.user, "forbidden"), (m.other_owner, "not_found")):
        assert move(m, m.east, who=who)[1]["code"] == code
    unknown = move(m, "flt_" + "0" * 32)
    assert move(m, m.south) == unknown == (404, {"code": "not_found", "retryable": False})
    assert move(m, m.south, who=m.owner2) == (403, {"code": "forbidden", "retryable": False})  # a member of it
    assert m.previews() == []


def test_an_instance_admin_moves_nothing_into_a_fleet_they_do_not_own(m):
    with transaction(m.c):
        m.c.execute("UPDATE identity_accounts SET instance_admin = 1 WHERE account_id IN (?, ?)", (m.owner, m.outsider))
    assert move(m, m.south)[1]["code"] == "forbidden" and move(m, m.east, who=m.outsider)[1]["code"] == "forbidden"


def test_an_agent_token_that_names_a_fleet_moves_no_device_out_of_it(m):
    with transaction(m.c):
        m.c.execute("UPDATE identity_accounts SET instance_admin = 1 WHERE account_id = ?", (m.owner,))

        def agent(**more):
            _, secret = tokens_store.mint(m.c, m.owner, {"class": "agent", "label": "a", "binding": {
                "areas": ["fleet"], "access": "write"}, "expires_in_s": 86400, **more}, T0)
            return tokens_store.by_secret(m.c, secret).id
        bound, free = agent(fleet_id=m.north), agent()
    m.sessions[m.owner] = {"user_id": m.owner, "session_ref": bound}
    assert move(m, m.east)[1]["code"] == "not_found"
    m.sessions[m.owner] = {"user_id": m.owner, "session_ref": free}
    assert move(m, m.east)[0] == 200


def test_the_destination_is_asked_again_at_the_apply(m):
    member(m.c, m.east, m.member, "owner")
    _, p = move(m, m.east)
    tx(m.c, dstore.grant_role, m.east, m.owner, "member", T0)
    assert m.apply(m.owner, p, token=False) == (403, {"code": "forbidden", "retryable": False})  # before the confirmation
    tx(m.c, dstore.remove_role, m.east, m.owner, T0)
    assert m.apply(m.owner, p)[1]["code"] == "not_found" and fleet_of(m, m.d2)[0] == m.north


def test_an_assignee_who_left_the_destination_since_the_preview_is_refused(m):
    _, p = move(m, m.east, m.d1)
    tx(m.c, dstore.remove_role, m.east, m.user, T0)
    assert m.apply(m.owner, p, token=False) == (422, {"code": "user_not_in_fleet", "retryable": False})
    assert fleet_of(m, m.d1)[0] == m.north


def test_a_device_assigned_since_the_preview_makes_it_stale(m):
    _, p = move(m, m.east)
    assign(m.c, m.d2, m.user)
    assert m.apply(m.owner, p)[1]["code"] == "stale_preview"


# -- jobs and credentials ---------------------------------------------------------------------------------------------

def test_a_device_with_a_job_that_has_not_ended_is_busy_for_a_move(m):
    _, p = move(m, m.east, m.d1)
    _, made = m.made(m.owner)
    assert move(m, m.east, m.d1) == (409, {"code": "device_busy", "retryable": False})  # it waits
    make_sent(m, 1)
    assert move(m, m.east, m.d1)[1]["code"] == "device_busy"  # it was sent
    with transaction(m.c):
        m.c.execute("UPDATE jobs_jobs SET state = 'running'")
    assert move(m, m.east, m.d1)[1]["code"] == "device_busy"
    assert m.apply(m.owner, p, key="k-2")[1]["code"] == "stale_preview"  # the job raised the revision
    assert move(m, m.east, m.d3)[0] == 200  # another device's job is not this one's


def test_a_job_opened_since_the_preview_is_busy_at_the_apply(m):
    m.made(m.owner)
    assert m.post(m.owner, "jobs/cancel", job_id=m.post(m.owner, "jobs/list")[1]["jobs"][0]["id"])[0] == 200
    _, p = move(m, m.east, m.d1)  # an ended job is no job in the way
    # a job made beside these routes, which raises no revision
    m.c.execute("INSERT INTO jobs_jobs (caller, device, command, request_body, state, created_at, updated_at, expires_at) "
                "SELECT caller, device, command, request_body, 'accepted', created_at, updated_at, expires_at FROM jobs_jobs")
    assert m.apply(m.owner, p, key="k-2", token=False) == (409, {"code": "device_busy", "retryable": False})
    assert fleet_of(m, m.d1)[0] == m.north


@pytest.mark.parametrize("lifecycle", ["revoked", "lost"])
def test_a_device_whose_credentials_ended_is_not_moved(m, lifecycle):
    with transaction(m.c):
        m.c.execute("UPDATE devices_devices SET lifecycle = ? WHERE device_id = ?", (lifecycle, m.d2))
    assert move(m, m.east)[1]["code"] == "device_revoked"
    with pytest.raises(dstore.DevicesRefused, match="revoked"):
        tx(m.c, dstore.move, m.d2, m.east, T0, m.owner)


def test_a_token_that_names_the_fleet_left_or_whose_minter_does_not_hold_the_device_there_stops(m):
    """The live check of the token contract, with no revocation (``at-bridge-live``)."""
    named = mint(m, m.owner, m.d1, "bridge")     # names the fleet left (below)
    stays = mint(m, m.owner, m.d1, "bridge")     # its minter owns both fleets
    co_owner = mint(m, m.owner2, m.d1, "bridge")  # an owner of the fleet left only
    user = mint(m, m.user, m.d1, "bridge")       # the assignee, kept
    m.c.execute("UPDATE tokens_tokens SET fleet_id = ? WHERE seq = ?", (m.north, named))

    def live():
        rows = [tokens_store._row(r) for r in m.c.execute(f"SELECT {tokens_store._COLS} FROM tokens_tokens")]
        return {r.seq for r in rows if tokens_store.alive(m.c, r, T0)}
    assert live() == {named, stays, co_owner, user}
    moved(m, m.east, m.d1)
    assert live() == {stays, user}
    assert all(v == (None, None) for v in tokens(m).values())


def test_the_owners_of_the_fleet_left_lose_the_device_and_the_new_ones_have_it(m):
    member(m.c, m.east, m.member, "owner")
    moved(m, m.east)
    assert move(m, m.east, who=m.owner2)[1]["code"] == "not_found"
    assert offers(m, m.owner2)[1]["code"] == "not_found" and offers(m, m.member)[0] == 200


# -- the pending offer ------------------------------------------------------------------------------------------------

def test_a_move_withdraws_the_pending_offer_audited_after_it_in_the_fleet_left(m):
    offered(m, key="k-o")
    moved(m, m.east)
    assert [(o["id"], o["state"], o["withdrawn_at"]) for o in offers(m)[1]["items"]] == [("aoff-1", "withdrawn", T0)]
    assert entries(m)[1:] == [
        (m.owner, "device_moved", m.east, m.north, m.d2, None, "prv-2", None),
        (m.owner, "offer_withdrawn", m.north, None, m.d2, m.member, "prv-2", "aoff-1")]


def test_the_offer_of_another_device_stays_and_one_whose_time_is_up_is_not_withdrawn(m):
    other = device(m.c, m.north, "companion", "other")
    offered(m, device_id=other, key="k-a")
    offered(m, key="k-b", expires_in_s=300)
    m.rig.clock.advance(300)
    moved(m, m.east)
    assert [o["state"] for o in offers(m)[1]["items"]] == ["expired"]
    assert [o["state"] for o in offers(m, device_id=other)[1]["items"]] == ["pending"]
    assert [e[1] for e in entries(m)].count("offer_withdrawn") == 0


def test_the_contracts_case_of_a_withdrawn_offer_replays_but_for_the_accepts(case_rig):  # noqa: F811
    """``off-16`` without its accepts of a withdrawn offer: an answer to an offer is Issue #491's."""
    case = next(c for c in json.loads((CASES / "offers.json").read_text("utf-8"))["cases"] if c["id"] == "off-16")
    steps = [s for s in case["steps"] if s.get("op") != "offer-answered"]
    assert len(case["steps"]) - len(steps) == 2
    bad, ran, _ = replay(case_rig, {**case, "steps": steps})
    assert bad == [] and ran == sum(s["do"] in ("preview", "apply", "offers") for s in steps) == 16


# -- the audit, and a change that fails half way ------------------------------------------------------------------------

def test_a_move_is_in_the_log_of_both_fleets_and_what_came_before_stays_with_the_one_left(m):
    offered(m, key="k-o")
    moved(m, m.east)
    log = {f: [e["action"] for e in commands.access_audit(m.c, fleet_id=f)] for f in (m.north, m.east, m.south)}
    assert log == {m.north: ["offer_made", "device_moved", "offer_withdrawn"], m.east: ["device_moved"], m.south: []}


def test_the_database_lets_a_move_and_nothing_else_name_the_fleet_left(m):
    for action, left in (("device_moved", None), ("device_removed", m.north)):
        with pytest.raises(sqlite3.IntegrityError, match="audit_move"):
            tx(m.c, dstore.audit, T0, m.owner, action, fleet_id=m.east, from_fleet_id=left, device_id=m.d2)


@pytest.mark.parametrize("fails", [
    "BEFORE INSERT ON devices_audit WHEN NEW.action = 'device_moved'",
    "BEFORE INSERT ON devices_audit WHEN NEW.action = 'offer_withdrawn'",
    "BEFORE UPDATE OF consumed ON jobs_dm_previews",
    "BEFORE INSERT ON jobs_dm_applies"])
def test_a_failure_at_any_step_keeps_the_device_and_its_offer_as_they_were(m, fails):
    offered(m, key="k-o")
    was, log = fleet_of(m, m.d2), entries(m)
    _, p = move(m, m.east)
    m.c.execute(f"CREATE TRIGGER test_fails {fails} BEGIN SELECT RAISE(ABORT, 'down'); END")
    assert m.apply(m.owner, p) == (503, {"code": "unavailable", "retryable": True})
    assert fleet_of(m, m.d2) == was and entries(m) == log and offers(m)[1]["items"][0]["state"] == "pending"
    m.c.execute("DROP TRIGGER test_fails")
    assert m.apply(m.owner, p)[0] == 202 and fleet_of(m, m.d2)[0] == m.east


def test_a_move_needs_its_confirmation(m):
    _, p = move(m, m.east)
    assert m.apply(m.owner, p, token=False)[1]["code"] == "confirmation_required"
    assert m.apply(m.owner, p, token="ct_" + "0" * 32)[1]["code"] == "confirmation_invalid"
    assert fleet_of(m, m.d2)[0] == m.north and entries(m) == []


# -- the module's own change --------------------------------------------------------------------------------------------

def test_the_device_modules_own_move_refuses_a_removed_device_and_an_assignee_who_may_not_hold_it(m):
    with pytest.raises(dstore.DevicesRefused) as e:
        tx(m.c, dstore.move, m.d1, m.south, T0, m.owner)
    assert e.value.code == "user_not_in_fleet"
    with transaction(m.c):
        m.c.execute("UPDATE devices_devices SET removed_at = ? WHERE device_id = ?", (T0, m.d2))
    for device_id in (m.d2, "dev_nope"):
        with pytest.raises(dstore.DevicesRefused) as e:
            tx(m.c, dstore.move, device_id, m.east, T0, m.owner)
        assert e.value.code == "not_found"
