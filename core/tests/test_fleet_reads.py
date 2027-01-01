"""The fleet reads (mecon_core.fleets.reads): ``listFleets``, ``listFleetAccounts`` and ``getCapabilities`` in a world
of accounts and devices made up here, each caller against each fleet: an outsider sees no fleet, a member and a Device
User own none, an Instance Admin who owns nothing sees none and the members of none, the capabilities of a device are
what the caller may do of it and what the device advertised, a fleet with no owner is anyone's to list never, and the
agent token's area and fleet narrow each answer. The contract's own cases are replayed in test_fleet_reads_cases.py."""
import dataclasses
import hashlib
import json
import logging

import pytest

from devices_helpers import fleet, member
from identity_helpers import rig  # noqa: F401
from mecon_core import access
from mecon_core.devices import api as devices_api
from test_devices_enrolment_cases import rig as enrol_rig  # noqa: F401
from tokens_world import TokenWorld

# The account's display names in this world are ``n.title()``; ``olga`` owns north with ``nora``.
LIST, ACCOUNTS, CAPS = "/device-management/fleets/list", "/device-management/fleets/accounts", \
    "/device-management/capabilities"


@pytest.fixture
def w(rig):  # noqa: F811
    world = TokenWorld(rig)
    yield world
    world.close()


@pytest.fixture
def all_served(w, monkeypatch):
    """Every device-management operation served, as the core will once it does: what the device's role, lifecycle and
    advertised capabilities decide of each is then the answer (while it does not, it is ``unsupported`` for all)."""
    for name, row in access.CAPABILITIES.items():
        monkeypatch.setitem(access.CAPABILITIES, name, dataclasses.replace(row, served=True))


@pytest.fixture
def we(enrol_rig):
    """The same world over an app that mounts the enrolment routes."""
    world = TokenWorld(enrol_rig)
    yield world
    world.close()


def ask(w, who, path, **body):
    r = w.rig.post(path, {"caller": w.ref(who), **body})
    return r.status_code, r.json()


def fleets(w, who):
    status, out = ask(w, who, LIST)
    assert status == 200, out
    return out["items"]


def advertise(w, device_id, capabilities, version="1.2.3"):
    """The device as enrolled: what it said in its hello (a version of None: it reported none)."""
    h = hashlib.sha256(device_id.encode()).hexdigest()
    hello = {"hardware": "hw", "capabilities": capabilities, **({} if version is None else {"firmware_version": version})}
    w.c.execute("INSERT INTO devices_enrolments (enrolment_id, job_id, fleet_id, role, enrolee_id, created_by, idem_key, "
                "request, nonce, state, job_state, created_audit, created_at, updated_at, expires_at, device_id, "
                "device_uid, node_key, binding_sig, hello) SELECT ?, ?, d.fleet_id, d.role, ?, ?, ?, '{}', ?, "
                "'completed', 'succeeded', 0, 1, 1, 1, d.device_id, ?, ?, ?, ? FROM devices_devices d "
                "WHERE d.device_id = ?",
                (f"e-{device_id}", f"j-{device_id}", w.id["nora"], w.id["nora"], f"k-{device_id}", h[:32], h[:32], h,
                 "A" * 86 + "==", json.dumps(hello), device_id))
    w.c.execute("INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, "
                "enrolment_id, usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1)",
                (device_id, h[:32], h, h[:32], "A" * 86 + "==", f"e-{device_id}"))


def ops(entry):
    return {o["operation"]: o for o in entry["operations"]}


ALL_CAPS = ["health.read", "diagnostics.read", "logs.read", "update.ota", "config.apply", "reboot", "cli.run",
            "stream.logs"]


# -- listFleets -------------------------------------------------------------------------------------------------------

def test_a_fleet_owner_lists_the_fleets_they_own_with_their_counts(w):
    assert fleets(w, "nora") == [{"fleet_id": w.north, "name": "north", "device_count": 2, "owner_count": 2,
                                  "health_policy": {"every_s": 86400}}]
    assert fleets(w, "olga") == fleets(w, "nora")
    assert fleets(w, "sam") == [{"fleet_id": w.south, "name": "south", "device_count": 1, "owner_count": 1,
                                 "health_policy": {"every_s": 86400}}]


