"""The capability resolver (mecon_core.access): every capability against each principal, deny by default, an unknown
capability, the session re-checked on every call, an admin-flag change and a demotion between two calls, the list
scope, the cursor codec, /lookup's capabilities and break_glass, and the route wrapper's order of checks."""
import base64
import dataclasses
import json
import secrets
import sqlite3

import pytest

from devices_helpers import T0, account, assign, device, fleet, member, migrated, tx, unassign
from identity_helpers import active_account, rig  # noqa: F401
from mecon_core import access
from mecon_core.access import CallerRef, Cursors, InvalidCursor, Refused, authorize
from mecon_core.db import connect, transaction
from mecon_core.devices import store as dstore
from mecon_core.errors import CoreUnavailable
from mecon_core.identity import store as istore

PROFILE = __import__("pathlib").Path(__file__).resolve().parents[2] / "contracts/device-management/v1/profile.json"
NOW = T0 + 10


@pytest.fixture
def conn(tmp_path):
    c = migrated(str(tmp_path / "core.sqlite3"))
    yield c
    c.close()


def session(conn, account_id: str, now: int = T0) -> CallerRef:
    s = tx(conn, istore.create_session, account_id, now)
    return CallerRef(account_id, s.session_ref)


@pytest.fixture
def world(conn):
    """Fleet north: owner nora (holds no device), members alice (holds dev_a), dora and bram, and olga, an owner who
    is also the assignee of dev_o. Fleet south: owner sam, member carol (holds dev_c). An Instance Admin root who owns
    no fleet, and sten, who is in no fleet. Each has a live session."""
    names = ("nora", "alice", "dora", "bram", "olga", "sam", "carol", "root", "sten")
    w = {n: account(conn, n, admin=(n == "root")) for n in names}
    w["north"] = fleet(conn, w["nora"], "north")
    w["south"] = fleet(conn, w["sam"], "south")
    for n in ("alice", "dora", "bram"):
        member(conn, w["north"], w[n])
    member(conn, w["north"], w["olga"], "owner")
    member(conn, w["south"], w["carol"])
    w["dev_a"], w["dev_o"], w["dev_n"] = (device(conn, w["north"], label=x) for x in ("a", "o", "n"))
    w["dev_c"] = device(conn, w["south"], label="c")
    assign(conn, w["dev_a"], w["alice"])
    assign(conn, w["dev_o"], w["olga"])
    assign(conn, w["dev_c"], w["carol"])
    w["ref"] = {n: session(conn, w[n]) for n in names}
    return w


def served(monkeypatch, **changes):
    """Every row of the table served (as the operations will be), with optional row changes."""
    table = {k: dataclasses.replace(v, served=True) for k, v in access.CAPABILITIES.items()}
    for name, row in changes.items():
        table[name.replace("__", ".")] = row
    monkeypatch.setattr(access, "CAPABILITIES", table)
    return table


def outcome(conn, ref, cap, rid=None):
    try:
        a = authorize(conn, ref, cap, rid, now=NOW)
        return ("allowed", a.principals)
    except Refused as r:
        return (r.reason, None)


# What each actor holds toward a north device that alice holds (dev_a), and toward olga's (dev_o).
HELD_DEV_A = {
    "alice": {"assigned_user", "fleet_member"}, "nora": {"fleet_owner"}, "olga": {"fleet_owner"},
    "dora": {"fleet_member"}, "bram": {"fleet_member"}, "root": {"instance_admin"},
    "sam": set(), "carol": set(), "sten": set(),
}
HELD_DEV_O = {**HELD_DEV_A, "alice": {"fleet_member"}, "olga": {"fleet_owner", "assigned_user"}}
HELD_NORTH = {"alice": {"fleet_member"}, "nora": {"fleet_owner"}, "olga": {"fleet_owner"}, "dora": {"fleet_member"},
              "bram": {"fleet_member"}, "root": {"instance_admin"}, "sam": set(), "carol": set(), "sten": set()}


def expected(held: set, allow: frozenset):
    if held & allow:
        return ("allowed", frozenset(held & allow))
    return ("forbidden", None) if held else ("not_found", None)


# -- the table --------------------------------------------------------------------------------------------------------

def test_the_device_management_rows_are_the_profiles_allowlist_principal_for_principal():
    profile = json.loads(PROFILE.read_text("utf-8"))
    ops = {o["operation"]: frozenset(o["allow"]) for o in profile["operations"]}
    rows = {k: v.allow for k, v in access.CAPABILITIES.items() if v.source == "device-management"}
    assert rows == ops
    assert set(profile["principals"]) <= access.PRINCIPALS


def test_no_content_row_allows_an_owner_a_member_or_an_instance_admin():
    for row in access.CAPABILITIES.values():
        if row.content:
            assert not row.allow & {"fleet_owner", "fleet_member", "instance_admin"}, row.name
        assert "fleet_member" not in row.allow, row.name  # a relation, never a permission


def test_the_reader_rows_allow_the_assignee_and_the_caller_only():
    t = access.CAPABILITIES
    assert t["devices.list"].allow == {"assigned_user"} and t["devices.list"].resource == "device"
    assert t["events.device_status"].allow == {"assigned_user"} and t["events.device_status"].resource == "device"
    assert t["events.read"].allow == {"self"} and t["events.read"].resource == "account"


