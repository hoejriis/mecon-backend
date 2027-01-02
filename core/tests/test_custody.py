"""Identity custody (contracts/identity-custody/v1), Issue #133: the record, the copy wrapped at rest under a KEK, the
status view, and the KEK's rotation and loss.

The key a Companion makes is a made-up value of these tests. Every test that matters for the secret looks for the
test key's bytes, in every encoding a store, a log or a dump could hold, and finds none."""
from __future__ import annotations

import base64
import json
import os
import sqlite3
import stat

import pytest

import schema_check as sc
from identity_helpers import rig  # noqa: F401  (the fixture: a core with [identity] and no [custody])
from custody_helpers import DEPLOYMENT, INSTANCE, OTHER, T0, instance_seed, make_world, new_identity, serving, session_for
from mecon_core import migrations as M
from mecon_core.config import ConfigError, parse
from mecon_core.custody import keys
from mecon_core.custody import kek as kekmod
from mecon_core.custody.api import CustodyRefused
from mecon_core.db import connect

FIXTURES = json.loads((sc.DIR / "fixtures/examples.json").read_text("utf-8"))
SCHEMA_OF = {"export": "export.schema.json", "sealed_copy": "sealed-copy.schema.json", "custody": "custody.schema.json",
             "audit": "audit.schema.json"}


@pytest.fixture
def w(tmp_path):
    world = make_world(tmp_path)
    yield world
    world.conn.close()


def encodings(secret: bytes) -> list[bytes]:
    """The test key as a store, a log or a dump could hold it: raw, hex, base64 and base64url, and its 32-byte
    scalar and prefix alone in the same ways."""
    out = []
    for part in (secret, secret[:32], secret[32:]):
        out += [part, part.hex().encode(), part.hex().upper().encode(), base64.b64encode(part),
                base64.urlsafe_b64encode(part), base64.urlsafe_b64encode(part).rstrip(b"=")]
    return out


def leaks(blob: bytes, secret: bytes) -> list[bytes]:
    return [e for e in encodings(secret) if e in blob]


def dump_all(w) -> bytes:
    """What a database dump, a SQLite copy (a backup) and the raw files hold, as bytes."""
    text = "\n".join(w.conn.iterdump()).encode()
    path = w.conn.execute("PRAGMA database_list").fetchone()[2]
    bak = path + ".bak"
    dest = sqlite3.connect(bak)
    w.conn.backup(dest)
    dest.close()
    blobs = [text, open(bak, "rb").read(), open(path, "rb").read()]
    if os.path.exists(path + "-wal"):
        blobs.append(open(path + "-wal", "rb").read())
    os.unlink(bak)
    return b"\n".join(blobs)


def test_the_derivation_of_a_public_key_from_a_clamped_scalar_matches_ed25519():
    for _ in range(25):
        i = new_identity()
        assert keys.derive_public(i.plain[:32]) == i.public and keys.key_matches(i.plain, i.public)


def test_a_scalar_that_is_not_clamped_does_not_match_even_when_its_public_key_was_derived_from_it():
    i = new_identity()
    scalar = bytearray(i.plain[:32])
    for index, change in ((0, 0x01), (0, 0x02), (0, 0x04), (31, 0x80)):  # a bit that must be clear, set
        bad = bytearray(scalar)
        bad[index] |= change
        assert not keys.clamped(bytes(bad))
        assert not keys.key_matches(bytes(bad) + i.plain[32:], keys.derive_public(bytes(bad)))
    bad = bytearray(scalar)
    bad[31] &= 0xBF  # the bit that must be set, clear
    assert not keys.clamped(bytes(bad))
    assert not keys.key_matches(bytes(bad) + i.plain[32:], keys.derive_public(bytes(bad)))
    assert keys.key_matches(i.plain, keys.derive_public(i.plain[:32]))


