"""The devices operator commands: fleet create, grant and remove, device add, assign, unassign and access audit; each
one transaction with its audit entry (actor ``local operator``), each refusal on stderr with exit 1 and nothing
changed."""
import json

import pytest

from devices_helpers import REFUSE_AUDIT, account
from helpers import write_toml
from mecon_core.cli import main
from mecon_core.db import connect


@pytest.fixture
def cfg(tmp_path):
    return write_toml(tmp_path / "c.toml", str(tmp_path / "data"))


@pytest.fixture
def db(cfg, tmp_path, capsys):
    """A migrated data directory with made-up accounts olga, alice, dora and stranger."""
    assert main(["--config", cfg, "migrate", "up"]) == 0
    capsys.readouterr()
    path = str(tmp_path / "data" / "core.sqlite3")
    conn = connect(path)
    ids = {n: account(conn, n) for n in ("olga", "alice", "dora", "stranger")}
    conn.close()
    return path, ids


def run(cfg, capsys, *args):
    rc = main(["--config", cfg, *args])
    out, err = capsys.readouterr()
    return rc, out.strip(), err.strip()


def q(path, sql, *args):
    conn = connect(path, read_only=True)
    try:
        return conn.execute(sql, args).fetchall()
    finally:
        conn.close()


def fleet_with_device(cfg, capsys, ids):
    rc, north, _ = run(cfg, capsys, "fleet", "create", "north", "--owner", ids["olga"])
    assert rc == 0 and north.startswith("flt_") and len(north) == 36
    assert run(cfg, capsys, "fleet", "grant", north, ids["alice"], "--role", "member")[0] == 0
    rc, dev, err = run(cfg, capsys, "device", "add", north, "--role", "companion", "--label", "handheld")
    assert rc == 0 and dev.startswith("dev_") and "no node key" in err and "cannot be reached" in err
    return north, dev


def test_a_fleet_a_device_and_an_assignment_with_their_audit(cfg, db, capsys):
    path, ids = db
    north, dev = fleet_with_device(cfg, capsys, ids)
    rc, asg, err = run(cfg, capsys, "assign", dev, "alice@example.org")  # an account by its address
    assert rc == 0 and asg.startswith("asg_") and "slot 1 of 5" in err
    rc, out, err = run(cfg, capsys, "unassign", dev)
    assert rc == 0 and out == asg and ids["alice"] in err
    rc, out, _ = run(cfg, capsys, "access", "audit", "--fleet", north)
    entries = [json.loads(line) for line in out.splitlines()]
    assert [(e["actor"], e["action"]) for e in entries] == [
        ("local operator", "fleet_created"), ("local operator", "fleet_role_granted"),
        ("local operator", "device_registered"), ("local operator", "device_assigned"),
        ("local operator", "device_unassigned")]
    assert set(entries[0]) == {"seq", "at", "actor", "action", "fleet_id", "device_id", "account_id",
                               "assignment_id", "enrolment_id", "job_id", "preview_id", "offer_id",
                               "replaced_by_offer_id", "from_fleet_id"}
    assert "handheld" not in out and "@" not in out and "Alice" not in out  # ids and times only
    rc, out, _ = run(cfg, capsys, "access", "audit", "--device", dev)
    assert [json.loads(line)["action"] for line in out.splitlines()] == [
        "device_registered", "device_assigned", "device_unassigned"]
    assert len(run(cfg, capsys, "access", "audit")[1].splitlines()) == 5


def test_fleet_create_refuses_an_unknown_owner_and_a_bad_name(cfg, db, capsys):
    path, ids = db
    rc, out, err = run(cfg, capsys, "fleet", "create", "north", "--owner", "nobody@example.org")
    assert rc == 1 and out == "" and "fleet create refused" in err and "account_not_found" in err
    rc, _, err = run(cfg, capsys, "fleet", "create", "x" * 65, "--owner", ids["olga"])
    assert rc == 1 and "(invalid)" in err
    assert q(path, "SELECT count(*) FROM devices_fleets") == [(0,)]
    assert q(path, "SELECT count(*) FROM devices_audit") == [(0,)]