READER_ROWS = {"devices.list", "events.read", "events.device_status", "messaging.read", "messaging.mark_read"}


# The caller's own token management (contracts/access-tokens/v1), served beside the reader rows.
TOKEN_ROWS = {"tokens.manage"}
# Enrolment and the reads of a device and of a fleet's devices (contracts/device-management/v1), and the fleet reads:
# the device-management rows this core serves.
ENROLMENT_ROWS = {"enrolment.create", "enrolment.complete", "enrolment.read", "device.read", "fleet.inventory"}
FLEET_READ_ROWS = {"fleets.list", "fleet.accounts", "device.read"}
# A device's removal, revocation, report of loss and move (``jobs.dm``): rows of the profile, served now.
LIFECYCLE_ROWS = {"device.remove", "device.revoke", "device.report_lost", "device.move"}
# An offer of a device to an account and its withdrawal (``jobs.dm``) and the list of a device's offers (``devices.reads``).
OFFER_ROWS = {"device.offer", "device.offer_withdraw", "offers.list"}
# The device-management operations that make and manage jobs (``jobs.dm``): a change of a device a Fleet Owner previews
# and applies, the fleet a device is moved to, and the caller's own jobs. Rows of this core's own, beside the profile's.
JOB_ROWS = {"device.change", "fleet.move_into", "jobs.read", "jobs.cancel"}
# Native coverage credentials (Reader API draft 22): the caller's own sources.
COVERAGE_ROWS = {"coverage_sources.read", "coverage_sources.write"}
# Endpoint discovery (reader-core draft 18): a grant for the caller's own session. No area: no agent token reaches it.
CUSTODY_ROWS = {"custody.status"}
ENDPOINT_ROWS = {"endpoints.grant"}
# Device assignment offers (reader-core draft 21): the offers made to the caller. No area: no agent token reaches them.
ANSWER_ROWS = {"assignment_offers.read", "assignment_offers.answer"}
# Native push tokens (Reader API draft 28): the caller's own registrations. No area: no agent token reaches it.
PUSH_NATIVE_ROWS = {"push_native.manage"}
# Sends (reader-core "Sends"): as an identity the caller's own device carries.
SEND_ROWS = {"messaging.send", "messaging.send_read"}
# The Admin API's broker status: the Instance Admin's, and an agent token's with the ``admin`` area.
BROKER_ROWS = {"brokers.read"}
# The instance's last log events (admin-api readEvents): the Instance Admin's alone (tests/test_events.py).
INSTANCE_ROWS = {"instance_events.read"}
# App diagnostics (Reader API draft 29): the caller's own session. No area: no agent token reaches it.
DIAGNOSTICS_ROWS = {"diagnostics.submit"}
# admin-api public observation sources: the instance's, the Instance Admin's alone. No area: no agent token reaches them.
SOURCES_ROWS = {"sources.read", "sources.write"}
# The Deployment's retention (admin-api, settings-scopes): the Instance Admin's alone, by the same check.
RETENTION_ROWS = {"retention.read", "retention.write"}
SETTINGS_ROWS = SOURCES_ROWS | RETENTION_ROWS
# Offline leases: the caller's own session. No area: no agent token reaches them.
LEASE_ROWS = {"leases.issue", "leases.keys"}


def test_only_the_reader_rows_are_served_so_every_other_capability_is_unavailable(conn, world):
    served = (READER_ROWS | TOKEN_ROWS | ENROLMENT_ROWS | JOB_ROWS | COVERAGE_ROWS | ENDPOINT_ROWS | FLEET_READ_ROWS
              | CUSTODY_ROWS | PUSH_NATIVE_ROWS | LIFECYCLE_ROWS | OFFER_ROWS | BROKER_ROWS
              | INSTANCE_ROWS | SETTINGS_ROWS
              | DIAGNOSTICS_ROWS | LEASE_ROWS | SEND_ROWS | ANSWER_ROWS)
    assert {k for k, v in access.CAPABILITIES.items() if v.served} == served
    for name in set(access.CAPABILITIES) - served:
        for who in ("alice", "nora", "root"):
            assert outcome(conn, world["ref"][who], name, world["dev_a"]) == ("unavailable", None), name
            assert outcome(conn, world["ref"][who], name) == ("unavailable", None), name
    assert outcome(conn, world["ref"]["alice"], "devices.list", world["dev_a"]) == ("allowed", {"assigned_user"})
    assert outcome(conn, world["ref"]["nora"], "devices.list", world["dev_a"]) == ("forbidden", None)
    assert outcome(conn, world["ref"]["root"], "events.device_status", world["dev_a"]) == ("forbidden", None)


def test_an_instance_row_is_the_instance_admins_alone(conn, world):
    for who in ("alice", "nora", "carol"):
        assert outcome(conn, world["ref"][who], "brokers.read") == ("forbidden", None), who
    assert outcome(conn, world["ref"]["root"], "brokers.read") == ("allowed", {"instance_admin"})


