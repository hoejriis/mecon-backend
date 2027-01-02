"""The devices schema and store: one live assignment per device and five per account held by the database, an
assignment kept as history, the preconditions named by the database, audit entries and authorization_changed events
written by trigger and failing closed, the system unassignment on disable, the last owner, the views, and the module's
dependency on the identity and messaging steps."""
import sqlite3

import pytest

from devices_helpers import (REFUSE_AUDIT, T0, account, assign, audit_rows, device, events, fleet, live, member,
                             migrated, raw_assign, tx, unassign)
from helpers import make_cfg, schema
from mecon_core import migrations as M
from mecon_core.db import connect
from mecon_core.devices import store
from mecon_core.devices.store import DevicesRefused
from mecon_core.identity import api as identity_api
from mecon_core.registry import MODULES
from mecon_core.service import Core


@pytest.fixture
def conn(tmp_path):
    c = migrated(str(tmp_path / "core.sqlite3"))
    yield c
    c.close()


@pytest.fixture
def world(conn):
    """Fleet north (owner olga) with members alice and dora and a Companion; fleet south (owner sam) with carol."""
    w = {n: account(conn, n) for n in ("olga", "alice", "dora", "sam", "carol", "stranger")}
    w["north"] = fleet(conn, w["olga"], "north")
    w["south"] = fleet(conn, w["sam"], "south")
    for n in ("alice", "dora"):
        member(conn, w["north"], w[n])
    member(conn, w["south"], w["carol"])
    w["dev"] = device(conn, w["north"])
    w["south_dev"] = device(conn, w["south"])
    return w


def db_refuses(message):
    return pytest.raises(sqlite3.IntegrityError, match=f"^{message}$")


def drop_preconditions(conn):
    """Without the trigger that names reasons, the indexes and NOT NULL must still hold on their own."""
    conn.execute("DROP TRIGGER devices_assignments_preconditions")


# ---- one assignee per device -----------------------------------------------------------------------------------------

def test_a_second_live_assignment_of_a_device_is_refused_by_the_database(conn, world):
    assign(conn, world["dev"], world["alice"])
    with db_refuses("device_assigned"):
        raw_assign(conn, world["dev"], world["dora"])
    with pytest.raises(DevicesRefused) as e:
        assign(conn, world["dev"], world["dora"])
    assert e.value.code == "device_assigned"
    assert live(conn, world["dev"]) == (world["alice"], 1)


def test_the_unique_index_alone_refuses_a_second_live_assignment(conn, world):
    assign(conn, world["dev"], world["alice"])
    drop_preconditions(conn)
    with db_refuses("UNIQUE constraint failed: devices_assignments.device_id"):
        raw_assign(conn, world["dev"], world["dora"])


def test_a_reassignment_is_an_unassignment_then_a_new_row(conn, world):
    a1, _ = assign(conn, world["dev"], world["alice"], T0)
    assert unassign(conn, world["dev"], T0 + 1) == (a1, world["alice"])
    a2, slot = assign(conn, world["dev"], world["dora"], T0 + 2)
    assert a2 != a1 and slot == 1 and live(conn, world["dev"]) == (world["dora"], 1)
    rows = conn.execute("SELECT account_id, ended_at, ended_by, end_reason FROM devices_assignments "
                        "ORDER BY started_at").fetchall()
    assert rows == [(world["alice"], T0 + 1, "local operator", "unassigned"), (world["dora"], None, None, None)]


# ---- five per account --------------------------------------------------------------------------------------------------

def five(conn, w, who="alice"):
    devs = [device(conn, w["north"], label=f"handheld {i}") for i in range(6)]
    for d in devs[:5]:
        assign(conn, d, w[who])
    return devs


def test_a_sixth_device_is_refused_by_the_database(conn, world):
    devs = five(conn, world)
    assert sorted(live(conn, d)[1] for d in devs[:5]) == [1, 2, 3, 4, 5]
    with db_refuses("assignment_limit"):
        raw_assign(conn, devs[5], world["alice"])
    with pytest.raises(DevicesRefused) as e:
        assign(conn, devs[5], world["alice"])
    assert e.value.code == "assignment_limit" and live(conn, devs[5]) is None