def test_fleet_grant_and_remove_refusals(cfg, db, capsys):
    path, ids = db
    north, dev = fleet_with_device(cfg, capsys, ids)
    cases = [
        (("fleet", "grant", north, ids["alice"], "--role", "member"), "role_unchanged"),
        (("fleet", "grant", "flt_" + "0" * 32, ids["alice"], "--role", "member"), "fleet_not_found"),
        (("fleet", "grant", north, ids["olga"], "--role", "member"), "last_owner"),
        (("fleet", "remove", north, ids["olga"]), "last_owner"),
        (("fleet", "remove", north, ids["stranger"]), "not_in_fleet"),
        (("fleet", "remove", north, "nobody@example.org"), "account_not_found"),
    ]
    audit_before = q(path, "SELECT count(*) FROM devices_audit")
    for args, code in cases:
        rc, out, err = run(cfg, capsys, *args)
        assert rc == 1 and out == "" and f"({code})" in err, (args, err)
    assert q(path, "SELECT count(*) FROM devices_audit") == audit_before
    assert run(cfg, capsys, "assign", dev, ids["alice"])[0] == 0
    rc, _, err = run(cfg, capsys, "fleet", "remove", north, ids["alice"])
    assert rc == 1 and "(member_assigned)" in err and "unassign it first" in err
    assert run(cfg, capsys, "unassign", dev)[0] == 0
    assert run(cfg, capsys, "fleet", "remove", north, ids["alice"])[0] == 0
    rc, _, err = run(cfg, capsys, "fleet", "grant", north, ids["dora"], "--role", "owner")
    assert rc == 0 and "granted owner" in err
    rc, _, err = run(cfg, capsys, "fleet", "grant", north, ids["olga"], "--role", "member")
    assert rc == 0 and "changed member" in err


def test_device_add_refusals(cfg, db, capsys):
    path, ids = db
    north, _ = fleet_with_device(cfg, capsys, ids)
    rc, _, err = run(cfg, capsys, "device", "add", "flt_" + "0" * 32, "--role", "companion", "--label", "x")
    assert rc == 1 and "(fleet_not_found)" in err
    rc, _, err = run(cfg, capsys, "device", "add", north, "--role", "companion", "--label", " ")
    assert rc == 1 and "(invalid)" in err
    with pytest.raises(SystemExit):
        main(["--config", cfg, "device", "add", north, "--role", "room_server", "--label", "x"])
    assert q(path, "SELECT count(*) FROM devices_devices") == [(1,)]


def test_assign_and_unassign_refusals(cfg, db, capsys):
    path, ids = db
    north, dev = fleet_with_device(cfg, capsys, ids)
    rc, rep, _ = run(cfg, capsys, "device", "add", north, "--role", "repeater", "--label", "hill")
    assert rc == 0
    cases = [
        (("assign", rep, ids["alice"]), "unsupported"),
        (("assign", dev, ids["stranger"]), "user_not_in_fleet"),
        (("assign", "dev_" + "0" * 32, ids["alice"]), "not_found"),
        (("assign", dev, "nobody@example.org"), "account_not_found"),
        (("unassign", dev), "not_assigned"),
        (("unassign", "dev_" + "0" * 32), "not_found"),
    ]
    for args, code in cases:
        rc, out, err = run(cfg, capsys, *args)
        assert rc == 1 and out == "" and f"({code})" in err, (args, err)
    assert run(cfg, capsys, "assign", dev, ids["alice"])[0] == 0
    rc, _, err = run(cfg, capsys, "assign", dev, ids["olga"])
    assert rc == 1 and "(device_assigned)" in err
    assert q(path, "SELECT count(*) FROM devices_assignments") == [(1,)]


def test_a_sixth_assignment_is_refused(cfg, db, capsys):
    path, ids = db
    north, first = fleet_with_device(cfg, capsys, ids)
    devs = [first] + [run(cfg, capsys, "device", "add", north, "--role", "companion", "--label", f"h{i}")[1]
                      for i in range(5)]
    for d in devs[:5]:
        assert run(cfg, capsys, "assign", d, ids["alice"])[0] == 0
    rc, _, err = run(cfg, capsys, "assign", devs[5], ids["alice"])
    assert rc == 1 and "(assignment_limit)" in err and "5 devices" in err


def test_a_command_whose_audit_entry_cannot_be_written_changes_nothing(cfg, db, capsys):
    path, ids = db
    north, dev = fleet_with_device(cfg, capsys, ids)
    conn = connect(path)
    conn.execute(REFUSE_AUDIT)
    conn.close()
    before = q(path, "SELECT * FROM devices_assignments") + q(path, "SELECT * FROM devices_fleet_roles")
    for args in (("assign", dev, ids["alice"]), ("fleet", "grant", north, ids["dora"], "--role", "member"),
                 ("fleet", "create", "west", "--owner", ids["dora"]),
                 ("device", "add", north, "--role", "companion", "--label", "x")):
        rc, out, err = run(cfg, capsys, *args)
        assert rc == 1 and out == "" and "(unavailable)" in err and "nothing was changed" in err, (args, err)
        assert "audit log refuses" not in err  # the database's own message is not passed on
    assert q(path, "SELECT * FROM devices_assignments") + q(path, "SELECT * FROM devices_fleet_roles") == before
    assert q(path, "SELECT count(*) FROM devices_fleets") == [(1,)]


