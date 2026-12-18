"""``mecon-core import-backend``: a made-up export (format ``example-export``, prefix ``example``) read into the core.
The whole file is validated before anything is written, an invalid record refuses the file with its line named, a
second run changes nothing, and no address or label reaches the output."""
import copy
import hashlib
import json

import pytest

from helpers import write_toml
from mecon_core import backend_import
from mecon_core.cli import main
from mecon_core.db import connect

FMT = "example-export"
EMAILS = ("olga@example.org", "alice@example.org", "bob@example.org", "carol@example.org", "test@example.org")
LABELS = ("handheld", "spare", "roof", "mystery", "orphan", "stray")


def k(table, *ids):
    return ":".join(("example", table) + tuple(str(i) for i in ids))


def user(i, email, role="user", is_test=False):
    return {"type": "user", "source_key": k("users", i), "email": email, "role": role, "created_at": 1000 + i,
            "invited_by": None, "is_test": is_test, "test_expires_at": None, "observations_withheld": False}


def fleet(i, name, owner, deleted_at=None):
    return {"type": "fleet", "source_key": k("fleets", i), "name": name, "owner": k("users", owner),
            "created_at": 2000 + i, "deleted_at": deleted_at}


def member(f, u, role):
    return {"type": "fleet_member", "source_key": k("fleet_member", f, u), "fleet": k("fleets", f),
            "user": k("users", u), "role": role, "since": 3000}


def device(i, fleet_i, label, role="companion_gateway", state="active", device_id="gw", t="device"):
    r = {"type": t, "source_key": k("gateways", i), "device_id": device_id, "label": label, "role": role,
         "enrolment_state": state, "transport": "websocket", "enrolled_at": 4000 + i, "is_test_board": False,
         "owner_user": k("users", 1), "node_public_key_hex": "ab" * 32, "interface_device_id": None,
         "hardware_target": None, "build_variant": None, "interface_hardware": None, "firmware_version": None}
    if t == "device":
        r["fleet"] = k("fleets", fleet_i)
        r["fleet_since"] = 4000 + i
    return r


def assignment(i, dev, u, assigned_at, revoked_at=None):
    return {"type": "device_assignment", "source_key": k("device_assignments", i), "device": k("gateways", dev),
            "user": None if u is None else k("users", u), "assigned_at": assigned_at, "revoked_at": revoked_at,
            "active": revoked_at is None, "assigned_by": k("users", 1), "revoked_by": None if revoked_at is None else k("users", 1)}


def base_records():
    """Users 1 (administrator), 2, 3, 5 and 4 (a test account); fleets 1 (live), 2 (deleted), 3 (owned by the test
    account); devices 1 to 4 in fleet 1, 5 in fleet 3, and an unassigned one; assignments of every skip kind."""
    return [
        user(1, EMAILS[0], "administrator"), user(2, EMAILS[1]), user(3, EMAILS[2]), user(4, EMAILS[4], is_test=True),
        user(5, EMAILS[3]),
        fleet(1, "north", 1), fleet(2, "closed", 1, deleted_at=5000), fleet(3, "tests", 4),
        member(1, 1, "owner"), member(1, 2, "member"), member(1, 3, "member"), member(3, 4, "owner"),
        assignment(1, 1, 3, 100, 200),               # history: a revoked one, first
        assignment(2, 1, 2, 300),                    # live
        assignment(3, 3, 2, 300),                    # a repeater: device_not_companion
        assignment(4, 1, None, 100, 150),            # no user
        assignment(5, 2, 2, 300),                    # on a device whose enrolment is revoked: kept as it is
        assignment(6, 5, 1, 300),                    # its device was not imported
        assignment(7, 1, 4, 100, 120),               # a test account
        assignment(8, 4, 2, 300),                    # a role the core cannot assign: unknown
        assignment(9, 1, 5, 100, 120),               # carol is in no fleet
        device(1, 1, LABELS[0]), device(2, 1, LABELS[1], state="revoked"),
        device(3, 1, LABELS[2], role="repeater_observer"), device(4, 1, LABELS[3], role="unknown", device_id=None),
        device(5, 3, LABELS[4]), device(6, None, LABELS[5], t="unassigned_device"),
    ]