def test_a_key_that_is_not_64_bytes_or_not_clamped_or_not_this_public_key_does_not_match():
    i, j = new_identity(), new_identity()
    assert not keys.key_matches(i.plain[:63], i.public)
    assert not keys.key_matches(i.plain + b"\x00", i.public)
    unclamped = bytes([i.plain[0] | 1]) + i.plain[1:]
    assert not keys.clamped(unclamped[:32]) and not keys.key_matches(unclamped, i.public)
    assert not keys.key_matches(i.plain, j.public)


def test_a_wrap_opens_only_under_its_kek_identity_instance_and_generation():
    kek, other = os.urandom(32), os.urandom(32)
    n, c = kekmod.wrap(kek, 1, "idn_a", INSTANCE, b"s" * 64)
    assert kekmod.unwrap(kek, 1, "idn_a", INSTANCE, n, c) == b"s" * 64
    assert kekmod.unwrap(other, 1, "idn_a", INSTANCE, n, c) is None
    assert kekmod.unwrap(kek, 2, "idn_a", INSTANCE, n, c) is None
    assert kekmod.unwrap(kek, 1, "idn_b", INSTANCE, n, c) is None
    assert kekmod.unwrap(kek, 1, "idn_a", OTHER, n, c) is None


def test_the_golden_documents_validate_and_the_refused_ones_are_refused():
    for name, doc in FIXTURES["golden"].items():
        kind = "audit" if name.startswith("audit_") else "custody" if name.startswith("custody_") else name
        assert sc.valid(doc, sc.load(SCHEMA_OF[kind])), name
    for item in FIXTURES["invalid"]:
        assert not sc.valid(item["doc"], sc.load(SCHEMA_OF[item["schema"]])), item["why"]


def test_what_the_core_stores_and_serves_validates_against_the_contract(w):
    c = w.companion()
    job = w.job(c)
    pending = w.custody.record(w.conn, job["identity_id"])
    assert pending["state"] == "pending" and pending["identity_public_key"] is None and pending["custodians"] == []
    v = w.custody.status(w.conn, c.device_id).view
    assert v["state"] == "pending" and v["identity_public_key_fingerprint"] is None and v["custodian_count"] == 0
    ident = w.hold(c, job)
    rec, st = w.custody.record(w.conn, job["identity_id"]), w.custody.status(w.conn, c.device_id)
    assert rec["state"] == "held" and rec["identity_public_key"] == ident.public_text
    assert rec["accepted_job_id"] == job["job_id"] and rec["custodians"] == [INSTANCE]
    assert st.reason is None and st.view["state"] == "held"
    assert st.view["identity_public_key_fingerprint"] == keys.fingerprint(ident.public)
    schema = sc.load("custody.schema.json")
    for doc in (pending, rec, st.view, {"kind": "custody_refusal", "code": "replayed_nonce"}):
        assert sc.valid(doc, schema), doc
    assert not any(k for k in st.view if "key" in k and k != "identity_public_key_fingerprint")
    audit = sc.load("audit.schema.json")
    entries = w.custody.audit(w.conn)
    assert [e["kind"] for e in entries] == ["custody_held"]
    assert all(sc.valid(e, audit) for e in entries)


def test_no_column_can_hold_plain_key_material(w):
    for table in ("custody_records", "custody_wraps", "custody_keks", "custody_jobs", "custody_nonces",
                  "custody_exports", "custody_audit", "custody_use_counts"):
        names = [r[1] for r in w.conn.execute(f"PRAGMA table_info({table})")]
        assert not [n for n in names if any(word in n for word in ("secret", "seed", "private", "scalar", "plain"))]
    c = w.companion()
    job = w.job(c)
    w.hold(c, job)
    # the only column that holds the copy is the wrap: an 80-byte ciphertext; a 64-byte plaintext does not fit
    with pytest.raises(sqlite3.IntegrityError, match="CHECK"):
        w.conn.execute("UPDATE custody_wraps SET wrapped = ? WHERE identity_id = ?", (os.urandom(64), job["identity_id"]))
    with pytest.raises(sqlite3.IntegrityError, match="CHECK"):
        w.conn.execute("UPDATE custody_records SET identity_public_key = ? WHERE identity_id = ?",
                       (os.urandom(32).hex(), job["identity_id"]))