def test_a_table_with_an_unknown_principal_or_kind_is_refused_at_import():
    bad = access.Capability("x.y", "device", frozenset({"anyone"}), False, True, "core")
    with pytest.raises(ValueError):
        access._rows(bad)
    with pytest.raises(ValueError):
        access._rows(dataclasses.replace(bad, allow=frozenset(), resource="planet"))
    ok = dataclasses.replace(bad, allow=frozenset())
    with pytest.raises(ValueError):
        access._rows(ok, ok)


# -- every capability against each principal --------------------------------------------------------------------------

def test_every_device_capability_against_each_principal(conn, world, monkeypatch):
    table = served(monkeypatch)
    for name, row in table.items():
        if row.resource != "device":
            continue
        for who, held in HELD_DEV_A.items():
            assert outcome(conn, world["ref"][who], name, world["dev_a"]) == expected(held, row.allow), (name, who)
        for who, held in HELD_DEV_O.items():
            assert outcome(conn, world["ref"][who], name, world["dev_o"]) == expected(held, row.allow), (name, who)


def test_every_fleet_capability_against_each_principal(conn, world, monkeypatch):
    table = served(monkeypatch)
    for name, row in table.items():
        if row.resource != "fleet":
            continue
        for who, held in HELD_NORTH.items():
            assert outcome(conn, world["ref"][who], name, world["north"]) == expected(held, row.allow), (name, who)


def test_every_account_capability_against_each_principal(conn, world, monkeypatch):
    table = served(monkeypatch)
    owners = {"nora", "olga", "sam"}
    for name, row in table.items():
        if row.resource != "account":
            continue
        for who in HELD_NORTH:
            held = {"self"} | ({"fleet_owner"} if who in owners else set()) | (
                {"instance_admin"} if who == "root" else set())
            me = world[who]
            assert outcome(conn, world["ref"][who], name) == expected(held, row.allow), (name, who)
            assert outcome(conn, world["ref"][who], name, me) == expected(held, row.allow), (name, who)
            # another account is never the caller's: no relation, whoever asks
            other = world["sten"] if who != "sten" else world["alice"]
            assert outcome(conn, world["ref"][who], name, other) == ("not_found", None), (name, who)


def test_the_assignee_reads_their_device_and_nobody_else_does(conn, world, monkeypatch):
    served(monkeypatch)
    ref = world["ref"]
    assert outcome(conn, ref["alice"], "devices.list", world["dev_a"]) == ("allowed", {"assigned_user"})
    assert outcome(conn, ref["alice"], "events.device_status", world["dev_a"])[0] == "allowed"
    for who in ("nora", "olga", "dora", "bram", "root"):  # a relation, no permission
        assert outcome(conn, ref[who], "devices.list", world["dev_a"]) == ("forbidden", None), who
        assert outcome(conn, ref[who], "events.device_status", world["dev_a"]) == ("forbidden", None), who
    for who in ("sam", "carol", "sten"):  # no relation: the same as a missing device
        assert outcome(conn, ref[who], "devices.list", world["dev_a"]) == ("not_found", None), who
    for who in HELD_DEV_A:
        assert outcome(conn, ref[who], "devices.list", "dev_" + "0" * 32) == ("not_found", None)
    # the Fleet Owner reads the device, as device-management's device.read allows; the member does not
    assert outcome(conn, ref["nora"], "device.read", world["dev_a"]) == ("allowed", {"fleet_owner"})
    assert outcome(conn, ref["dora"], "device.read", world["dev_a"]) == ("forbidden", None)
    assert outcome(conn, ref["root"], "device.read", world["dev_a"]) == ("forbidden", None)


def test_an_owner_who_is_also_the_assignee_holds_both(conn, world, monkeypatch):
    served(monkeypatch)
    a = authorize(conn, world["ref"]["olga"], "device.read", world["dev_o"], now=NOW)
    assert a.principals == {"assigned_user", "fleet_owner"} and a.account_id == world["olga"]
    assert authorize(conn, world["ref"]["olga"], "devices.list", world["dev_o"], now=NOW).principals == {
        "assigned_user"}


def test_an_ended_assignment_and_a_disabled_account_hold_nothing(conn, world, monkeypatch):
    served(monkeypatch)
    unassign(conn, world["dev_a"])
    assert outcome(conn, world["ref"]["alice"], "devices.list", world["dev_a"]) == ("forbidden", None)  # a member
    tx(conn, istore.disable, world["carol"], T0 + 5)
    assert outcome(conn, world["ref"]["carol"], "devices.list", world["dev_c"]) == ("session_ended", None)
    new = session(conn, world["carol"], T0 + 6)  # a session row written by hand cannot revive a disabled account
    assert outcome(conn, new, "devices.list", world["dev_c"]) == ("session_ended", None)


# -- deny by default ------------------------------------------------------------------------------------------------

def test_an_unknown_capability_is_unavailable_for_everyone(conn, world, monkeypatch):
    served(monkeypatch)
    for who in HELD_DEV_A:
        for name in ("devices.delete", "", "DEVICES.LIST", "devices.list ", "messages.read"):
            assert outcome(conn, world["ref"][who], name, world["dev_a"]) == ("unavailable", None)
            assert outcome(conn, world["ref"][who], name) == ("unavailable", None)