def test_an_account_that_owns_no_fleet_is_told_so_with_an_empty_list(w):
    for who in ("alice", "dora", "carol", "stella", "root"):  # a Device User, a member, a stranger, an Instance Admin
        assert ask(w, who, LIST) == (200, {"items": []}), who


def test_an_instance_admin_lists_the_fleets_they_own_and_no_other(w):
    member(w.c, w.south, w.id["root"], "owner", now=w.now)
    assert [f["fleet_id"] for f in fleets(w, "root")] == [w.south]
    assert ask(w, "root", ACCOUNTS, fleet_id=w.north)[0] == 403


def test_being_a_member_of_another_fleet_adds_no_fleet_to_an_owners_list(w):
    member(w.c, w.south, w.id["nora"], "member", now=w.now)
    assert [f["fleet_id"] for f in fleets(w, "nora")] == [w.north]


def test_the_fleets_are_ordered_by_name_then_id(w):
    made, inverted = [], None  # created in this order, with ids in no order, until one made first has the larger id
    while inverted is None:
        made.append(fleet(w.c, w.id["sam"], "x", w.now))
        inverted = next(((p, q) for k, p in enumerate(made) for q in made[k + 1:] if p > q), None)
    assert len(made) <= 40
    named = {inverted[0]: "Same", inverted[1]: "Same"}
    others = [f for f in made if f not in inverted]
    for k, f in enumerate(sorted(others)):  # names in the opposite order of the ids
        named[f] = f"Name {len(others) - k:03d}"
    for f, name in named.items():
        w.c.execute("UPDATE devices_fleets SET name = ? WHERE fleet_id = ?", (name, f))
    got = [(f["name"], f["fleet_id"]) for f in fleets(w, "sam")]
    assert got == sorted(got) and len(got) == len(made) + 1
    assert [g[1] for g in got if g[0] == "Same"] == sorted(inverted)  # the same name: by id


def test_the_counts_are_of_the_devices_of_the_fleet_and_of_its_enabled_owners(w):
    w.c.execute("UPDATE identity_accounts SET state = 'disabled' WHERE account_id = ?", (w.id["olga"],))
    assert fleets(w, "nora")[0]["owner_count"] == 1
    assert fleets(w, "nora")[0]["device_count"] == 2


def test_a_fleet_with_no_owner_is_listed_to_no_one_and_is_reported(w, caplog):
    w.c.execute("INSERT INTO devices_fleets (fleet_id, name, created_at, updated_at) VALUES ('flt_orphan', 'orphan', 1, 1)")
    with caplog.at_level(logging.WARNING, logger="mecon_core.fleets.reads"):
        for who in ("nora", "root", "stella"):
            assert all(f["fleet_id"] != "flt_orphan" for f in fleets(w, who)), who
    assert "have no owner: flt_orphan" in caplog.text
    assert devices_api.check(w.c) == ["fleet flt_orphan has no owner"]  # mecon-core check reports it too
    assert ask(w, "nora", ACCOUNTS, fleet_id="flt_orphan") == (404, {"code": "not_found", "retryable": False})
    assert ask(w, "root", ACCOUNTS, fleet_id="flt_orphan")[0] == 404  # with no owner and no member it is no one's


def test_no_report_when_every_fleet_has_an_owner(w, caplog):
    with caplog.at_level(logging.WARNING, logger="mecon_core.fleets.reads"):
        fleets(w, "nora")
    assert caplog.text == ""


# -- listFleetAccounts ------------------------------------------------------------------------------------------------

def test_a_fleet_owner_lists_the_enabled_owners_and_members_as_an_id_and_a_name(w):
    status, out = ask(w, "nora", ACCOUNTS, fleet_id=w.north)
    assert status == 200
    assert out == {"items": [{"user_id": w.id[n], "display_name": n.title()} for n in ("alice", "dora", "nora", "olga")]}
    assert ask(w, "olga", ACCOUNTS, fleet_id=w.north) == (200, out)
    assert "@example.org" not in json.dumps(out)  # no address, and no role: an id and a name each


def test_a_disabled_account_is_not_listed_and_an_account_with_no_name_is_shown_by_its_id(w):
    w.c.execute("UPDATE identity_accounts SET state = 'disabled' WHERE account_id = ?", (w.id["dora"],))
    w.c.execute("UPDATE identity_accounts SET display_name = '  ' WHERE account_id = ?", (w.id["alice"],))
    items = ask(w, "nora", ACCOUNTS, fleet_id=w.north)[1]["items"]
    assert w.id["dora"] not in [i["user_id"] for i in items]
    assert {"user_id": w.id["alice"], "display_name": w.id["alice"]} in items
    assert len(items) == 3