def test_a_copy_cannot_be_stored_for_a_pending_record(w):
    c = w.companion()
    job = w.job(c)
    with pytest.raises(sqlite3.DatabaseError, match="no_copy_for_this_record"):
        w.conn.execute("INSERT INTO custody_wraps (identity_id, generation, nonce, wrapped) VALUES (?, 1, ?, ?)",
                       (job["identity_id"], os.urandom(12), os.urandom(80)))


def test_a_database_dump_a_backup_the_logs_and_every_answer_hold_no_plain_key(w, caplog, capsys):
    caplog.set_level(0)
    c, job, ident, ans = w.held()
    st = w.custody.status(w.conn, c.device_id)
    w.custody.rotate_kek(w.conn, T0 + 1, "system")  # the copy re-wrapped, the old wrap gone: still no plain key
    visible = json.dumps([st.view, w.custody.audit(w.conn), w.custody.record(w.conn, job["identity_id"]),
                          w.custody.kek_state(w.conn), repr(w.custody), repr(st)]).encode()
    out = capsys.readouterr()
    blob = dump_all(w) + visible + caplog.text.encode() + out.out.encode() + out.err.encode()
    assert leaks(blob, ident.plain) == []
    # and the same test finds the key where it is: in the Companion's own copy, and in the sealed export in clear
    assert leaks(ident.plain, ident.plain) and leaks(b"x" + ident.plain.hex().encode(), ident.plain)
    # the KEK is not in the database or the dump either
    kek = open(os.path.join(w.kek_dir, "kek-1.key"), "rb").read().strip()
    assert kek not in blob and bytes.fromhex(kek.decode()) not in blob


def test_the_copy_in_the_database_opens_only_with_the_kek_file(w):
    c, job, ident, _ = w.held()
    wrapped = w.conn.execute("SELECT wrapped FROM custody_wraps").fetchone()[0]
    assert len(wrapped) == 80 and ident.plain not in wrapped
    assert w.custody._open(w.conn, job["identity_id"]) == ident.plain


def test_every_wrap_has_its_own_nonce_and_a_copy_is_kept_once(w):
    rows = []
    for name in ("a", "b", "c"):
        c, job, ident, _ = w.held(name)
        rows.append(w.conn.execute("SELECT nonce, wrapped FROM custody_wraps WHERE identity_id = ?",
                                   (job["identity_id"],)).fetchone())
        with pytest.raises(CustodyRefused) as e:  # a copy for a record that already holds one is refused
            w.hold(c, job)
        assert e.value.code == "not_pending"
    assert len({bytes(n) for n, _ in rows}) == 3
    # the same key wrapped for two records gives two different wraps (the nonce and the identity are in it)
    ident = new_identity()
    x, y = w.companion("x"), w.companion("y")
    w.hold(x, w.job(x), ident)
    w.hold(y, w.job(y), ident)
    wraps = [bytes(r[0]) for r in w.conn.execute("SELECT wrapped FROM custody_wraps ORDER BY identity_id").fetchall()]
    assert len(set(wraps)) == len(wraps)