def test_a_row_that_allows_no_one_refuses_everyone(conn, world, monkeypatch):
    empty = access.Capability("devices.list", "device", frozenset(), False, True, "core")
    served(monkeypatch, devices__list=empty, events__read=dataclasses.replace(empty, name="events.read",
                                                                               resource="account"))
    for who in HELD_DEV_A:
        assert outcome(conn, world["ref"][who], "devices.list", world["dev_a"])[0] != "allowed"
        assert outcome(conn, world["ref"][who], "devices.list")[0] != "allowed"
        assert outcome(conn, world["ref"][who], "events.read")[0] != "allowed"


def test_an_unserved_row_is_unavailable_even_to_its_principal(conn, world, monkeypatch):
    served(monkeypatch, devices__list=dataclasses.replace(access.CAPABILITIES["devices.list"], served=False))
    assert outcome(conn, world["ref"]["alice"], "devices.list", world["dev_a"]) == ("unavailable", None)
    assert outcome(conn, world["ref"]["alice"], "events.read")[0] == "allowed"


def test_a_read_error_is_core_unavailable_never_an_allow(tmp_path, world, conn, monkeypatch):
    served(monkeypatch)
    conn.execute("DROP VIEW devices_v_principals")
    with pytest.raises(CoreUnavailable):
        authorize(conn, world["ref"]["alice"], "devices.list", world["dev_a"], now=NOW)
    conn.execute("DROP VIEW devices_v_fleet_principals")
    with pytest.raises(CoreUnavailable):
        authorize(conn, world["ref"]["nora"], "fleet.inventory", world["north"], now=NOW)
    with pytest.raises(CoreUnavailable):
        access.areas(conn, world["nora"])


# -- the session, on every call -------------------------------------------------------------------------------------

def test_the_session_is_checked_before_anything_else(conn, world, monkeypatch):
    served(monkeypatch)
    ref = world["ref"]["alice"]
    for bad in (CallerRef(world["alice"], "sref_" + "0" * 32),          # no such session
                CallerRef(world["dora"], ref.session_ref),              # another account's id
                CallerRef("", ref.session_ref)):
        for name in ("devices.list", "no.such.capability"):
            assert outcome(conn, bad, name, world["dev_a"]) == ("session_ended", None)
    # an expired session, though not swept yet
    with pytest.raises(Refused) as e:
        authorize(conn, ref, "devices.list", world["dev_a"], now=T0 + istore.SESSION_LIFETIME_S)
    assert e.value.reason == "session_ended"
    assert authorize(conn, ref, "devices.list", world["dev_a"], now=T0 + istore.SESSION_LIFETIME_S - 1)


def test_a_session_that_ends_between_two_calls_is_refused_on_the_next(conn, world, monkeypatch):
    served(monkeypatch)
    ref = world["ref"]["alice"]
    assert authorize(conn, ref, "devices.list", world["dev_a"], now=NOW).principals == {"assigned_user"}
    assert tx(conn, istore.logout, ref.user_id, ref.session_ref, NOW)
    assert outcome(conn, ref, "devices.list", world["dev_a"]) == ("session_ended", None)
    assert outcome(conn, ref, "events.read") == ("session_ended", None)


def test_an_admin_flag_change_ends_the_session_and_the_next_reads_the_flag_from_the_table(conn, world, monkeypatch):
    served(monkeypatch)
    ref = world["ref"]["root"]
    assert outcome(conn, ref, "device.read", world["dev_a"]) == ("forbidden", None)  # instance_admin: a relation
    with transaction(conn):
        conn.execute("UPDATE identity_accounts SET instance_admin = 0, updated_at = ? WHERE account_id = ?",
                     (NOW, world["root"]))
    assert outcome(conn, ref, "device.read", world["dev_a"]) == ("session_ended", None)
    new = session(conn, world["root"], NOW)
    assert outcome(conn, new, "device.read", world["dev_a"]) == ("not_found", None)  # no relation any more
    allowed = authorize(conn, new, "events.read", now=NOW)
    assert allowed.instance_admin is False
    # and the other way: a user made an Instance Admin holds the flag from their next session on
    old = world["ref"]["sten"]
    with transaction(conn):
        conn.execute("UPDATE identity_accounts SET instance_admin = 1, updated_at = ? WHERE account_id = ?",
                     (NOW, world["sten"]))
    assert outcome(conn, old, "events.read") == ("session_ended", None)
    assert authorize(conn, session(conn, world["sten"], NOW), "events.read", now=NOW).instance_admin is True


@pytest.mark.parametrize("cap", sorted(SETTINGS_ROWS))
def test_an_instance_capability_is_the_instance_admins_alone_whatever_resource_is_named(conn, world, cap):
    for rid in (None, "src_0123456789abcdef", world["dev_a"]):
        assert outcome(conn, world["ref"]["root"], cap, rid) == ("allowed", {"instance_admin"}), rid
        for who in ("nora", "olga", "alice", "dora", "bram", "sam", "carol", "sten"):  # owners and members included
            assert outcome(conn, world["ref"][who], cap, rid) == ("forbidden", None), (who, rid)