def test_the_accounts_are_ordered_by_name_then_id(w):
    ids = sorted(w.id[n] for n in ("alice", "dora", "nora", "olga"))
    for account, name in zip(ids, ("D", "C", "B", "B")):  # names in the opposite order of the ids; two of the same name
        w.c.execute("UPDATE identity_accounts SET display_name = ? WHERE account_id = ?", (name, account))
    items = ask(w, "nora", ACCOUNTS, fleet_id=w.north)[1]["items"]
    assert [(i["display_name"], i["user_id"]) for i in items] == [("B", ids[2]), ("B", ids[3]), ("C", ids[1]),
                                                                  ("D", ids[0])]


def test_each_refusal_of_a_fleets_accounts(w):
    refused = {"code": "forbidden", "retryable": False}, {"code": "not_found", "retryable": False}
    for who in ("alice", "dora"):  # a member, a Device User: forbidden
        assert ask(w, who, ACCOUNTS, fleet_id=w.north) == (403, refused[0]), who
    assert ask(w, "root", ACCOUNTS, fleet_id=w.north) == (403, refused[0])  # an Instance Admin who does not own it
    for who in ("sam", "stella", "carol"):  # another fleet's owner, a stranger, a member elsewhere: not found
        assert ask(w, who, ACCOUNTS, fleet_id=w.north) == (404, refused[1]), who
    assert ask(w, "nora", ACCOUNTS, fleet_id="flt_nobody") == (404, refused[1])
    assert ask(w, "root", ACCOUNTS, fleet_id="flt_nobody") == (404, refused[1])


def test_an_owner_demoted_between_two_asks_is_refused_from_the_second(w):
    assert ask(w, "olga", ACCOUNTS, fleet_id=w.north)[0] == 200
    w.c.execute("UPDATE devices_fleet_roles SET role = 'member' WHERE account_id = ?", (w.id["olga"],))
    assert ask(w, "olga", ACCOUNTS, fleet_id=w.north)[0] == 403
    assert fleets(w, "olga") == []


def test_no_read_without_a_live_session_is_answered(w):
    gone = {"user_id": w.id["nora"], "session_ref": "sref_" + "0" * 32}
    for path, extra in ((LIST, {}), (ACCOUNTS, {"fleet_id": w.north}), (CAPS, {})):
        r = w.rig.post(path, {"caller": gone, **extra})
        assert (r.status_code, r.json()) == (401, {"code": "unauthenticated", "retryable": False}), path
    w.c.execute("UPDATE identity_accounts SET state = 'disabled' WHERE account_id = ?", (w.id["nora"],))
    assert ask(w, "nora", LIST)[0] == 401  # a disabled account's session is no session, and no empty list


# -- getCapabilities --------------------------------------------------------------------------------------------------

def entry(w, who, device_key):
    status, out = ask(w, who, CAPS, device_id=w.dev[device_key])
    assert status == 200, out
    (e,) = out["devices"]
    return e


@pytest.mark.usefixtures("all_served")
def test_the_owner_is_told_every_operation_of_the_allowlist_with_what_the_device_supports(w):
    advertise(w, w.dev["a"], ["health.read", "update.ota", "reboot"])
    e = entry(w, "nora", "a")
    got = ops(e)
    assert e["principals"] == ["fleet_owner"] and e["fleet_id"] == w.north and e["role"] == "companion"
    assert e["needs_recovery"] is False
    assert [o for o in got][:3] == ["device.read", "releases.list", "audit.read"]
    assert not {"enrolment.create", "enrolment.complete", "enrolment.read", "fleets.list", "fleet.inventory",
                "fleet.accounts", "fleet.health_policy"} & set(got)
    assert all(o["allowed"] is True for o in got.values())
    ok = {n for n, o in got.items() if o["availability"] == "available"}
    assert ok == {"device.read", "releases.list", "audit.read", "health.read", "firmware.update", "device.assign",
                  "device.unassign", "config.read", "device.reboot", "device.move", "device.remove", "device.revoke",
                  "device.report_lost", "device.offer", "device.offer_withdraw", "offers.list"}
    assert got["diagnostics.read"] == {"operation": "diagnostics.read", "allowed": True, "availability": "unsupported",
                                       "reason": "The device does not advertise that it can do this."}
    assert got["region.set"]["reason"] == "This operation does not apply to a device of this role."
    assert got["console.run"]["reason"].startswith("The device does not list cli.run")
    assert got["logtail.subscribe"]["reason"].startswith("The device does not list stream.logs")