def test_the_slot_and_its_index_alone_refuse_a_sixth(conn, world):
    devs = five(conn, world)
    drop_preconditions(conn)
    with db_refuses("NOT NULL constraint failed: devices_assignments.slot"):
        raw_assign(conn, devs[5], world["alice"])  # the store's own statement: no free slot
    with db_refuses("UNIQUE constraint failed: devices_assignments.account_id, devices_assignments.slot"):
        raw_assign(conn, devs[5], world["alice"], slot=3)  # a hand-written slot already taken
    with db_refuses("CHECK constraint failed: slot BETWEEN 1 AND 5"):
        raw_assign(conn, devs[5], world["alice"], slot=6)
    assert live(conn, devs[5]) is None


def test_an_ended_assignment_frees_its_slot_for_the_next(conn, world):
    devs = five(conn, world)
    third = [d for d in devs[:5] if live(conn, d)[1] == 3][0]
    unassign(conn, third)
    assert assign(conn, devs[5], world["alice"])[1] == 3


def test_the_limit_is_per_account(conn, world):
    devs = five(conn, world)
    assert assign(conn, devs[5], world["dora"])[1] == 1


# ---- the preconditions, named by the database ----------------------------------------------------------------------

def test_an_assignment_to_a_non_member_is_refused_by_the_database(conn, world):
    for who in ("stranger", "carol", "sam"):  # no role, a member of another fleet, another fleet's owner
        with db_refuses("user_not_in_fleet"):
            raw_assign(conn, world["dev"], world[who])
    assert live(conn, world["dev"]) is None


def test_a_disabled_account_cannot_be_assigned_and_an_invited_member_can(conn, world):
    ivy = account(conn, "ivy", state="invited")
    member(conn, world["north"], ivy)
    conn.execute("UPDATE identity_accounts SET state = 'disabled' WHERE account_id = ?", (world["dora"],))
    with db_refuses("user_not_in_fleet"):
        raw_assign(conn, world["dev"], world["dora"])
    assert assign(conn, world["dev"], ivy)[1] == 1


def test_the_owner_of_the_fleet_can_be_assigned(conn, world):
    assert assign(conn, world["dev"], world["olga"])[1] == 1


@pytest.mark.parametrize("lifecycle", ["revoked", "lost"])
def test_a_revoked_or_lost_device_cannot_be_assigned(conn, world, lifecycle):
    conn.execute("UPDATE devices_devices SET lifecycle = ? WHERE device_id = ?", (lifecycle, world["dev"]))
    with db_refuses("device_revoked"):
        raw_assign(conn, world["dev"], world["alice"])


def test_only_a_companion_can_be_assigned(conn, world):
    rep = device(conn, world["north"], role="repeater")
    with db_refuses("unsupported"):
        raw_assign(conn, rep, world["alice"])
    with pytest.raises(DevicesRefused) as e:
        assign(conn, rep, world["alice"])
    assert e.value.code == "unsupported"


def test_an_unknown_device_is_not_found(conn, world):
    with db_refuses("not_found"):
        raw_assign(conn, "dev_" + "0" * 32, world["alice"])


def test_an_assignment_cannot_be_inserted_already_ended(conn, world):
    with db_refuses("assignment_history"):
        raw_assign(conn, world["dev"], world["alice"], ended_at=T0, ended_by="local operator",
                   end_reason="unassigned")


# ---- an assignment is history ----------------------------------------------------------------------------------------