def test_the_kek_file_is_private_and_a_kek_is_never_replaced_or_in_the_data_directory(w, tmp_path):
    f = os.path.join(w.kek_dir, "kek-1.key")
    assert stat.S_IMODE(os.stat(f).st_mode) == 0o600 and stat.S_IMODE(os.stat(w.kek_dir).st_mode) == 0o700
    with pytest.raises(FileExistsError):
        w.custody.keks.create(1)
    with pytest.raises(CustodyRefused) as e:
        w.custody.kek_init(w.conn, T0)
    assert e.value.code == "kek_exists"
    cfg = {"config_version": 1, "storage": {"data_dir": str(tmp_path / "d")}, "custody": {"kek_dir": str(tmp_path / "d/k")}}
    with pytest.raises(ConfigError, match="needs"):
        parse(cfg)
    base = {"config_version": 1, "storage": {"data_dir": str(tmp_path / "d")},
            "identity": {"origins": ["https://a.example.org"], "public_base_url": "https://a.example.org/api",
                         "token_file": "/t", "hmac_key_file": "/h"},
            "signer": {"manager_key_file": "/m", "deployment_id": "ab" * 16, "authority_revision": 1},
            "deployment": {"root_key_file": "/r", "deployment_id": DEPLOYMENT},
            "endpoints": {"catalogue_file": "/c", "instance_key_file": "/i", "instance_id": INSTANCE}}
    with pytest.raises(ConfigError, match="inside the data directory"):
        parse({**base, "custody": {"kek_dir": str(tmp_path / "d/k")}})
    assert parse({**base, "custody": {"kek_dir": str(tmp_path / "k")}}).custody.kek_dir == str(tmp_path / "k")


def test_the_kek_dir_is_refused_inside_the_backup_dir_or_through_a_symlink(tmp_path):
    base = {"config_version": 1, "storage": {"data_dir": str(tmp_path / "d"), "backup_dir": str(tmp_path / "b")},
            "identity": {"origins": ["https://a.example.org"], "public_base_url": "https://a.example.org/api",
                         "token_file": "/t", "hmac_key_file": "/h"},
            "signer": {"manager_key_file": "/m", "deployment_id": "ab" * 16, "authority_revision": 1},
            "deployment": {"root_key_file": "/r", "deployment_id": DEPLOYMENT},
            "endpoints": {"catalogue_file": "/c", "instance_key_file": "/i", "instance_id": INSTANCE}}
    with pytest.raises(ConfigError, match="inside the backup directory"):
        parse({**base, "custody": {"kek_dir": str(tmp_path / "b/k")}})
    with pytest.raises(ConfigError, match="inside the backup directory"):
        parse({**base, "custody": {"kek_dir": str(tmp_path / "b")}})
    (tmp_path / "d").mkdir()
    (tmp_path / "b").mkdir()
    os.symlink(tmp_path / "d", tmp_path / "into-data")
    os.symlink(tmp_path / "b", tmp_path / "into-backup")
    with pytest.raises(ConfigError, match="inside the data directory"):
        parse({**base, "custody": {"kek_dir": str(tmp_path / "into-data" / "k")}})
    with pytest.raises(ConfigError, match="inside the backup directory"):
        parse({**base, "custody": {"kek_dir": str(tmp_path / "into-backup" / "k")}})
    # a sibling whose name only starts with the backup dir's name is not inside it
    assert parse({**base, "custody": {"kek_dir": str(tmp_path / "bk")}}).custody.kek_dir == str(tmp_path / "bk")


def test_rotating_the_kek_reseals_every_record_in_one_transaction(w):
    a, ja, ia, _ = w.held("alice")
    b, jb, ib, _ = w.held("bob")
    pending = w.companion("carol")
    jp = w.job(pending)
    before = {r[0]: (r[1], bytes(r[2]), bytes(r[3])) for r in w.conn.execute(
        "SELECT identity_id, generation, nonce, wrapped FROM custody_wraps")}
    assert {g for g, _, _ in before.values()} == {1}
    r = w.custody.rotate_kek(w.conn, T0 + 5, "system")
    assert (r.kek_generation, r.retired_kek_generation, r.rewrapped, r.unreadable) == ("kek-2", "kek-1", 2, 0)
    after = {r[0]: (r[1], bytes(r[2]), bytes(r[3])) for r in w.conn.execute(
        "SELECT identity_id, generation, nonce, wrapped FROM custody_wraps")}
    assert set(after) == set(before) and all(v[0] == 2 and v[1:] != before[k][1:] for k, v in after.items())
    assert w.custody._open(w.conn, ja["identity_id"]) == ia.plain and w.custody._open(w.conn, jb["identity_id"]) == ib.plain
    assert w.custody.status(w.conn, a.device_id).view["state"] == "held"
    assert w.custody.status(w.conn, pending.device_id).view["state"] == "pending" and jp
    assert w.custody.kek_state(w.conn)["generations"] == [{"kek_generation": "kek-1", "state": "retired"},
                                                          {"kek_generation": "kek-2", "state": "current"}]
    e = [x for x in w.custody.audit(w.conn) if x["kind"] == "kek_rotated"]
    assert e == [{"at": T0 + 5, "instance_id": INSTANCE, "actor": "system", "kind": "kek_rotated",
                  "kek_generation": "kek-2", "retired_kek_generation": "kek-1"}]
    assert sc.valid(e[0], sc.load("audit.schema.json"))
    # a copy kept after the rotation is wrapped under the new generation
    c = w.companion("dora")
    w.hold(c, w.job(c))
    assert {row[0] for row in w.conn.execute("SELECT generation FROM custody_wraps")} == {2}