def test_the_instance_admin_flag_is_read_on_the_call_for_an_instance_capability(conn, world):
    with transaction(conn):
        conn.execute("UPDATE identity_accounts SET instance_admin = 0, updated_at = ? WHERE account_id = ?",
                     (NOW, world["root"]))
    assert outcome(conn, world["ref"]["root"], "sources.write") == ("session_ended", None)
    assert outcome(conn, session(conn, world["root"], NOW), "sources.write") == ("forbidden", None)
    with transaction(conn):
        conn.execute("UPDATE identity_accounts SET instance_admin = 1, updated_at = ? WHERE account_id = ?",
                     (NOW, world["sten"]))
    assert outcome(conn, session(conn, world["sten"], NOW), "sources.write") == ("allowed", {"instance_admin"})


def test_no_agent_token_area_reaches_an_instance_capability():
    for cap in SETTINGS_ROWS:
        row = access.CAPABILITIES[cap]
        assert (row.resource, row.allow, row.area) == ("instance", frozenset({"instance_admin"}), None), cap
    for name in ("sources", "retention"):
        assert access.CAPABILITIES[f"{name}.write"].write and not access.CAPABILITIES[f"{name}.read"].write


def test_an_owner_demoted_between_two_calls_with_the_same_session(conn, world, monkeypatch):
    served(monkeypatch)
    ref = world["ref"]["nora"]
    assert outcome(conn, ref, "device.read", world["dev_a"]) == ("allowed", {"fleet_owner"})
    assert outcome(conn, ref, "fleet.inventory", world["north"]) == ("allowed", {"fleet_owner"})
    tx(conn, dstore.grant_role, world["north"], world["nora"], "member", NOW)
    assert outcome(conn, ref, "device.read", world["dev_a"]) == ("forbidden", None)
    assert outcome(conn, ref, "fleet.inventory", world["north"]) == ("forbidden", None)
    tx(conn, dstore.remove_role, world["north"], world["nora"], NOW)
    assert outcome(conn, ref, "device.read", world["dev_a"]) == ("not_found", None)
    assert outcome(conn, ref, "fleet.inventory", world["north"]) == ("not_found", None)


def test_a_reassignment_moves_the_permission_at_once(conn, world, monkeypatch):
    served(monkeypatch)
    ref = world["ref"]
    unassign(conn, world["dev_a"])
    assign(conn, world["dev_a"], world["dora"])
    assert outcome(conn, ref["alice"], "devices.list", world["dev_a"]) == ("forbidden", None)
    assert outcome(conn, ref["dora"], "devices.list", world["dev_a"]) == ("allowed", {"assigned_user"})


# -- the list scope ---------------------------------------------------------------------------------------------------

def scoped(conn, allowed, ids):
    """Which of ``ids`` the list scope keeps, read through the subquery in SQL."""
    s = access.scope(conn, allowed)
    rows = " UNION ALL ".join("SELECT ? AS x" for _ in ids)
    return {r[0] for r in conn.execute(f"SELECT x FROM ({rows}) WHERE x IN ({s.sql})", (*ids, *s.params))}


def devices_of(world):
    return [world[k] for k in ("dev_a", "dev_o", "dev_n", "dev_c")]


def test_the_list_scope_is_the_callers_assigned_devices_only(conn, world, monkeypatch):
    served(monkeypatch)
    seen = {}
    for who in HELD_DEV_A:
        allowed = authorize(conn, world["ref"][who], "devices.list", now=NOW)
        assert allowed.resource_id is None
        seen[who] = scoped(conn, allowed, devices_of(world))
    assert seen == {"alice": {world["dev_a"]}, "olga": {world["dev_o"]}, "carol": {world["dev_c"]},
                    "nora": set(), "dora": set(), "bram": set(), "root": set(), "sam": set(), "sten": set()}
    s = access.scope(conn, authorize(conn, world["ref"]["alice"], "devices.list", now=NOW))
    assert "devices_v_principals" in s.sql and world["alice"] in s.params  # in SQL, with the caller bound


def test_the_list_scope_follows_the_tables_at_each_call(conn, world, monkeypatch):
    served(monkeypatch)
    alice = authorize(conn, world["ref"]["alice"], "devices.list", now=NOW)
    unassign(conn, world["dev_a"])
    assign(conn, world["dev_a"], world["dora"])
    assert scoped(conn, alice, devices_of(world)) == set()  # the scope is a subquery, read with the query that uses it
    assert scoped(conn, authorize(conn, world["ref"]["dora"], "devices.list", now=NOW),
                  devices_of(world)) == {world["dev_a"]}


def test_the_fleet_and_account_scopes(conn, world, monkeypatch):
    served(monkeypatch)
    nora = authorize(conn, world["ref"]["nora"], "fleet.inventory", now=NOW)
    s = access.scope(conn, nora)
    assert {r[0] for r in conn.execute(f"SELECT fleet_id FROM devices_v_fleet_principals WHERE fleet_id IN ({s.sql})",
                                       s.params)} == {world["north"]}
    root = authorize(conn, world["ref"]["root"], "fleet.inventory", now=NOW)
    s = access.scope(conn, root)
    assert not conn.execute(f"SELECT 1 FROM devices_v_fleet_principals WHERE fleet_id IN ({s.sql})",
                            s.params).fetchall()
    ev = authorize(conn, world["ref"]["carol"], "events.read", now=NOW)
    s = access.scope(conn, ev)
    assert [r[0] for r in conn.execute(f"SELECT x FROM (SELECT ? AS x UNION SELECT ?) WHERE x IN ({s.sql})",
                                       (world["carol"], world["alice"], *s.params))] == [world["carol"]]