def export(records, fmt=FMT, header=None):
    """The file's bytes with a header that matches ``records`` (counts, per-type count and sha256)."""
    lines = [json.dumps(r, sort_keys=True, separators=(",", ":")).encode() + b"\n" for r in records]
    counts, digests = {}, {}
    for r, line in zip(records, lines):
        counts[r["type"]] = counts.get(r["type"], 0) + 1
        digests.setdefault(r["type"], hashlib.sha256()).update(line)
    h = {"type": "header", "format": fmt, "version": 1, "exported_at": 1_900_000_000, "counts": counts,
         "schema": {"fingerprint": "cd" * 32, "migrations": 40, "latest_migration": "0040_example"},
         "records": {t: {"count": counts[t], "sha256": digests[t].hexdigest()} for t in counts}}
    h.update(header or {})
    return json.dumps(h, sort_keys=True, separators=(",", ":")).encode() + b"\n" + b"".join(lines)


@pytest.fixture
def cfg(tmp_path, capsys):
    c = write_toml(tmp_path / "c.toml", str(tmp_path / "data"))
    assert main(["--config", c, "migrate", "up"]) == 0
    capsys.readouterr()
    return c


@pytest.fixture
def path(tmp_path, cfg):
    return str(tmp_path / "data" / "core.sqlite3")


def dump(path):
    """Every row of every table, for comparing two states."""
    conn = connect(path, read_only=True)
    try:
        out = {}
        for (t,) in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' "
                                 "ORDER BY name").fetchall():
            out[t] = conn.execute(f"SELECT * FROM {t} ORDER BY 1, 2").fetchall()
        return out
    finally:
        conn.close()


def run(cfg, capsys, tmp_path, data, *flags, fmt=FMT):
    f = tmp_path / "export.jsonl"
    f.write_bytes(data)
    rc = main(["--config", cfg, "import-backend", str(f), "--expect-format", fmt, *flags])
    out, err = capsys.readouterr()
    return rc, (json.loads(out) if out.strip() else None), err


def q(path, sql, *args):
    conn = connect(path, read_only=True)
    try:
        return conn.execute(sql, args).fetchall()
    finally:
        conn.close()


def sums_hold(report):
    for t, c in report["types"].items():
        assert c["imported"] + c["unchanged"] + sum(c["skipped"].values()) == c["in_file"], t


def test_a_valid_file_is_imported_and_counted(cfg, path, tmp_path, capsys):
    rc, rep, err = run(cfg, capsys, tmp_path, export(base_records()))
    assert rc == 0, err
    t = rep["types"]
    sums_hold(rep)
    assert t["user"] == {"in_file": 5, "imported": 4, "unchanged": 0, "skipped": {"test_account": 1},
                         "linked_existing": 0}
    assert t["fleet"] == {"in_file": 3, "imported": 1, "unchanged": 0,
                          "skipped": {"deleted_fleet": 1, "owner_not_imported": 1}}
    assert t["fleet_member"] == {"in_file": 4, "imported": 3, "unchanged": 0, "skipped": {"fleet_not_imported": 1}}
    assert t["device"] == {"in_file": 5, "imported": 4, "unchanged": 0, "skipped": {"fleet_not_imported": 1}}
    assert t["unassigned_device"] == {"in_file": 1, "imported": 0, "unchanged": 0, "skipped": {"no_fleet": 1}}
    assert t["device_assignment"] == {"in_file": 9, "imported": 3, "unchanged": 0, "skipped": {
        "device_not_companion": 2, "no_user": 1, "device_not_imported": 1, "user_not_imported": 1,
        "user_not_in_fleet": 1}}
    assert q(path, "SELECT count(*) FROM identity_accounts") == [(4,)]
    # The accounts sign in by magic link: active, no invitation made, the administrator flag kept.
    assert q(path, "SELECT address, state, instance_admin, created_at FROM identity_accounts ORDER BY created_at") == [
        ("olga@example.org", "active", 1, 1001), ("alice@example.org", "active", 0, 1002),
        ("bob@example.org", "active", 0, 1003), ("carol@example.org", "active", 0, 1005)]
    assert q(path, "SELECT count(*) FROM identity_login_requests") == [(0,)]
    assert q(path, "SELECT name, created_at FROM devices_fleets") == [("north", 2001)]
    assert q(path, "SELECT role, count(*) FROM devices_fleet_roles GROUP BY role") == [("member", 2), ("owner", 1)]
    assert q(path, "SELECT label, role, lifecycle FROM devices_devices ORDER BY label") == [
        ("handheld", "companion", "active"), ("mystery", "unknown", "active"), ("roof", "repeater", "active"),
        ("spare", "companion", "revoked")]
    # The history is kept: bob's ended one, alice's live ones (one on the device that was revoked).
    assert q(path, "SELECT a.started_at, a.ended_at, a.end_reason, a.started_by FROM devices_assignments a "
                   "ORDER BY a.started_at, a.ended_at") == [
        (100, 200, "unassigned", q(path, "SELECT account_id FROM identity_accounts WHERE address = ?",
                                   "olga@example.org")[0][0]), (300, None, None, q(
            path, "SELECT account_id FROM identity_accounts WHERE address = ?", "olga@example.org")[0][0]),
        (300, None, None, q(path, "SELECT account_id FROM identity_accounts WHERE address = ?",
                            "olga@example.org")[0][0])]
    # Every imported row has its audit entry.
    assert q(path, "SELECT count(*) FROM identity_audit WHERE action = 'account_imported'") == [(4,)]
    actions = [a for (a,) in q(path, "SELECT action FROM devices_audit ORDER BY seq")]
    assert actions.count("fleet_created") == 1 and actions.count("fleet_role_granted") == 2
    assert actions.count("device_registered") == 4 and actions.count("device_assigned") == 3
    assert actions.count("device_unassigned") == 1
    assert q(path, "SELECT DISTINCT actor FROM devices_audit WHERE action IN ('fleet_created', 'device_registered')") \
        == [("backend import",)]
    summary = json.loads(q(path, "SELECT detail FROM identity_audit WHERE action = 'backend_import'")[0][0])
    assert summary["schema"]["fingerprint"] == "cd" * 32 and summary["imported"]["user"] == 4
    assert q(path, "SELECT count(*) FROM operations_import_map") == [(4 + 1 + 3 + 4 + 3,)]
    assert main(["--config", cfg, "check"]) == 0