def test_an_ended_assignment_cannot_change(conn, world):
    a, _ = assign(conn, world["dev"], world["alice"])
    unassign(conn, world["dev"], T0 + 5)
    for sql in ("UPDATE devices_assignments SET end_reason = 'account_disabled' WHERE assignment_id = ?",
                "UPDATE devices_assignments SET ended_at = ended_at + 1 WHERE assignment_id = ?",
                "UPDATE devices_assignments SET ended_by = 'system' WHERE assignment_id = ?",
                "UPDATE devices_assignments SET ended_at = NULL, ended_by = NULL, end_reason = NULL "
                "WHERE assignment_id = ?"):
        with db_refuses("assignment_history"):
            conn.execute(sql, (a,))
    assert conn.execute("SELECT ended_at, ended_by, end_reason FROM devices_assignments WHERE assignment_id = ?",
                        (a,)).fetchone() == (T0 + 5, "local operator", "unassigned")


@pytest.mark.parametrize("change", ["slot = 2", "account_id = ?", "device_id = ?", "started_at = started_at - 1",
                                    "started_by = 'system'", "assignment_id = 'asg_x'"])
def test_only_the_end_columns_of_a_live_assignment_change(conn, world, change):
    a, _ = assign(conn, world["dev"], world["alice"])
    other = {"account_id = ?": world["dora"], "device_id = ?": device(conn, world["north"])}.get(change)
    with db_refuses("assignment_history"):
        conn.execute(f"UPDATE devices_assignments SET {change} WHERE assignment_id = ?",
                     ((other, a) if other else (a,)))
    assert live(conn, world["dev"]) == (world["alice"], 1)


def test_assignments_cannot_be_deleted(conn, world):
    assign(conn, world["dev"], world["alice"])
    with db_refuses("assignment_history"):
        conn.execute("DELETE FROM devices_assignments")  # a live one
    unassign(conn, world["dev"])
    with db_refuses("assignment_history"):
        conn.execute("DELETE FROM devices_assignments")  # an ended one
    assert conn.execute("SELECT count(*) FROM devices_assignments").fetchone()[0] == 1


# ---- audit, events and the revision --------------------------------------------------------------------------------

def test_every_change_writes_one_audit_entry_of_ids_only(conn, world):
    before = len(audit_rows(conn))
    a, _ = assign(conn, world["dev"], world["alice"])
    unassign(conn, world["dev"])
    rows = audit_rows(conn)[before:]
    assert rows == [("local operator", "device_assigned", world["north"], world["dev"], world["alice"], a),
                    ("local operator", "device_unassigned", world["north"], world["dev"], world["alice"], a)]
    cols = [r[1] for r in conn.execute("PRAGMA table_info(devices_audit)")]
    assert cols == ["seq", "at", "actor", "action", "fleet_id", "device_id", "account_id", "assignment_id",
                    "enrolment_id", "job_id", "preview_id", "offer_id", "replaced_by_offer_id", "from_fleet_id"]
    actions = [r[1] for r in audit_rows(conn)]
    assert actions[:2] == ["fleet_created", "fleet_created"] and actions.count("fleet_role_granted") == 3
    assert actions.count("device_registered") == 2


def test_a_hand_written_assignment_is_audited_too(conn, world):
    raw_assign(conn, world["dev"], world["alice"])
    assert audit_rows(conn)[-1][:2] == ("local operator", "device_assigned")


def test_role_changes_and_removals_are_audited(conn, world):
    tx(conn, store.grant_role, world["north"], world["alice"], "owner", T0)
    tx(conn, store.grant_role, world["north"], world["alice"], "member", T0)
    tx(conn, store.remove_role, world["north"], world["dora"], T0)
    assert [r[1:] for r in audit_rows(conn)[-3:]] == [
        ("fleet_role_changed", world["north"], None, world["alice"], None),
        ("fleet_role_changed", world["north"], None, world["alice"], None),
        ("fleet_role_removed", world["north"], None, world["dora"], None)]