def test_disable_from_the_command_line_ends_the_accounts_assignments(cfg, db, capsys):
    path, ids = db
    north, dev = fleet_with_device(cfg, capsys, ids)
    assert run(cfg, capsys, "assign", dev, ids["alice"])[0] == 0
    assert run(cfg, capsys, "disable", ids["alice"])[0] == 0
    assert q(path, "SELECT ended_by, end_reason FROM devices_assignments") == [("system", "account_disabled")]
    rc, out, _ = run(cfg, capsys, "access", "audit", "--device", dev)
    assert json.loads(out.splitlines()[-1])["actor"] == "system"
    rc, _, err = run(cfg, capsys, "assign", dev, ids["alice"])
    assert rc == 1 and "(user_not_in_fleet)" in err


def test_migrate_down_identity_is_refused_while_devices_is_up(cfg, db, capsys):
    rc, _, err = run(cfg, capsys, "migrate", "down", "--module", "identity", "--to", "0")
    assert rc == 1 and "devices, tokens, coverage_sources, diagnostics depends on identity" in err
    # tokens and custody depend on devices: devices cannot go to step 0 under it (its step 2, presence, can go)
    assert run(cfg, capsys, "migrate", "down", "--module", "devices", "--to", "0")[0] == 1
    assert run(cfg, capsys, "migrate", "down", "--module", "tokens")[0] == 0
    assert run(cfg, capsys, "migrate", "down", "--module", "custody", "--to", "0")[0] == 0
    assert run(cfg, capsys, "migrate", "down", "--module", "devices", "--to", "0")[0] == 0
    assert run(cfg, capsys, "migrate", "up")[0] == 0


# -- the broker commands (Issue #196) ----------------------------------------------------------------------------------

BROKER_TABLE = ('\n[broker_admin]\nurl = "mqtts://b.example.org:8883"\nlogin = "core-admin"\n'
                'credential_file = "/run/x"\nwriter = true\n')
UID = "00112233445566778899aabbccddeeff"
KEY = "0a1b2c3d" + "ab" * 28


def enrolled_device(cfg, capsys, ids, path):
    _, dev = fleet_with_device(cfg, capsys, ids)
    conn = connect(path)
    conn.execute("INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, "
                 "enrolment_id, usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, 'e-1', 0, 0, 1)",
                 (dev, UID, KEY, "0" * 32, "A" * 86 + "==", ))
    conn.close()
    return dev


@pytest.fixture
def broker_cfg(tmp_path, cfg):
    return write_toml(tmp_path / "b.toml", str(tmp_path / "data"), extra=BROKER_TABLE)


def test_broker_sweep_counts_the_enrolled_devices_without_a_login(cfg, db, capsys):
    path, ids = db
    assert run(cfg, capsys, "broker", "sweep") == (0, "0 enrolled device(s) without a broker login", "")
    enrolled_device(cfg, capsys, ids, path)
    assert run(cfg, capsys, "broker", "sweep") == (0, "1 enrolled device(s) without a broker login", "")
    assert q(path, "SELECT count(*) FROM devices_broker_logins") == [(0,)]  # counts only


def test_broker_ensure_client_refuses_without_a_broker_admin_table(cfg, db, capsys):
    path, ids = db
    dev = enrolled_device(cfg, capsys, ids, path)
    rc, out, err = run(cfg, capsys, "broker", "ensure-client", dev)
    assert rc == 1 and out == "" and err == "broker ensure-client refused: no [broker_admin] configured (no_broker_admin)"


def test_broker_ensure_client_records_a_client_that_exists_and_refuses_one_it_cannot_create(
        broker_cfg, db, capsys, monkeypatch):
    from mecon_core import app
    from mecon_core.devices import broker_admin as BA
    from test_broker_admin import FakeDynsec

    path, ids = db
    dev = enrolled_device(broker_cfg, capsys, ids, path)
    fake = FakeDynsec()
    seen = {}

    def build(core, transport=None, *, client_id=None):
        seen["client_id"] = client_id  # the command's own MQTT client id, beside the serving core's
        return BA.DynsecAdmin(fake, writer=True)
    monkeypatch.setattr(app, "build_broker_admin", build)
    rc, out, err = run(broker_cfg, capsys, "broker", "ensure-client", dev)
    assert seen["client_id"].endswith("-cli")
    assert rc == 1 and "no_password_source" in err and err.startswith("broker ensure-client refused: ")
    assert q(path, "SELECT count(*) FROM devices_broker_logins") == [(0,)] and fake.clients == {}
    assert run(broker_cfg, capsys, "broker", "ensure-client", "dev_" + "0" * 32)[2].endswith("(not_found)")
    fake.clients["mecon-0a1b2c3d"] = {"username": "mecon-0a1b2c3d", "clientid": "mecon-0a1b2c3d", "groups": [],
                                      "roles": [{"rolename": BA.role_name(UID), "priority": 0}]}
    rc, out, err = run(broker_cfg, capsys, "broker", "ensure-client", dev)
    assert (rc, out) == (0, "") and err == f"broker client mecon-0a1b2c3d present for {dev}"
    assert q(path, "SELECT device_id, login, state FROM devices_broker_logins") == [(dev, "mecon-0a1b2c3d", "created")]
    assert q(path, "SELECT count(*) FROM devices_audit WHERE action = 'broker_client_created'") == [(0,)]
    assert run(broker_cfg, capsys, "broker", "sweep")[1] == "0 enrolled device(s) without a broker login"