def test_a_second_run_changes_nothing(cfg, path, tmp_path, capsys):
    data = export(base_records())
    assert run(cfg, capsys, tmp_path, data)[0] == 0
    before = dump(path)
    rc, rep, err = run(cfg, capsys, tmp_path, data)
    assert rc == 0, err
    sums_hold(rep)
    assert dump(path) == before  # every table, row for row: not even an audit entry
    t = rep["types"]
    assert [t[x]["imported"] for x in backend_import.TYPES] == [0] * 6
    assert (t["user"]["unchanged"], t["fleet"]["unchanged"], t["fleet_member"]["unchanged"], t["device"]["unchanged"],
            t["device_assignment"]["unchanged"]) == (4, 1, 3, 4, 3)
    assert t["device_assignment"]["skipped"]["no_user"] == 1  # a skip is the same on every run


def test_a_device_without_a_label_or_fleet_since_is_imported(cfg, path, tmp_path, capsys):
    # The Backend leaves a label null on some devices and fleet_since null on most: neither refuses the file.
    recs = base_records()
    extra = [device(7, 1, None, device_id="gw-7"), device(8, 1, None, device_id=None), device(9, 1, "   ",
                                                                                            device_id=None)]
    for r in extra:
        r["fleet_since"] = None
    rc, rep, err = run(cfg, capsys, tmp_path, export(recs + extra))
    assert rc == 0, err
    sums_hold(rep)
    assert rep["types"]["device"]["imported"] == 7
    assert q(path, "SELECT label FROM devices_devices WHERE label IN ('gw-7', ?) ORDER BY label",
             backend_import.UNNAMED) == [(backend_import.UNNAMED,), (backend_import.UNNAMED,), ("gw-7",)]


def test_a_dry_run_writes_nothing_and_counts_the_same(cfg, path, tmp_path, capsys):
    before = dump(path)
    data = export(base_records())
    rc, dry, _ = run(cfg, capsys, tmp_path, data, "--dry-run")
    assert rc == 0 and dry["dry_run"] is True
    assert dump(path) == before
    rc, real, _ = run(cfg, capsys, tmp_path, data)
    assert rc == 0 and real["dry_run"] is False and real["types"] == dry["types"]