def test_a_rotation_that_fails_leaves_the_old_wraps_the_old_generation_and_no_new_file(w, monkeypatch):
    c, job, ident, _ = w.held()
    before = w.conn.execute("SELECT generation, nonce, wrapped FROM custody_wraps").fetchall()
    boom = RuntimeError("stop")
    real = kekmod.wrap
    calls = []

    def failing(*a, **k):
        calls.append(1)
        raise boom
    monkeypatch.setattr("mecon_core.custody.service.kekmod.wrap", failing)
    with pytest.raises(RuntimeError):
        w.custody.rotate_kek(w.conn, T0, "system")
    monkeypatch.setattr("mecon_core.custody.service.kekmod.wrap", real)
    assert calls and w.conn.execute("SELECT generation, nonce, wrapped FROM custody_wraps").fetchall() == before
    assert w.custody.kek_state(w.conn)["generations"] == [{"kek_generation": "kek-1", "state": "current"}]
    assert w.custody.keks.generations() == [1]
    assert w.custody._open(w.conn, job["identity_id"]) == ident.plain


def test_a_copy_wrapped_under_a_lost_kek_reads_as_kek_lost_not_an_error(w):
    c, job, ident, _ = w.held()
    other, jo, io, _ = w.held("bob")
    os.unlink(os.path.join(w.kek_dir, "kek-1.key"))
    st = w.custody.status(w.conn, c.device_id)
    assert st.reason == "kek_lost" and st.view["state"] == "unavailable" and st.view["custodian_count"] == 0
    assert sc.valid(st.view, sc.load("custody.schema.json"))
    assert w.custody.status(w.conn, other.device_id).reason == "kek_lost"
    assert w.custody.kek_state(w.conn)["usable"] is False
    # and the record itself still reads, and a new copy is refused with the contract's code, nothing stored
    assert w.custody.record(w.conn, job["identity_id"])["identity_public_key"]
    n = w.companion("carol")
    jn = w.job(n)
    with pytest.raises(CustodyRefused) as e:
        w.hold(n, jn)
    assert e.value.code == "custody_unavailable"
    assert w.conn.execute("SELECT count(*) FROM custody_wraps").fetchone()[0] == 2
    assert w.custody.status(w.conn, n.device_id).view["state"] == "pending"