def test_broker_removal_commands_refuse_without_a_broker_admin_table(cfg, db, capsys):
    path, ids = db
    dev = enrolled_device(cfg, capsys, ids, path)
    for args in (("retry-removals",), ("remove-login", dev)):
        rc, out, err = run(cfg, capsys, "broker", *args)
        assert rc == 1 and out == "" and err == f"broker {args[0]} refused: no [broker_admin] configured (no_broker_admin)"


def test_broker_remove_login_and_retry_removals(broker_cfg, db, capsys, monkeypatch):
    from mecon_core import app
    from mecon_core.devices import broker_admin as BA
    from test_broker_admin import FakeDynsec

    path, ids = db
    dev = enrolled_device(broker_cfg, capsys, ids, path)
    fake = FakeDynsec()
    monkeypatch.setattr(app, "build_broker_admin",
                        lambda core, transport=None, *, client_id=None: BA.DynsecAdmin(fake, writer=True))
    assert run(broker_cfg, capsys, "broker", "retry-removals") == (0, "0 removed, 0 pending", "")
    rc, out, err = run(broker_cfg, capsys, "broker", "remove-login", dev)
    assert rc == 1 and out == "" and err.startswith("broker remove-login refused: the device is active") \
        and err.endswith("(device_active)")
    conn = connect(path)
    conn.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (dev,))
    conn.close()
    assert run(broker_cfg, capsys, "broker", "remove-login", dev) == (0, "", f"broker login - none for {dev}")
    conn = connect(path)
    conn.execute("INSERT INTO devices_broker_logins (device_id, login, state, updated_at) VALUES (?, 'mecon-0a1b2c3d', "
                 "'removal_pending', 1)", (dev,))
    conn.close()
    assert run(broker_cfg, capsys, "broker", "retry-removals") == (0, "1 removed, 0 pending", "")
    assert q(path, "SELECT state FROM devices_broker_logins") == [("removed",)]
    assert q(path, "SELECT count(*) FROM devices_audit WHERE action = 'broker_login_removed'") == [(1,)]
    assert run(broker_cfg, capsys, "broker", "remove-login", dev) == (0, "", f"broker login mecon-0a1b2c3d none for {dev}")
    conn = connect(path)
    conn.execute("UPDATE devices_broker_logins SET state = 'created'")
    conn.close()
    fake.clients["mecon-0a1b2c3d"] = {"username": "mecon-0a1b2c3d", "roles": []}
    fake.roles[BA.role_name(UID)] = {"rolename": BA.role_name(UID), "acls": []}
    assert run(broker_cfg, capsys, "broker", "remove-login", dev) == (0, "", f"broker login mecon-0a1b2c3d removed for {dev}")
    assert fake.clients == {} and fake.roles == {}
    conn = connect(path)
    conn.execute("UPDATE devices_broker_logins SET state = 'created'")
    conn.close()
    fake.request = lambda payload, correlation: (_ for _ in ()).throw(BA.BrokerAdminError("timeout", "no answer"))
    assert run(broker_cfg, capsys, "broker", "remove-login", dev) == (
        0, "", f"broker login mecon-0a1b2c3d removal pending for {dev}")
    assert run(broker_cfg, capsys, "broker", "retry-removals") == (0, "0 removed, 1 pending", "")
    # a core without writer = true is refused by name, not told the login is pending
    monkeypatch.setattr(app, "build_broker_admin",
                        lambda core, transport=None, *, client_id=None: BA.DynsecAdmin(fake, writer=False))
    for args in (("retry-removals",), ("remove-login", dev)):
        rc, out, err = run(broker_cfg, capsys, "broker", *args)
        assert (rc, out) == (1, "") and err.startswith(f"broker {args[0]} refused: ") and "not_admin_writer" in err \
            and err.endswith("(broker_refused)")