def test_an_existing_account_is_taken_as_it_is(cfg, path, tmp_path, capsys):
    conn = connect(path)
    conn.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, created_at, "
                 "updated_at) VALUES ('acc_x', 'alice@example.org', 'Alice', 0, 'active', 1, 1)")
    conn.close()
    rc, rep, _ = run(cfg, capsys, tmp_path, export(base_records()))
    assert rc == 0 and rep["types"]["user"]["imported"] == 3 and rep["types"]["user"]["linked_existing"] == 1
    sums_hold(rep)
    assert q(path, "SELECT count(*) FROM identity_accounts") == [(4,)]
    assert q(path, "SELECT core_id FROM operations_import_map WHERE source_key = ?", k("users", 2)) == [("acc_x",)]


def test_the_output_never_holds_an_address_or_a_label(cfg, tmp_path, capsys):
    data = export(base_records())
    f = tmp_path / "x.jsonl"
    f.write_bytes(data)
    assert main(["--config", cfg, "import-backend", str(f), "--expect-format", FMT]) == 0
    out, err = capsys.readouterr()
    bad = export(base_records()[:1] + [user(9, "zzsecret-value")] + base_records()[2:])
    f.write_bytes(bad)
    assert main(["--config", cfg, "import-backend", str(f), "--expect-format", FMT]) == 1
    out2, err2 = capsys.readouterr()
    for text in (out, err, out2, err2):
        assert "example.org" not in text and "@" not in text and "zzsecret" not in text
        assert not any(label in text for label in LABELS) and "north" not in text


# -- the file is refused whole -----------------------------------------------------------------------------------

def refused(cfg, path, capsys, tmp_path, data, *, fmt=FMT, lines=()):
    before = dump(path)
    rc, rep, err = run(cfg, capsys, tmp_path, data, fmt=fmt)
    assert rc == 1 and rep is None and "nothing was written" in err
    assert dump(path) == before
    for n, kind in lines:
        assert f"line {n}: {kind}: " in err, err
    return err


def test_a_tampered_count_is_refused(cfg, path, tmp_path, capsys):
    recs = base_records()
    data = export(recs, header={"counts": {"user": 4, "fleet": 3, "fleet_member": 4, "device_assignment": 9,
                                           "device": 5, "unassigned_device": 1}})
    assert "counts differ" in refused(cfg, path, capsys, tmp_path, data, lines=[(1, "header")])
    h = {"records": export(recs) and json.loads(export(recs).split(b"\n")[0])["records"]}
    h["records"]["fleet"]["count"] = 2
    assert "count of fleet" in refused(cfg, path, capsys, tmp_path, export(recs, header=h), lines=[(1, "header")])


def test_a_tampered_sha256_is_refused(cfg, path, tmp_path, capsys):
    recs = base_records()
    recs_h = json.loads(export(recs).split(b"\n")[0])["records"]
    recs_h["device"]["sha256"] = "0" * 64
    err = refused(cfg, path, capsys, tmp_path, export(recs, header={"records": recs_h}), lines=[(1, "header")])
    assert "sha256 of device" in err
    # A line changed after the header was made (same count) is caught by the same hash.
    data = export(recs).replace(b'"name":"north"', b'"name":"nortH"')
    assert "sha256 of fleet" in refused(cfg, path, capsys, tmp_path, data)


def test_a_truncated_file_is_refused(cfg, path, tmp_path, capsys):
    data = export(base_records())
    cut = data[: len(data) - 40]
    err = refused(cfg, path, capsys, tmp_path, cut)
    assert "truncated" in err
    whole_lines = data[: data.rindex(b"\n", 0, len(data) - 1) + 1]  # the last record gone, newline-terminated
    err = refused(cfg, path, capsys, tmp_path, whole_lines)
    assert "counts differ" in err
    assert "the file is empty" in refused(cfg, path, capsys, tmp_path, b"")


def test_a_wrong_format_version_or_schema_block_is_refused(cfg, path, tmp_path, capsys):
    recs = base_records()
    assert "format is not the expected" in refused(cfg, path, capsys, tmp_path, export(recs), fmt="other-export")
    assert "version is not 1" in refused(cfg, path, capsys, tmp_path, export(recs, header={"version": 2}))
    h = json.loads(export(recs).split(b"\n")[0])
    body = export(recs).split(b"\n", 1)[1]
    del h["schema"]
    no_schema = json.dumps(h, sort_keys=True).encode() + b"\n" + body
    assert "schema block" in refused(cfg, path, capsys, tmp_path, no_schema)