@pytest.mark.parametrize("step", ["assign", "unassign", "grant", "remove", "create", "add", "disable"])
def test_the_audit_fails_closed(conn, world, step):
    """When the audit log refuses its entry, the change does not happen."""
    if step in ("unassign", "disable"):
        assign(conn, world["dev"], world["alice"])
    conn.execute(REFUSE_AUDIT)
    before = (schema_rows(conn), events(conn))
    with pytest.raises(sqlite3.IntegrityError, match="the audit log refuses"):
        if step == "assign":
            assign(conn, world["dev"], world["alice"])
        elif step == "unassign":
            unassign(conn, world["dev"])
        elif step == "grant":
            member(conn, world["north"], world["stranger"])
        elif step == "remove":
            tx(conn, store.remove_role, world["north"], world["dora"], T0)
        elif step == "create":
            fleet(conn, world["stranger"], "west")
        elif step == "add":
            device(conn, world["north"])
        else:
            identity_api.commands.disable(conn, world["alice"], T0 + 9)
    assert (schema_rows(conn), events(conn)) == before


def schema_rows(conn):
    out = {}
    for t in ("devices_fleets", "devices_fleet_roles", "devices_devices", "devices_assignments", "devices_audit",
              "identity_accounts", "identity_sessions"):
        out[t] = conn.execute(f"SELECT * FROM {t} ORDER BY 1, 2").fetchall()
    return out


def test_an_assignment_start_and_end_notify_the_account_and_raise_the_revision(conn, world):
    rev = lambda: conn.execute("SELECT revision FROM devices_devices WHERE device_id = ?",  # noqa: E731
                               (world["dev"],)).fetchone()[0]
    assert rev() == 1 and events(conn) == []
    assign(conn, world["dev"], world["alice"])
    assert rev() == 2
    unassign(conn, world["dev"])
    assign(conn, world["dev"], world["dora"])
    assert rev() == 4
    ac = ("authorization_changed", None, "account")
    assert events(conn) == [(*ac, world["alice"]), (*ac, world["alice"]), (*ac, world["dora"])]


def test_a_role_change_or_removal_notifies_the_account(conn, world):
    tx(conn, store.grant_role, world["north"], world["alice"], "owner", T0 + 3)
    tx(conn, store.grant_role, world["north"], world["alice"], "member", T0 + 4)
    tx(conn, store.remove_role, world["north"], world["dora"], T0 + 5)
    ac = ("authorization_changed", None, "account")
    assert events(conn) == [(*ac, world["alice"]), (*ac, world["alice"]), (*ac, world["dora"])]


# ---- disable unassigns, by the system ----------------------------------------------------------------------------------

def test_disabling_an_account_ends_its_assignments_by_the_system(conn, world):
    other = device(conn, world["north"], label="spare")
    a1, _ = assign(conn, world["dev"], world["alice"], T0)
    assign(conn, other, world["dora"], T0)
    out = identity_api.commands.disable(conn, world["alice"], T0 + 50)
    assert "disabled" in out.message
    assert live(conn, world["dev"]) is None and live(conn, other) == (world["dora"], 1)
    assert conn.execute("SELECT ended_at, ended_by, end_reason FROM devices_assignments WHERE assignment_id = ?",
                        (a1,)).fetchone() == (T0 + 50, "system", "account_disabled")
    assert audit_rows(conn)[-1] == ("system", "device_unassigned", world["north"], world["dev"], world["alice"], a1)
    assert events(conn)[-1] == ("authorization_changed", None, "account", world["alice"])
    # Enabling the account again restores nothing.
    conn.execute("UPDATE identity_accounts SET state = 'active', updated_at = ? WHERE account_id = ?",
                 (T0 + 60, world["alice"]))
    assert live(conn, world["dev"]) is None


def test_a_change_other_than_disabling_ends_no_assignment(conn, world):
    assign(conn, world["dev"], world["alice"])
    conn.execute("UPDATE identity_accounts SET instance_admin = 1, updated_at = ? WHERE account_id = ?",
                 (T0 + 1, world["alice"]))
    assert live(conn, world["dev"]) == (world["alice"], 1)


# ---- the last owner and members who hold devices ---------------------------------------------------------------------

