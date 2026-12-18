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
                               "assignment_id", "enrolment_id", "job_id", "client_id"}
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
    assert rc == 1 and "devices, tokens, coverage_sources depends on identity" in err
    # tokens depends on devices: devices cannot go to step 0 under it (its step 2, presence, can go)
    assert run(cfg, capsys, "migrate", "down", "--module", "devices", "--to", "0")[0] == 1
    assert run(cfg, capsys, "migrate", "down", "--module", "tokens")[0] == 0
    assert run(cfg, capsys, "migrate", "down", "--module", "devices", "--to", "0")[0] == 0
    assert run(cfg, capsys, "migrate", "up")[0] == 0


def test_device_revoke_from_the_command_line_is_idempotent_and_leaves_a_pending_removal_with_no_port(cfg, db, capsys):
    path, ids = db
    _, dev = fleet_with_device(cfg, capsys, ids)
    conn = connect(path)
    conn.execute("INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, "
                 "enrolment_id, usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, 'e-1', 0, 0, 1)",
                 (dev, "00112233445566778899aabbccddeeff", "0a1b2c3d" + "ab" * 28, "0" * 32, "A" * 86 + "=="))
    conn.close()
    rc, out, err = run(cfg, capsys, "device", "revoke", dev)
    assert rc == 0 and out == dev and "is revoked" in err and "administers no broker" in err
    assert q(path, "SELECT lifecycle FROM devices_devices WHERE device_id = ?", dev) == [("revoked",)]
    assert q(path, "SELECT client_id, state FROM devices_broker_logins") == [("mecon-0a1b2c3d", "removal_pending")]
    rc, _, err = run(cfg, capsys, "device", "revoke", dev)
    assert rc == 0 and "nothing changed" in err
    rc, _, err = run(cfg, capsys, "broker", "retry-removals")
    assert rc == 0 and "administers no broker" in err
    rc, _, err = run(cfg, capsys, "device", "revoke", "dev_nope")
    assert rc == 1 and "no such device" in err
    entries = [json.loads(line) for line in run(cfg, capsys, "access", "audit", "--device", dev)[1].splitlines()]
    assert [(e["action"], e["client_id"]) for e in entries][-2:] == [
        ("device_revoked", None), ("broker_client_removal_pending", "mecon-0a1b2c3d")]


def test_broker_ensure_client_and_missing_from_the_command_line(cfg, db, capsys):
    path, ids = db
    _, dev = fleet_with_device(cfg, capsys, ids)
    rc, _, err = run(cfg, capsys, "broker", "ensure-client", dev)
    assert rc == 1 and "no enrolment on record" in err and "(not_enrolled)" in err
    conn = connect(path)
    conn.execute("INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, "
                 "enrolment_id, usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, 'e-1', 0, 0, 1)",
                 (dev, "00112233445566778899aabbccddeeff", "0a1b2c3d" + "ab" * 28, "0" * 32, "A" * 86 + "=="))
    conn.close()
    rc, out, err = run(cfg, capsys, "broker", "missing")
    assert rc == 0 and out == "1" and "1 enrolled device(s) without a broker client" in err
    rc, _, err = run(cfg, capsys, "broker", "ensure-client", dev)
    assert rc == 1 and "(no_port)" in err and "administers no broker" in err
    rc = main(["--config", cfg, "broker", "ensure-client", dev], device_password=lambda uid, key: "made-up")
    assert rc == 1 and "(no_port)" in capsys.readouterr().err
    assert q(path, "SELECT count(*) FROM devices_broker_logins") == [(0,)]
    assert run(cfg, capsys, "device", "revoke", dev)[0] == 0
    rc, _, err = run(cfg, capsys, "broker", "ensure-client", dev)
    assert rc == 1 and "(device_revoked)" in err
    assert run(cfg, capsys, "broker", "missing")[1] == "0"


@pytest.mark.parametrize("flag,reason", [([], "enrolment_revoked"), (["--lost"], "device_retired")])
def test_device_revoke_ends_the_devices_tokens_in_its_transaction(cfg, db, capsys, monkeypatch, flag, reason):
    from mecon_core.tokens import api as tokens_api

    path, ids = db
    _, dev = fleet_with_device(cfg, capsys, ids)
    calls = []
    monkeypatch.setattr(tokens_api, "end_for_device", lambda c, d, r, actor, now: calls.append((d, r, actor, c.in_transaction)) or [])
    assert run(cfg, capsys, "device", "revoke", dev, *flag)[0] == 0
    assert calls == [(dev, reason, "local operator", True)]
    assert run(cfg, capsys, "device", "revoke", dev, *flag)[0] == 0
    assert len(calls) == 2  # a second revoke ends them again
    assert q(path, "SELECT lifecycle FROM devices_devices WHERE device_id = ?", dev) == [("lost" if flag else "revoked",)]