def test_a_line_that_is_not_json_is_named(cfg, path, tmp_path, capsys):
    lines = export(base_records()).split(b"\n")
    lines[3] = b"{broken"
    refused(cfg, path, capsys, tmp_path, b"\n".join(lines), lines=[(4, "file")])


def bad_user(r):
    r["email"] = "nobody"


def bad_fleet(r):
    r["name"] = ""


def bad_member(r):
    r["role"] = "boss"


def bad_assignment(r):
    r["device"] = k("gateways", 99)


def bad_device(r):
    r["label"] = "x" * 65


def bad_unassigned(r):
    r["role"] = "toaster"


@pytest.mark.parametrize("rtype,mutate", [("user", bad_user), ("fleet", bad_fleet), ("fleet_member", bad_member),
                                          ("device_assignment", bad_assignment), ("device", bad_device),
                                          ("unassigned_device", bad_unassigned)])
def test_an_invalid_record_of_each_type_refuses_the_file_with_its_line(cfg, path, tmp_path, capsys, rtype, mutate):
    recs = base_records()
    i = next(i for i, r in enumerate(recs) if r["type"] == rtype)
    mutate(recs[i])
    err = refused(cfg, path, capsys, tmp_path, export(recs), lines=[(i + 2, rtype)])
    assert sum(l.startswith("line ") for l in err.splitlines()) == 1  # only the failing line
    assert q(path, "SELECT count(*) FROM identity_accounts") == [(0,)]


def test_every_failing_line_is_listed(cfg, path, tmp_path, capsys):
    recs = base_records()
    bad_user(recs[1])
    bad_fleet(recs[5])
    bad_device(recs[-2])
    err = refused(cfg, path, capsys, tmp_path, export(recs), lines=[(3, "user"), (7, "fleet"), (len(recs), "device")])
    assert "3 failure(s)" in err


def test_duplicates_and_inconsistent_roles_are_refused(cfg, path, tmp_path, capsys):
    recs = base_records()
    recs[1]["email"] = EMAILS[0].upper()  # the same address as user 1, after normalising
    refused(cfg, path, capsys, tmp_path, export(recs), lines=[(3, "user")])
    recs = base_records()
    recs[8]["role"] = "member"  # the fleet's owner as a member
    refused(cfg, path, capsys, tmp_path, export(recs), lines=[(10, "fleet_member")])
    recs = base_records()
    recs.append(copy.deepcopy(recs[1]))  # a source key twice, with another address
    recs[-1]["email"] = "dora@example.org"
    refused(cfg, path, capsys, tmp_path, export(recs), lines=[(len(recs) + 1, "user")])
    recs = base_records()
    recs[13]["active"] = False  # active contradicts revoked_at
    refused(cfg, path, capsys, tmp_path, export(recs), lines=[(15, "device_assignment")])


def test_more_than_five_devices_for_one_user_refuses_the_record_and_the_file(cfg, path, tmp_path, capsys):
    recs = base_records()
    extra = [device(10 + i, 1, f"extra{i}") for i in range(5)] + [assignment(20 + i, 10 + i, 2, 400 + i)
                                                                   for i in range(5)]
    recs += extra  # alice has two live ones from the base records, so the fourth extra one is her sixth
    data = export(recs)
    before = dump(path)
    rc, rep, err = run(cfg, capsys, tmp_path, data)
    assert rc == 1 and rep is None and "nothing was written" in err
    last = len(recs) + 1  # the last two assignments are her sixth and seventh live device; every failure is listed
    for n in (last, last - 1):
        assert f"line {n}: device_assignment: the core refuses it (assignment_limit)" in err
    assert f"line {last - 2}: device_assignment" not in err
    assert dump(path) == before


def test_five_live_devices_for_one_user_are_allowed(cfg, path, tmp_path, capsys):
    recs = base_records()
    recs += [device(10 + i, 1, f"extra{i}") for i in range(3)] + [assignment(20 + i, 10 + i, 2, 400 + i)
                                                                  for i in range(3)]
    rc, rep, err = run(cfg, capsys, tmp_path, export(recs))
    assert rc == 0, err
    assert q(path, "SELECT count(*) FROM devices_assignments WHERE ended_at IS NULL AND account_id = "
                   "(SELECT account_id FROM identity_accounts WHERE address = 'alice@example.org')") == [(5,)]