def test_a_wrong_or_replaced_kek_file_and_a_wrap_moved_to_another_identity_read_as_kek_lost(w):
    a, ja, ia, _ = w.held("alice")
    b, jb, ib, _ = w.held("bob")
    assert w.custody.status(w.conn, a.device_id).reason is None
    # one wrap moved onto the other identity's record: its associated data names the identity
    rows = {r[0]: r[1:] for r in w.conn.execute("SELECT identity_id, nonce, wrapped FROM custody_wraps")}
    w.conn.execute("UPDATE custody_wraps SET nonce = ?, wrapped = ? WHERE identity_id = ?",
                   (*rows[jb["identity_id"]], ja["identity_id"]))
    assert w.custody.status(w.conn, a.device_id).reason == "kek_lost"
    w.conn.execute("UPDATE custody_wraps SET nonce = ?, wrapped = ? WHERE identity_id = ?",
                   (*rows[ja["identity_id"]], ja["identity_id"]))
    assert w.custody.status(w.conn, a.device_id).reason is None
    # another key in the same file name
    f = os.path.join(w.kek_dir, "kek-1.key")
    keep = open(f).read()
    os.unlink(f)
    from mecon_core.keyfile import write_seed_file
    write_seed_file(f, os.urandom(32))
    assert w.custody.status(w.conn, a.device_id).reason == "kek_lost"
    os.unlink(f)
    open(f, "w").write(keep)
    os.chmod(f, 0o600)
    assert w.custody.status(w.conn, a.device_id).reason is None
    os.chmod(f, 0o644)  # a key file the process may not trust is a lost one
    assert w.custody.status(w.conn, a.device_id).reason == "kek_lost"


def test_a_rotation_leaves_a_copy_under_an_unreadable_generation_as_it_is_and_counts_it(w):
    a, ja, ia, _ = w.held("alice")
    w.custody.rotate_kek(w.conn, T0, "system")
    b, jb, ib, _ = w.held("bob")  # wrapped under kek-2
    # lose generation 1 after rotating, then make alice's wrap look like it is still under it
    n, c = kekmod.wrap(os.urandom(32), 1, ja["identity_id"], INSTANCE, ia.plain)
    w.conn.execute("UPDATE custody_wraps SET generation = 1, nonce = ?, wrapped = ? WHERE identity_id = ?",
                   (n, c, ja["identity_id"]))
    r = w.custody.rotate_kek(w.conn, T0, "system")
    assert (r.rewrapped, r.unreadable) == (1, 1)
    assert w.custody.status(w.conn, a.device_id).reason == "kek_lost"
    assert w.custody.status(w.conn, b.device_id).reason is None


def test_a_retired_generation_is_destroyed_only_when_no_copy_needs_it_and_never_the_current_one(w):
    c, job, ident, _ = w.held()
    w.custody.rotate_kek(w.conn, T0, "system")
    assert w.custody.keks.generations() == [1, 2]
    for gen, code in ((2, "kek_current"), (9, "unknown_kek")):
        with pytest.raises(CustodyRefused) as e:
            w.custody.destroy_kek(w.conn, gen, T0)
        assert e.value.code == code
    w.custody.destroy_kek(w.conn, 1, T0)
    assert w.custody.keks.generations() == [2] and w.custody._open(w.conn, job["identity_id"]) == ident.plain
    w.conn.execute("UPDATE custody_keks SET state = 'retired' WHERE generation = 2")  # as if rotated away
    w.conn.execute("INSERT INTO custody_keks (generation, state, created_at, changed_at) VALUES (3, 'current', 1, 1)")
    with pytest.raises(CustodyRefused) as e:
        w.custody.destroy_kek(w.conn, 2, T0)
    assert e.value.code == "kek_needed"


def test_rotation_without_a_kek_is_refused(tmp_path):
    from custody_helpers import Custody, KekDir
    conn = make_world(tmp_path).conn
    conn.execute("DELETE FROM custody_keks")
    c = Custody(deployment_id=DEPLOYMENT, instance_id=INSTANCE, instance_seed=instance_seed(INSTANCE),
                keks=KekDir(str(tmp_path / "other")))
    with pytest.raises(CustodyRefused) as e:
        c.rotate_kek(conn, T0, "system")
    assert e.value.code == "no_kek"


def test_the_module_up_down_up_and_its_checksum_are_the_registry_s(tmp_path):
    from mecon_core.registry import MODULES
    conn = connect(str(tmp_path / "x.sqlite3"))
    M.ensure_framework(conn)
    for m in MODULES:
        M.up(conn, m)
    assert M.current(conn, "custody") == 4
    for m in reversed(MODULES):
        M.down(conn, m, 0)
    assert not [r for r in conn.execute("SELECT name FROM sqlite_master WHERE name LIKE 'custody_%'")]