# -- cursors ----------------------------------------------------------------------------------------------------------

@pytest.fixture
def cursors():
    return Cursors(access.cursor_key(secrets.token_bytes(32)))


def allowed_for(conn, world, who, cap="events.read"):
    return authorize(conn, world["ref"][who], cap, now=NOW)


def test_a_cursor_round_trips_and_holds_only_the_key_shown(conn, world, monkeypatch, cursors):
    served(monkeypatch)
    a = allowed_for(conn, world, "alice")
    c = cursors.encode(a, "listDevices", world["dev_a"])
    assert len(c) <= access.CURSOR_MAX and world["alice"] not in c
    assert cursors.decode(a, "listDevices", c) == world["dev_a"]
    payload = json.loads(base64.urlsafe_b64decode(c.split(".")[0] + "=="))
    assert payload == {"list": "listDevices", "last_key": world["dev_a"]}


def test_a_changed_cursor_is_invalid(conn, world, monkeypatch, cursors):
    served(monkeypatch)
    a = allowed_for(conn, world, "alice")
    c = cursors.encode(a, "listDevices", world["dev_a"])
    payload, mac = c.split(".")
    forged = base64.urlsafe_b64encode(json.dumps({"list": "listDevices", "last_key": ""}).encode()).rstrip(b"=")
    for bad in (payload + "." + mac[:-2] + ("AA" if mac[-2:] != "AA" else "BB"),   # a changed MAC
                forged.decode() + "." + mac,                                     # a changed payload
                payload + "." + payload, payload, c + ".x", "", "x" * 600, c + "=", "%%." + mac,
                Cursors(access.cursor_key(secrets.token_bytes(32))).encode(a, "listDevices", world["dev_a"])):
        with pytest.raises(InvalidCursor):
            cursors.decode(a, "listDevices", bad)


def test_an_over_long_cursor_is_invalid_even_with_a_good_mac(conn, world, monkeypatch, cursors):
    served(monkeypatch)
    a = allowed_for(conn, world, "alice")
    with pytest.raises(ValueError):
        cursors.encode(a, "listDevices", "k" * 600)
    payload = access._b64(json.dumps({"list": "listDevices", "last_key": "k" * 600}).encode())
    long = f"{payload}.{access._b64(cursors._mac('listDevices', a.account_id, payload))}"
    assert len(long) > access.CURSOR_MAX
    with pytest.raises(InvalidCursor):
        cursors.decode(a, "listDevices", long)


def test_another_lists_cursor_is_invalid(conn, world, monkeypatch, cursors):
    served(monkeypatch)
    a = allowed_for(conn, world, "alice")
    c = cursors.encode(a, "listContacts", world["dev_a"])
    with pytest.raises(InvalidCursor):
        cursors.decode(a, "listDevices", c)
    assert cursors.decode(a, "listContacts", c) == world["dev_a"]


def test_another_accounts_cursor_is_invalid(conn, world, monkeypatch, cursors):
    served(monkeypatch)
    alice, dora = allowed_for(conn, world, "alice"), allowed_for(conn, world, "dora")
    c = cursors.encode(alice, "listDevices", world["dev_a"])
    with pytest.raises(InvalidCursor):
        cursors.decode(dora, "listDevices", c)
    # a new session of the same account keeps its cursors: the cursor is bound to the account, not the session
    again = authorize(conn, session(conn, world["alice"], NOW), "events.read", now=NOW)
    assert cursors.decode(again, "listDevices", c) == world["dev_a"]


def test_the_cursor_key_is_derived_from_the_identity_key_file(tmp_path):
    from identity_helpers import key_file
    path = key_file(tmp_path)
    master = open(path, "rb").read()
    c = Cursors.from_file(path)
    assert c._key == access.cursor_key(master) and c._key != master
    from mecon_core.identity import tokens
    assert c._key not in tokens.derive_keys(master)


# -- /lookup ----------------------------------------------------------------------------------------------------------

AREAS = {"devices", "messaging", "send", "events", "observations", "fleet", "admin"}


ROLE_FACTS = {"nora": ("available", "unavailable"), "olga": ("available", "unavailable"),
              "sam": ("available", "unavailable"), "alice": ("unavailable", "unavailable"),
              "dora": ("unavailable", "unavailable"), "bram": ("unavailable", "unavailable"),
              "carol": ("unavailable", "unavailable"), "root": ("unavailable", "available"),
              "sten": ("unavailable", "unavailable")}  # who -> (fleet, admin)


def test_areas_follow_the_table_and_the_account(conn, world, monkeypatch):
    for state in ("as built", "served"):
        if state == "served":
            served(monkeypatch)
        for who in HELD_DEV_A:
            out = access.areas(conn, world[who])
            assert set(out) == AREAS
            assert out["devices"] == out["events"] == "available"  # a caller with no device gets an empty list
            assert (out["fleet"], out["admin"]) == ROLE_FACTS[who], (state, who)
            assert out["messaging"] == out["send"] == out["observations"] == "unavailable"
    tx(conn, istore.disable, world["carol"], NOW)
    assert access.areas(conn, world["carol"]) == {a: "unavailable" for a in AREAS}
    assert access.areas(conn, "acc_" + "0" * 32) == {a: "unavailable" for a in AREAS}