@pytest.mark.usefixtures("all_served")
def test_a_device_that_advertises_everything_is_unsupported_for_nothing_of_a_companion_but_the_repeater_keys(w):
    advertise(w, w.dev["a"], [*ALL_CAPS, "region.set", "power.saving"])
    got = ops(entry(w, "nora", "a"))
    assert {n for n, o in got.items() if o["availability"] == "unsupported"} == {"region.set", "power.saving"}
    assert got["region.set"]["reason"] == "This operation does not apply to a device of this role."
    assert got["power.saving"]["reason"] == "This operation does not apply to a device of this role."


@pytest.mark.usefixtures("all_served")
def test_a_repeater_cannot_be_assigned_or_offered_and_takes_the_repeater_keys(w):
    rep = w.c.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, created_at, updated_at) "
                      "VALUES ('dev_rep', ?, 'repeater', 'rep', 1, 1)", (w.north,))
    assert rep.rowcount == 1
    w.dev["rep"] = "dev_rep"
    advertise(w, "dev_rep", ["region.set", "power.saving", "config.apply"])
    got = ops(entry(w, "nora", "rep"))
    for name in ("device.assign", "device.unassign", "device.offer", "device.offer_withdraw"):
        assert got[name]["availability"] == "unsupported" and "role" in got[name]["reason"], name
    for name in ("region.set", "power.saving", "config.apply"):
        assert got[name]["availability"] == "available", name


@pytest.mark.usefixtures("all_served")
def test_each_advertised_capability_opens_only_its_own_operations(w):
    for cap, opened in (("health.read", {"health.read"}), ("diagnostics.read", {"diagnostics.read"}),
                        ("logs.read", {"logs.read"}), ("update.ota", {"firmware.update"}),
                        ("update.serial_dfu", {"firmware.update"}), ("config.apply", {"config.apply"}),
                        ("reboot", {"device.reboot"}), ("cli.run", {"console.run"}),
                        ("stream.logs", {"logtail.subscribe"})):
        w.c.execute("DELETE FROM devices_identities WHERE device_id = ?", (w.dev["a"],))
        w.c.execute("DELETE FROM devices_enrolments WHERE device_id = ?", (w.dev["a"],))
        advertise(w, w.dev["a"], [cap])
        got = ops(entry(w, "nora", "a"))
        gated = {"health.read", "diagnostics.read", "logs.read", "firmware.update", "config.apply", "device.reboot",
                 "console.run", "logtail.subscribe"}
        assert {n for n in gated if got[n]["availability"] == "available"} == opened, cap


@pytest.mark.usefixtures("all_served")
def test_a_stock_firmware_device_advertises_nothing_and_a_device_with_no_version_offers_no_update(w):
    got = ops(entry(w, "nora", "n"))  # never enrolled through a hello: nothing is advertised
    assert {n for n, o in got.items() if o["availability"] == "unsupported"} >= {
        "health.read", "diagnostics.read", "logs.read", "firmware.update", "config.apply", "device.reboot"}
    advertise(w, w.dev["n"], ["update.ota"], version=None)
    got = ops(entry(w, "nora", "n"))
    assert got["firmware.update"] == {"operation": "firmware.update", "allowed": True, "availability": "unsupported",
                                      "reason": "The device has not reported the version it runs, so no release can be "
                                                "shown to be newer."}


@pytest.mark.usefixtures("all_served")
def test_a_device_user_is_told_only_the_two_operations_that_are_theirs(w):
    advertise(w, w.dev["a"], ALL_CAPS)
    e = entry(w, "alice", "a")
    assert e["principals"] == ["assigned_user"]
    assert [(o["operation"], o["availability"]) for o in e["operations"]] == [("device.read", "available"),
                                                                              ("health.read", "available")]
    advertise(w, w.dev["c"], [])  # the device supports nothing: the operation is listed, unsupported
    e = entry(w, "carol", "c")
    assert [(o["operation"], o["availability"]) for o in e["operations"]] == [("device.read", "available"),
                                                                              ("health.read", "unsupported")]