def test_the_last_owner_cannot_be_removed_or_demoted(conn, world):
    with db_refuses("last_owner"):
        conn.execute("DELETE FROM devices_fleet_roles WHERE fleet_id = ? AND account_id = ?",
                     (world["north"], world["olga"]))
    with db_refuses("last_owner"):
        conn.execute("UPDATE devices_fleet_roles SET role = 'member' WHERE fleet_id = ? AND account_id = ?",
                     (world["north"], world["olga"]))
    for fn, args in ((store.remove_role, (world["north"], world["olga"], T0)),
                     (store.grant_role, (world["north"], world["olga"], "member", T0))):
        with pytest.raises(DevicesRefused) as e:
            tx(conn, fn, *args)
        assert e.value.code == "last_owner"
    assert store.role_of(conn, world["north"], world["olga"]) == "owner"


def test_an_owner_with_a_co_owner_can_be_removed_or_demoted(conn, world):
    member(conn, world["north"], world["alice"], "owner")
    tx(conn, store.grant_role, world["north"], world["olga"], "member", T0)
    with pytest.raises(DevicesRefused) as e:
        tx(conn, store.grant_role, world["north"], world["alice"], "member", T0)
    assert e.value.code == "last_owner"
    tx(conn, store.remove_role, world["north"], world["olga"], T0)
    assert store.fleets_without_owner(conn) == []


def test_a_role_row_cannot_move(conn, world):
    for col, val in (("fleet_id", world["south"]), ("account_id", world["stranger"])):
        with db_refuses("role_fixed"):
            conn.execute(f"UPDATE devices_fleet_roles SET {col} = ? WHERE fleet_id = ? AND account_id = ?",
                         (val, world["north"], world["dora"]))


def test_a_member_who_holds_a_device_of_the_fleet_cannot_be_removed(conn, world):
    assign(conn, world["dev"], world["alice"])
    with db_refuses("member_assigned"):
        conn.execute("DELETE FROM devices_fleet_roles WHERE fleet_id = ? AND account_id = ?",
                     (world["north"], world["alice"]))
    with pytest.raises(DevicesRefused) as e:
        tx(conn, store.remove_role, world["north"], world["alice"], T0)
    assert e.value.code == "member_assigned"
    member(conn, world["south"], world["alice"])  # a role in another fleet is not held back by north's device
    tx(conn, store.remove_role, world["south"], world["alice"], T0)
    unassign(conn, world["dev"])
    tx(conn, store.remove_role, world["north"], world["alice"], T0)
    assert store.role_of(conn, world["north"], world["alice"]) is None


def test_check_reports_a_fleet_with_no_owner(tmp_path):
    core = Core(make_cfg(tmp_path)).open()
    try:
        assert core.full_check() == {"core": []}
        c = connect(core.path("core"))
        c.execute("INSERT INTO devices_fleets (fleet_id, name, created_at, updated_at) VALUES ('flt_x', 'x', 1, 1)")
        c.close()
        assert core.full_check() == {"core": ["devices: fleet flt_x has no owner"]}
    finally:
        core.close()


# ---- the views --------------------------------------------------------------------------------------------------------

def principals(conn, account_id):
    return sorted(conn.execute("SELECT device_id, principal FROM devices_v_principals WHERE account_id = ?",
                               (account_id,)).fetchall())


def test_the_views_give_assigned_user_only_for_a_live_assignment_of_an_active_account(conn, world):
    assign(conn, world["dev"], world["alice"])
    assert principals(conn, world["alice"]) == [(world["dev"], "assigned_user"), (world["dev"], "fleet_member")]
    assert principals(conn, world["olga"]) == [(world["dev"], "fleet_owner")]  # the owner is not the assignee
    assert principals(conn, world["carol"]) == [(world["south_dev"], "fleet_member")]
    assert principals(conn, world["stranger"]) == []
    unassign(conn, world["dev"])
    assert principals(conn, world["alice"]) == [(world["dev"], "fleet_member")]
    assign(conn, world["dev"], world["alice"])
    conn.execute("UPDATE identity_accounts SET state = 'invited' WHERE account_id = ?", (world["alice"],))
    assert principals(conn, world["alice"]) == []
    assert conn.execute("SELECT fleet_id, principal FROM devices_v_fleet_principals WHERE account_id = ?",
                        (world["olga"],)).fetchall() == [(world["north"], "fleet_owner")]