def test_a_capability_area_the_core_does_not_serve_is_unavailable(conn, world, monkeypatch):
    table = dict(access.CAPABILITIES)
    table["events.read"] = dataclasses.replace(table["events.read"], served=False)
    monkeypatch.setattr(access, "CAPABILITIES", table)
    out = access.areas(conn, world["alice"])
    assert (out["devices"], out["events"]) == ("available", "unavailable")


def test_fleet_and_admin_are_role_facts_whatever_the_table_serves(conn, world, monkeypatch):
    """Issue #217: ``fleet`` and ``admin`` do not wait for a served capability, and do not depend on each other."""
    table = {k: dataclasses.replace(v, served=False) for k, v in access.CAPABILITIES.items()}
    monkeypatch.setattr(access, "CAPABILITIES", table)
    assert (access.areas(conn, world["nora"])["fleet"], access.areas(conn, world["nora"])["admin"]) == (
        "available", "unavailable")
    assert (access.areas(conn, world["root"])["fleet"], access.areas(conn, world["root"])["admin"]) == (
        "unavailable", "available")


def test_a_fleet_owner_of_an_empty_fleet_has_fleet(conn, world):
    erin = account(conn, "erin")
    assert access.areas(conn, erin)["fleet"] == "unavailable"
    empty = fleet(conn, erin, "empty")
    assert not conn.execute("SELECT 1 FROM devices_devices WHERE fleet_id = ?", (empty,)).fetchone()
    out = access.areas(conn, erin)
    assert (out["fleet"], out["admin"]) == ("available", "unavailable")


def test_an_instance_admin_who_also_owns_a_fleet_has_both(conn, world):
    both = account(conn, "both", admin=True)
    fleet(conn, both, "mine")
    out = access.areas(conn, both)
    assert (out["fleet"], out["admin"]) == ("available", "available")


def test_fleet_means_owner_not_member_and_admin_means_the_flag_now(conn, world):
    member(conn, world["south"], world["sten"], "member")           # a member of a fleet is not an owner
    assert access.areas(conn, world["sten"])["fleet"] == "unavailable"
    member(conn, world["south"], world["sten"], "owner")             # promoted: the next call shows it
    assert access.areas(conn, world["sten"])["fleet"] == "available"
    tx(conn, dstore.remove_role, world["south"], world["sten"], NOW)  # another owner (sam) remains
    assert access.areas(conn, world["sten"])["fleet"] == "unavailable"
    conn.execute("UPDATE identity_accounts SET instance_admin = 1 WHERE account_id = ?", (world["sten"],))
    assert access.areas(conn, world["sten"])["admin"] == "available"
    conn.execute("UPDATE identity_accounts SET instance_admin = 0 WHERE account_id = ?", (world["sten"],))
    assert access.areas(conn, world["sten"])["admin"] == "unavailable"  # read on every call, no cache


def test_a_disabled_instance_admin_and_a_disabled_owner_have_neither(conn, world):
    account(conn, "second", admin=True)  # the last active Instance Admin cannot be disabled
    tx(conn, istore.disable, world["root"], NOW)
    tx(conn, istore.disable, world["sam"], NOW)
    for who in ("root", "sam"):
        assert access.areas(conn, world[who]) == {a: "unavailable" for a in AREAS}


def test_lookup_reports_the_areas_and_never_break_glass(rig, monkeypatch):  # noqa: F811
    users = {"user": active_account(rig, "alice@example.org"),
             "admin": active_account(rig, "root@example.org", admin=True),
             "owner": active_account(rig, "nora@example.org")}
    c = connect(rig.core.path("core"))
    try:
        fleet(c, users["owner"], "north", int(rig.clock()))
    finally:
        c.close()
    for state in ("as built", "served"):
        if state == "served":
            served(monkeypatch)
        for role, acc in users.items():
            cred = rig.sign_in(f"{ {'user': 'alice', 'admin': 'root', 'owner': 'nora'}[role]}@example.org")[
                "credential"]
            for purpose in ("read", "stream", "session"):
                body = rig.lookup(cred, purpose).json()
                assert body["break_glass"] is False, (role, purpose)
                with rig.core.read() as conn:
                    assert body["capabilities"] == {**access.areas(conn, acc), "push_native": "available"}
            caps = rig.lookup(cred).json()["capabilities"]
            assert caps["fleet"] == ("available" if role == "owner" else "unavailable"), (state, role)
            assert caps["admin"] == ("available" if role == "admin" else "unavailable"), (state, role)
            if state == "as built":
                assert caps["push_native"] == "available"  # the native push token capability, not an area
                assert {a: v for a, v in caps.items() if a not in ("fleet", "admin", "push_native")} == {
                    **{a: "unavailable" for a in AREAS - {"fleet", "admin"}}, "devices": "available",
                    "events": "available"}
            else:
                assert caps["devices"] == caps["events"] == "available"
                assert caps["fleet"] == ("available" if role == "owner" else "unavailable")
                assert caps["admin"] == ("available" if role == "admin" else "unavailable")