def test_an_owner_who_is_also_the_assignee_holds_both_principals(w):
    w.c.execute("INSERT INTO devices_assignments (assignment_id, device_id, account_id, slot, started_at, started_by) "
                "VALUES ('as1', ?, ?, 1, 1, 'x')", (w.dev["n"], w.id["olga"]))
    assert entry(w, "olga", "n")["principals"] == ["assigned_user", "fleet_owner"]


def test_the_list_holds_the_devices_of_the_caller_and_of_the_fleets_they_own_and_no_other(w):
    def listed(who):
        status, out = ask(w, who, CAPS)
        assert status == 200
        return {d["device_id"] for d in out["devices"]}, out
    assert listed("nora")[0] == {w.dev["a"], w.dev["n"]} == listed("olga")[0]
    assert listed("sam")[0] == {w.dev["c"]}
    assert listed("alice")[0] == {w.dev["a"]} and listed("carol")[0] == {w.dev["c"]}
    for who in ("dora", "stella", "root"):  # a member who holds nothing, a stranger, an Instance Admin
        assert listed(who)[0] == set(), who
    ids, out = listed("nora")
    assert [d["device_id"] for d in out["devices"]] == sorted(ids)


def test_the_caller_block_and_the_features(w):
    out = ask(w, "nora", CAPS)[1]
    assert out["contract"].startswith("mecon-device-management/") and out["caller"] == {
        "user_id": w.id["nora"], "is_admin": False, "owned_fleets": [w.north]}
    assert {f["name"]: f["state"] for f in out["features"]} == {n: "not_enabled" for n in (
        "enrolment", "assignment", "firmware_update", "health_read", "diagnostics_read", "log_read", "downgrade")}
    assert [f for f in out["features"] if f["name"] == "downgrade"][0]["reason"]
    root = ask(w, "root", CAPS)[1]
    assert root["caller"] == {"user_id": w.id["root"], "is_admin": True, "owned_fleets": []} and root["devices"] == []
    member(w.c, w.south, w.id["root"], "owner", now=w.now)
    member(w.c, w.north, w.id["root"], "owner", now=w.now)
    first, second = sorted([w.north, w.south])  # named in the opposite order: the ids are listed, not the names
    w.c.execute("UPDATE devices_fleets SET name = 'a' WHERE fleet_id = ?", (second,))
    w.c.execute("UPDATE devices_fleets SET name = 'b' WHERE fleet_id = ?", (first,))
    assert ask(w, "root", CAPS)[1]["caller"]["owned_fleets"] == [first, second]


def test_an_instance_admin_who_owns_nothing_holds_a_principal_and_no_operation(w):
    e = entry(w, "root", "a")
    assert e["principals"] == ["instance_admin"] and e["operations"] == []
    text = json.dumps(ask(w, "root", CAPS))
    assert "alice" not in text.lower() and w.id["alice"] not in text and w.dev["a"] not in text


def test_a_member_holds_no_principal_toward_a_device_that_is_not_theirs(w):
    e = entry(w, "dora", "a")
    assert e["principals"] == [] and e["operations"] == []
    assert entry(w, "alice", "n")["principals"] == []  # a member of its fleet holding another device


def test_an_admin_who_owns_a_fleet_holds_both_principals_toward_its_devices_only(w):
    member(w.c, w.south, w.id["root"], "owner", now=w.now)
    assert entry(w, "root", "c")["principals"] == ["fleet_owner", "instance_admin"]
    assert entry(w, "root", "a")["principals"] == ["instance_admin"] and entry(w, "root", "a")["operations"] == []


def test_a_device_that_does_not_exist_or_is_in_another_fleet_is_not_found(w):
    nf = (404, {"code": "not_found", "retryable": False})
    assert ask(w, "nora", CAPS, device_id="dev_nobody") == nf
    assert ask(w, "root", CAPS, device_id="dev_nobody") == nf
    for who, key in (("sam", "a"), ("nora", "c"), ("stella", "a"), ("carol", "a"), ("alice", "c")):
        assert ask(w, who, CAPS, device_id=w.dev[key]) == nf, (who, key)