# ---- migrations ------------------------------------------------------------------------------------------------------

def test_the_devices_step_goes_down_and_up_again_to_the_same_schema(tmp_path):
    path = str(tmp_path / "core.sqlite3")
    conn = migrated(path)
    devices = next(m for m in MODULES if m.name == "devices")
    tokens = next(m for m in MODULES if m.name == "tokens")  # it depends on devices: down first, up last
    custody = next(m for m in MODULES if m.name == "custody")  # so does custody (its trigger on the assignments)
    first = schema(path)
    M.down(conn, custody, 0)
    M.down(conn, tokens, 0)
    M.down(conn, devices, 0)
    assert not [r for r in schema(path) if r[1].startswith("devices_")]
    M.up(conn, devices)
    M.up(conn, tokens)
    M.up(conn, custody)
    assert schema(path) == first
    conn.close()


def test_identity_and_messaging_cannot_go_down_under_devices(tmp_path):
    core = Core(make_cfg(tmp_path, migrate_on_start=False))
    core.secure_dirs()
    core.check_start()
    core.migrate_up()
    for module in ("identity", "messaging"):
        with pytest.raises(M.MigrationRefused, match=f"devices.* depends on {module}"):
            core.migrate_down(module, to=0)
    assert core.schema_versions()["identity"] == 5
    with pytest.raises(M.MigrationRefused, match="tokens, custody depends on devices"):
        core.migrate_down("devices", to=0)
    core.migrate_down("devices")  # step 10 (the answers to offers) only: nothing depends on it
    assert core.schema_versions()["devices"] == 9
    core.migrate_down("devices")  # step 9 (the authority record) only: nothing depends on it
    assert core.schema_versions()["devices"] == 8
    core.migrate_down("devices")  # step 8 (an offer to an address) only: nothing depends on it
    assert core.schema_versions()["devices"] == 7
    core.migrate_down("devices")  # step 7 (a move's entry) only: nothing depends on it
    assert core.schema_versions()["devices"] == 6
    core.migrate_down("devices")  # step 6 (offers) only: nothing depends on it
    assert core.schema_versions()["devices"] == 5
    core.migrate_down("devices")  # step 5 (a device's removal) only: nothing depends on it
    assert core.schema_versions()["devices"] == 4
    core.migrate_down("devices")  # step 4 (broker logins) only: nothing depends on it
    assert core.schema_versions()["devices"] == 3
    core.migrate_down("devices")  # step 3 (enrolment) only: nothing depends on it
    assert core.schema_versions()["devices"] == 2
    core.migrate_down("devices")  # step 2 (presence) only: nothing depends on it
    assert core.schema_versions()["devices"] == 1
    core.migrate_down("tokens")
    core.migrate_down("custody", to=0)
    core.migrate_down("devices")
    with pytest.raises(M.MigrationRefused, match="coverage_sources, diagnostics depends on identity"):
        core.migrate_down("identity", to=0)
    core.migrate_down("coverage_sources")
    core.migrate_down("diagnostics")
    core.migrate_down("identity", to=0)
    assert core.schema_versions() == {"messaging": 5, "identity": 0, "devices": 0, "observations": 3,
                                      "federation": 4, "operations": 4, "tokens": 0, "jobs": 10,
                                      "coverage_sources": 0, "custody": 0, "leases": 1, "diagnostics": 0}
    with pytest.raises(M.MigrationRefused, match="devices depends on identity, which is at step 0"):
        core.migrate_up("devices")
    core.migrate_up()
    assert core.at_head_missing() == []