# -- the route wrapper ------------------------------------------------------------------------------------------------

def probe_route(rig, capability="devices.list", resource=lambda b: b.get("device_id")):  # noqa: F811
    calls = []

    def request(b):
        if not isinstance(b, dict) or not set(b) <= {"caller", "device_id"}:
            raise access.Malformed()
        return b

    async def answer(allowed, body):
        calls.append(allowed)
        return 200, {"account": allowed.account_id, "principals": sorted(allowed.principals)}

    route = access.core_operation(rig.identity, "/reader/test-probe", "testProbe", capability=capability,
                                  request=request, answer=answer, resource=resource)
    rig.client.app.router.routes.append(route)
    return calls


def caller_of(rig, email):  # noqa: F811
    active_account(rig, email)
    cred = rig.sign_in(email)["credential"]
    c = rig.lookup(cred).json()
    return {"user_id": c["user_id"], "session_ref": c["session_ref"]}, cred


def test_the_wrapper_checks_token_body_session_and_scope_before_the_operation(rig, monkeypatch):  # noqa: F811
    served(monkeypatch)
    calls = probe_route(rig)
    alice, _ = caller_of(rig, "alice@example.org")
    carol, _ = caller_of(rig, "carol@example.org")
    c = connect(rig.core.path("core"))
    try:
        now = int(rig.clock())
        north = fleet(c, alice["user_id"], "north", now)
        dev = device(c, north, now=now)
        assign(c, dev, alice["user_id"], now)
    finally:
        c.close()
    url = "/reader/test-probe"
    r = rig.client.post(url, json={"caller": alice, "device_id": dev})
    assert r.status_code == 401 and r.json() == {"code": "service_unauthorized"}
    for bad in ({"device_id": dev}, {"caller": {"user_id": alice["user_id"]}}, {"caller": alice, "extra": 1},
                {"caller": {**alice, "x": "y"}}, [], {"caller": {"user_id": 1, "session_ref": "s"}}):
        r = rig.post(url, bad)
        assert r.status_code == 422 and r.json() == {"code": "malformed_request", "retryable": False}, bad
    r = rig.post(url, {"caller": alice, "device_id": dev})
    assert r.status_code == 200 and r.json() == {"account": alice["user_id"], "principals": ["assigned_user"]}
    r = rig.post(url, {"caller": carol, "device_id": dev})  # no relation
    assert r.status_code == 404 and r.json() == {"code": "not_found", "retryable": False}
    c = connect(rig.core.path("core"))
    try:
        tx(c, dstore.grant_role, north, carol["user_id"], "member", int(rig.clock()))
    finally:
        c.close()
    r = rig.post(url, {"caller": carol, "device_id": dev})  # now a member: forbidden, answered as not_found
    assert r.status_code == 404 and r.json() == {"code": "not_found", "retryable": False}
    r = rig.post(url, {"caller": alice, "device_id": "dev_" + "0" * 32})
    assert r.status_code == 404 and r.json() == {"code": "not_found", "retryable": False}
    assert len(calls) == 1  # only the allowed call reached the operation


def test_the_wrapper_refuses_a_session_that_ended_after_its_lookup(rig, monkeypatch):  # noqa: F811
    served(monkeypatch)
    calls = probe_route(rig, capability="events.read", resource=None)
    alice, cred = caller_of(rig, "alice@example.org")
    assert rig.post("/reader/test-probe", {"caller": alice}).status_code == 200
    assert rig.lookup(cred).status_code == 200  # the facade resolved it; then the session ends
    assert rig.logout(alice["user_id"], alice["session_ref"]).status_code == 204
    r = rig.post("/reader/test-probe", {"caller": alice})
    assert r.status_code == 403 and r.json() == {"code": "session_ended", "retryable": False}
    forged = {"user_id": alice["user_id"], "session_ref": "sref_" + "0" * 32}
    assert rig.post("/reader/test-probe", {"caller": forged}).status_code == 403
    assert len(calls) == 1


def test_the_wrapper_answers_an_unserved_capability_404_after_the_session(rig):  # noqa: F811
    calls = probe_route(rig, capability="releases.list")  # a device-management row: not served yet
    alice, _ = caller_of(rig, "alice@example.org")
    r = rig.post("/reader/test-probe", {"caller": alice})
    assert r.status_code == 404 and r.json() == {"code": "not_found", "retryable": False}
    gone = {"user_id": alice["user_id"], "session_ref": "sref_" + "0" * 32}
    assert rig.post("/reader/test-probe", {"caller": gone}).json() == {"code": "session_ended", "retryable": False}
    assert calls == []


def test_the_wrapper_answers_503_when_the_tables_cannot_be_read(rig, monkeypatch):  # noqa: F811
    served(monkeypatch)
    calls = probe_route(rig, capability="events.read", resource=None)
    alice, _ = caller_of(rig, "alice@example.org")

    def broken(*a, **k):
        raise sqlite3.OperationalError("disk I/O error")
    monkeypatch.setattr(access.identity_api, "live_caller", broken)
    r = rig.post("/reader/test-probe", {"caller": alice})
    assert r.status_code == 503 and r.json() == {"code": "core_unavailable", "retryable": True}
    assert r.headers["retry-after"] == "1" and calls == []