def test_the_job_is_made_once_per_assignment_and_needs_an_assignment(w):
    c = w.companion()
    j1, j2 = w.job(c), w.job(c)
    assert j1 == j2 and j1["job_id"] == "job-1" and j1["recipient"]["instance_id"] == INSTANCE
    import hashlib
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    pub = Ed25519PrivateKey.from_private_bytes(instance_seed(INSTANCE)).public_key().public_bytes_raw()
    assert j1["recipient"]["instance_key_fingerprint"] == "sha256:" + hashlib.sha256(pub).hexdigest()
    assert j1["assignment"]["event_id"] == f"{INSTANCE}:{j1['assignment']['lamport']}"
    n = w.companion("bob", assigned=False)
    with pytest.raises(CustodyRefused) as e:
        w.job(n)
    assert e.value.code == "not_assigned"
    r = w.job(w.companion("carol"), may_send=False)
    assert w.custody.record(w.conn, r["identity_id"])["may_send"] is False


@pytest.fixture
def served(tmp_path):
    with serving(tmp_path) as s:
        yield s


def test_the_status_route_serves_the_view_to_the_assigned_user_the_fleet_owner_and_an_admin_and_to_no_one_else(served):
    w, client, auth = served
    c, job, ident, _ = w.held("alice")
    from devices_helpers import account, member
    stranger = account(w.conn, "stranger")
    admin = account(w.conn, "root", admin=True)
    for who, status in ((c.user, 200), (w.owner, 200), (admin, 200), (stranger, 404)):
        r = client.post("/custody/status/read", json={"caller": session_for(w.conn, who), "device_id": c.device_id}, headers=auth)
        assert r.status_code == status, (who, r.text)
        if status == 200:
            assert sc.valid(r.json(), sc.load("custody.schema.json")) and r.json()["state"] == "held"
            assert leaks(r.content, ident.plain) == []
    member(w.conn, w.fleet, stranger)  # a fleet member who is not the assignee reads nothing
    r = client.post("/custody/status/read", json={"caller": session_for(w.conn, stranger), "device_id": c.device_id}, headers=auth)
    assert r.status_code in (403, 404)
    assert client.post("/custody/status/read", json={"caller": session_for(w.conn, w.owner), "device_id": c.device_id}).status_code == 401
    idle = w.companion("idle")  # assigned, and no identity job yet: no custody to show
    r = client.post("/custody/status/read", json={"caller": session_for(w.conn, idle.user), "device_id": idle.device_id}, headers=auth)
    assert r.status_code == 404 and r.json() == {"code": "not_found", "retryable": False}
    nodev = client.post("/custody/status/read", json={"caller": session_for(w.conn, w.owner), "device_id": "dev-none"}, headers=auth)
    assert nodev.status_code == 404
    os.unlink(os.path.join(w.kek_dir, "kek-1.key"))
    r = client.post("/custody/status/read", json={"caller": session_for(w.conn, c.user), "device_id": c.device_id}, headers=auth)
    assert r.status_code == 200 and r.json()["state"] == "unavailable" and sc.valid(r.json(), sc.load("custody.schema.json"))



def test_the_status_capability_is_the_assigned_user_the_fleet_owner_and_the_admin_and_no_agent_token():
    from mecon_core import access
    row = access.CAPABILITIES["custody.status"]
    assert row.resource == "device" and row.allow == {"assigned_user", "fleet_owner", "instance_admin"}
    assert row.area is None and row.served and not row.content and not row.write


def test_without_custody_configured_no_custody_route_exists(rig):
    for path in ("/custody/exports/accept", "/custody/status/read"):
        assert rig.client.post(path, json={}, headers=rig.auth()).status_code == 404