@pytest.mark.usefixtures("all_served")
def test_a_device_whose_credentials_are_revoked_is_read_and_nothing_is_sent_to_it(w):
    advertise(w, w.dev["a"], ALL_CAPS)
    w.c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (w.dev["a"],))
    got = ops(entry(w, "nora", "a"))
    for name in ("device.read", "releases.list", "audit.read", "config.read", "offers.list", "device.remove",
                 "device.report_lost"):
        assert got[name]["availability"] == "available", name
    for name in ("health.read", "firmware.update", "device.assign", "config.apply", "device.reboot", "device.move",
                 "device.revoke", "console.run", "device.offer"):
        assert got[name]["availability"] == "unsupported" and got[name]["reason"].startswith("The device's credentials"), name
    assert fleets(w, "nora")[0]["device_count"] == 2  # a revoked device is still the fleet's
    # a revoked device has no assignee: a member of its fleet is told it is there, with no operation
    assert entry(w, "dora", "a")["principals"] == [] and entry(w, "dora", "a")["operations"] == []
    assert entry(w, "root", "a")["principals"] == ["instance_admin"]
    assert w.dev["a"] not in {d["device_id"] for d in ask(w, "alice", CAPS)[1]["devices"]}
    w.c.execute("UPDATE devices_devices SET lifecycle = 'lost' WHERE device_id = ?", (w.dev["a"],))
    got = ops(entry(w, "nora", "a"))
    assert got["device.report_lost"]["availability"] == "unsupported" and got["device.remove"]["availability"] == "available"


def test_a_device_of_a_role_the_contract_does_not_name_is_not_listed(w):
    w.c.execute("UPDATE devices_devices SET role = 'room_server' WHERE device_id = ?", (w.dev["n"],))
    assert w.dev["n"] not in {d["device_id"] for d in ask(w, "nora", CAPS)[1]["devices"]}


def test_a_device_of_a_role_the_contract_does_not_name_is_answered_200_with_no_device_when_named(w):
    w.c.execute("UPDATE devices_devices SET role = 'room_server' WHERE device_id = ?", (w.dev["n"],))
    w.c.execute("UPDATE devices_devices SET role = 'unknown' WHERE device_id = ?", (w.dev["a"],))
    for key in ("n", "a"):
        status, out = ask(w, "nora", CAPS, device_id=w.dev[key])
        assert status == 200 and out["devices"] == [], (key, out)


# -- what this core does not serve ------------------------------------------------------------------------------------

UNSERVED = "This Backend does not serve this operation yet."


def test_an_operation_this_core_does_not_serve_is_unsupported_and_still_allowed(w):
    advertise(w, w.dev["a"], ALL_CAPS)  # the device could do everything: the Backend does not serve it
    got = ops(entry(w, "nora", "a"))
    unserved = {n for n, r in access.CAPABILITIES.items() if r.source == "device-management" and not r.served}
    assert unserved and unserved & set(got) == unserved - {"enrolment.create", "enrolment.complete", "enrolment.read",
                                                           "fleets.list", "fleet.inventory", "fleet.accounts",
                                                           "fleet.health_policy"}
    for name in unserved & set(got):
        assert got[name] == {"operation": name, "allowed": True, "availability": "unsupported", "reason": UNSERVED}, name
    assert got["health.read"]["reason"] == UNSERVED and got["firmware.update"]["reason"] == UNSERVED


def test_a_served_operation_is_answered_by_the_device_as_before(w):
    assert ops(entry(w, "nora", "a"))["device.read"] == {"operation": "device.read", "allowed": True,
                                                         "availability": "available"}
    w.c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (w.dev["a"],))
    assert ops(entry(w, "nora", "a"))["device.read"]["availability"] == "available"  # the Backend's own read


def test_a_feature_with_no_served_operation_is_not_enabled_and_one_with_a_served_operation_is_available(w, monkeypatch):
    got = {f["name"]: f for f in ask(w, "nora", CAPS)[1]["features"]}
    for name in ("assignment", "firmware_update", "health_read", "diagnostics_read", "log_read", "enrolment"):
        assert got[name] == {"name": name, "state": "not_enabled", "reason": UNSERVED}, name
    for op in ("device.assign", "logs.read"):
        monkeypatch.setitem(access.CAPABILITIES, op, dataclasses.replace(access.CAPABILITIES[op], served=True))
    got = {f["name"]: f for f in ask(w, "nora", CAPS)[1]["features"]}
    assert got["assignment"] == {"name": "assignment", "state": "available"}
    assert got["log_read"] == {"name": "log_read", "state": "available"}
    assert got["health_read"]["state"] == "not_enabled" and got["firmware_update"]["state"] == "not_enabled"


def test_the_enrolment_feature_is_not_enabled_where_the_enrolment_routes_are_not_mounted(w):
    (f,) = [f for f in ask(w, "nora", CAPS)[1]["features"] if f["name"] == "enrolment"]
    assert f == {"name": "enrolment", "state": "not_enabled", "reason": UNSERVED}


def test_the_enrolment_feature_is_available_where_the_enrolment_routes_are_mounted(we):
    states = {f["name"]: f["state"] for f in ask(we, "nora", CAPS)[1]["features"]}
    assert states["enrolment"] == "available"
    assert states["assignment"] == "not_enabled"  # the enrolment routes serve nothing but enrolment


def test_an_unserved_core_does_not_make_the_enrolment_rows_unserved_for_the_feature(we, monkeypatch):
    for op in ("enrolment.create", "enrolment.complete", "enrolment.read"):  # not served: the feature goes with them
        monkeypatch.setitem(access.CAPABILITIES, op, dataclasses.replace(access.CAPABILITIES[op], served=False))
    assert [f for f in ask(we, "nora", CAPS)[1]["features"] if f["name"] == "enrolment"][0]["state"] == "not_enabled"


# -- the account's address, a token's access and who is told of a device ----------------------------------------------

def test_an_account_made_without_a_name_is_shown_by_its_id_and_its_address_nowhere(w):
    from devices_helpers import tx
    from mecon_core.identity import store as istore
    made = tx(w.c, istore.create_account, "plain.owner@example.org", None, admin=False, state="active", now=w.now)
    invited = tx(w.c, istore.invite, "invitee@example.org", "  ", False, w.now, printed=False)[0]
    w.c.execute("UPDATE identity_accounts SET state = 'active' WHERE account_id = ?", (invited.account_id,))
    shouted = tx(w.c, istore.create_account, "Shout@Example.org".lower(), "SHOUT@example.org", admin=False,
                 state="active", now=w.now)  # a name that is the address in other letters
    for acct in (made, invited, shouted):
        member(w.c, w.north, acct.account_id, now=w.now)
    status, out = ask(w, "nora", ACCOUNTS, fleet_id=w.north)
    assert status == 200
    shown = {i["user_id"]: i["display_name"] for i in out["items"]}
    for acct in (made, invited, shouted):
        assert shown[acct.account_id] == acct.account_id
    assert "@" not in json.dumps(out) and "example.org" not in json.dumps(out)
    assert shown[w.id["alice"]] == "Alice"  # a name that was given is shown


def test_the_former_assignee_of_a_revoked_device_is_told_nothing_of_it_unless_a_member_or_an_admin(w):
    from devices_helpers import assign
    member(w.c, w.north, w.id["stella"], now=w.now)
    assign(w.c, w.dev["n"], w.id["stella"], w.now)
    # no longer of the fleet, the assignment kept (as an import of the live Backend's records can leave it)
    w.c.execute("DROP TRIGGER devices_fleet_roles_member_assigned")
    w.c.execute("DELETE FROM devices_fleet_roles WHERE account_id = ?", (w.id["stella"],))
    assert entry(w, "stella", "n")["principals"] == ["assigned_user"]
    w.c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (w.dev["n"],))
    assert ask(w, "stella", CAPS, device_id=w.dev["n"]) == (404, {"code": "not_found", "retryable": False})
    assert ask(w, "stella", CAPS)[1]["devices"] == []  # as the list leaves it out
    assert entry(w, "dora", "n")["operations"] == [] and entry(w, "root", "n")["principals"] == ["instance_admin"]


def test_a_read_only_agent_token_is_not_allowed_the_operations_that_write(w):
    member(w.c, w.north, w.id["root"], "owner", now=w.now)
    for access_level, writes in (("read", False), ("write", True)):
        token = w.as_token(w.agent("root", areas=("fleet",), access=access_level))
        r = w.rig.post(CAPS, {"caller": token, "device_id": w.dev["a"]})
        assert r.status_code == 200, r.text
        got = {o["operation"]: o["allowed"] for o in r.json()["devices"][0]["operations"]}
        for name, row in access.CAPABILITIES.items():
            if name in got:
                assert got[name] is (writes or not row.write), (access_level, name)
        assert got["device.assign"] is writes and got["device.read"] is True and got["config.read"] is True
    # an account's own session is allowed what its principals allow
    assert all(o["allowed"] for o in entry(w, "nora", "a")["operations"])


# -- the request ------------------------------------------------------------------------------------------------------

def test_a_malformed_request_is_422_and_a_missing_service_token_401(w):
    ref = w.ref("nora")
    for path, body in ((LIST, {"caller": ref, "x": 1}), (LIST, {}), (ACCOUNTS, {"caller": ref}),
                       (ACCOUNTS, {"caller": ref, "fleet_id": 7}), (ACCOUNTS, {"caller": ref, "fleet_id": ""}),
                       (ACCOUNTS, {"caller": ref, "fleet_id": "f" * 129}),
                       (CAPS, {"caller": ref, "device_id": 7}), (CAPS, {"caller": ref, "device_id": ""}),
                       (CAPS, {"caller": ref, "device_id": "d" * 129}), (CAPS, {"caller": ref, "fleet_id": "f"}),
                       (CAPS, [1])):
        r = w.rig.post(path, body)
        assert (r.status_code, r.json()["code"]) == (422, "malformed_request"), (path, body)
    assert w.rig.client.post(LIST, json={"caller": ref}).status_code == 401
    assert w.rig.post(CAPS, {"caller": ref, "device_id": "d" * 128}).status_code == 404  # 128 characters is allowed


def test_a_read_writes_nothing(w):
    before = w.c.execute("SELECT (SELECT count(*) FROM devices_audit), (SELECT count(*) FROM tokens_audit)").fetchone()
    for who in ("nora", "root", "alice"):
        ask(w, who, LIST)
        ask(w, who, ACCOUNTS, fleet_id=w.north)
        ask(w, who, CAPS)
    assert w.c.execute("SELECT (SELECT count(*) FROM devices_audit), (SELECT count(*) FROM tokens_audit)"
                       ).fetchone() == before


# -- an agent token ---------------------------------------------------------------------------------------------------

def test_an_agent_token_narrows_each_read_to_its_area_and_its_fleet(w):
    member(w.c, w.north, w.id["root"], "owner", now=w.now)
    member(w.c, w.south, w.id["root"], "owner", now=w.now)
    assert sorted(f["fleet_id"] for f in fleets(w, "root")) == sorted([w.north, w.south])
    both = w.as_token(w.agent("root", areas=("fleet",)))
    pinned = w.as_token(w.agent("root", areas=("fleet",), fleet_id=w.north))
    nothing = w.as_token(w.agent("root", areas=("devices",)))

    def via(token, path, **extra):
        r = w.rig.post(path, {"caller": token, **extra})
        return r.status_code, r.json()
    assert sorted(f["fleet_id"] for f in via(both, LIST)[1]["items"]) == sorted([w.north, w.south])
    assert [f["fleet_id"] for f in via(pinned, LIST)[1]["items"]] == [w.north]
    assert via(pinned, ACCOUNTS, fleet_id=w.north)[0] == 200
    assert via(pinned, ACCOUNTS, fleet_id=w.south)[0] == 404  # outside its fleet, as if it were not there
    assert via(nothing, ACCOUNTS, fleet_id=w.north)[0] == 403  # outside its areas
    caps = via(pinned, CAPS)[1]
    assert {d["device_id"] for d in caps["devices"]} == {w.dev["a"], w.dev["n"]} and caps["caller"]["owned_fleets"] == [w.north]
    assert via(pinned, CAPS, device_id=w.dev["c"])[0] == 404
    assert via(nothing, CAPS)[0] == 403
    assert via(nothing, LIST) == (200, {"items": []})  # the list of an account the token may not read: told none


def test_the_capabilities_answer_states_the_device_management_documents_own_version():
    """The core states its contract on the wire as `mecon-device-management/<info.version>`. The cases name only the major,
    so this is the one place that ties the stated draft to the document: a draft bump of the document fails here until the
    core states the new draft too."""
    import pathlib
    import re

    from mecon_core.fleets import reads

    doc = pathlib.Path(__file__).resolve().parents[2] / "contracts/device-management/v1/openapi.yaml"
    version = re.search(r"^  version: (\S+)$", doc.read_text("utf-8"), re.M).group(1)
    assert reads.CONTRACT == f"mecon-device-management/{version}"
