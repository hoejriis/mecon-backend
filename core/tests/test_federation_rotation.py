"""Revocation, the next authority set and root rotation (Issue #512, the core's half): the next set from a member list
and the revocation register, the refusals ``manager_id_collision`` and ``key_in_use``, the newest 16 revoked, the old
root's ``MECON-DAKROT-v1`` statement and the new root's set (against the firmware's public vectors), all-or-nothing
rotation, the 8-statement window, the update request with statements, the backup after a rotation and the two
operator commands. Every key is the firmware's public test key (valid nowhere) or generated in a test's temporary
directory; no seed is printed."""
from __future__ import annotations

import base64
import dataclasses
import json
import os
import sqlite3
import stat
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from discovery_world import seed
from federation_helpers import PASSPHRASE, World
from mecon_core import cli
from mecon_core.app import build_authority, build_discovery
from mecon_core.config import EndpointsConfig
from mecon_core.db import connect, statements, transaction
from mecon_core.errors import StartRefused
from mecon_core.federation import api as F
from mecon_core.federation import authority as AU
from mecon_core.federation import discovery as D
from mecon_core.federation import recovery as R
from mecon_core.federation import rotation as RT
from mecon_core.keyfile import write_seed_file
from mecon_core.service import Core

VECTORS = json.loads((Path(__file__).parent / "fixtures" / "deployment_authority_public_v1.json").read_text())
KEYS = VECTORS["keys"]
FW_ID = VECTORS["deployment_id"]
DEP = "dep_" + FW_ID
T0 = 1790000000
INSTANCE_A, INSTANCE_B = KEYS["instance a"]["public_key"], KEYS["instance b"]["public_key"]


def seed_of(label: str) -> bytes:
    return bytes.fromhex(KEYS[label]["seed_hex"])


def new_key() -> str:
    return Ed25519PrivateKey.generate().public_key().public_bytes_raw().hex()


class Rig:
    """A federation database with the Deployment of the firmware's vectors, its first set held (the vector's rev 1),
    and a root key file holding the vector's epoch-1 DAK."""

    def __init__(self, tmp: Path, monkeypatch=None) -> None:
        if monkeypatch is not None:
            # the firmware's vectors derive their instance ids from labels, not as the contract's SHA-256 of the key
            real = AU.instance_id_of
            ids = {INSTANCE_A: VECTORS["instance_ids"]["a"], INSTANCE_B: VECTORS["instance_ids"]["b"]}
            monkeypatch.setattr(AU, "instance_id_of", lambda k: ids.get(k) or real(k))
            monkeypatch.setattr(RT, "instance_id_of", lambda k: ids.get(k) or real(k))
        self.dir = tmp / "keys"
        self.dir.mkdir(mode=0o700)
        self.file = str(self.dir / "root_key")
        write_seed_file(self.file, seed_of("dak epoch 1"))
        self.c = sqlite3.connect(str(tmp / "fed.db"), isolation_level=None)
        self.c.row_factory = sqlite3.Row
        for step in F.MODULE.steps:
            for stmt in statements(step.up):
                self.c.execute(stmt)
        self.root = F.RootKey(seed_of("dak epoch 1"))
        with transaction(self.c):
            F.record_deployment(self.c, DEP, "11" * 32, self.root.public_key, T0)
            F.ensure_first_set(self.c, self.root, DEP, INSTANCE_A, 1, T0)

    def current(self) -> F.RootKey:
        return F.load_root_key(self.file)

    def rotate(self, now: int, **kw) -> F.HeldSet:
        return F.rotate_root(self.c, self.current(), self.file, now, **kw)

    def doc(self) -> dict:
        return json.loads(F.held_set(self.c).authority_set)

    def count(self, table: str) -> int:
        return self.c.execute(f"SELECT count(*) FROM {table}").fetchone()[0]


@pytest.fixture
def rig(tmp_path) -> Rig:
    return Rig(tmp_path)


@pytest.fixture
def vrig(tmp_path, monkeypatch) -> Rig:
    """A rig whose members carry the vectors' own instance ids."""
    return Rig(tmp_path, monkeypatch)


def sig_ok(public_hex: str, domain: bytes, text: str, sig: str) -> bool:
    try:
        Ed25519PublicKey.from_public_bytes(bytes.fromhex(public_hex)).verify(
            base64.b64decode(sig, validate=True), domain + b"\x00" + text.encode())
        return True
    except Exception:  # noqa: BLE001
        return False


# ---- 1. the firmware's vectors: the statement and the sets, byte for byte -------------------------------------------

def test_the_vectors_first_set_the_rotation_statement_and_the_second_set_byte_for_byte(vrig):
    rig = vrig
    v1, rot, v2 = VECTORS["authority_set_rev1"], VECTORS["rotation_1_to_2"], VECTORS["authority_set_rev2"]
    held = F.held_set(rig.c)
    assert (held.authority_set, held.authority_set_sig) == (v1["authority_set"], v1["sig"])
    out = rig.rotate(1790001000, members=[INSTANCE_A, INSTANCE_B], new_seed=seed_of("dak epoch 2"),
                     set_time=1790001001)
    row = rig.c.execute("SELECT * FROM federation_root_chain").fetchone()
    text = bytes(row["statement"]).decode()
    assert text == rot["rotation"]
    assert F.verify_rotation(KEYS["dak epoch 1"]["public_key"], text, row["signature"])
    assert (b"MECON-DAKROT-v1\x00" + text.encode()).hex() == rot["signed_bytes_hex"]
    assert row["signature"] == rot["sig"]
    assert (row["epoch"], row["old_public_key"], row["new_public_key"]) == (
        2, KEYS["dak epoch 1"]["public_key"], KEYS["dak epoch 2"]["public_key"])
    assert (out.authority_set, out.authority_set_sig) == (v2["authority_set"], v2["sig"])
    assert out.authority_epoch == 2 and out.dak == KEYS["dak epoch 2"]["public_key"]
    assert F.authset_message(out.authority_set).hex() == v2["signed_bytes_hex"]
    assert F.held_set(rig.c).authority_set == v2["authority_set"]


def test_next_set_matches_the_vector_when_the_root_did_not_move(vrig):
    rig = vrig
    held = F.next_set(rig.c, rig.root, [INSTANCE_A, INSTANCE_B], 1790001001)
    doc = json.loads(held.authority_set)
    assert (doc["authority_revision"], doc["authority_epoch"]) == (2, 1)
    assert doc["members"] == [{"instance_id": VECTORS["instance_ids"]["a"], "public_key": INSTANCE_A,
                               "admitted_revision": 1},
                              {"instance_id": VECTORS["instance_ids"]["b"], "public_key": INSTANCE_B,
                               "admitted_revision": 2}]
    assert F.verify_set(rig.root.public_key, held.authority_set, held.authority_set_sig)
    assert F.held_set(rig.c).authority_set == held.authority_set


# ---- 2. the refusals ---------------------------------------------------------------------------------------------------

def test_a_member_whose_first_6_bytes_collide_is_refused_and_nothing_is_stored(rig, monkeypatch):
    k1, k2 = new_key(), new_key()
    real = RT.instance_id_of
    forced = {k1: "ab" * 6 + "01" * 10, k2: "ab" * 6 + "02" * 10}
    monkeypatch.setattr(RT, "instance_id_of", lambda k: forced.get(k) or real(k))
    before = F.held_set(rig.c)
    with pytest.raises(F.AuthorityRefused) as e:
        F.next_set(rig.c, rig.root, [INSTANCE_A, k1, k2], T0 + 1)
    assert e.value.code == "manager_id_collision" and e.value.code != "bad_authority_set"
    assert F.held_set(rig.c) == before and rig.count("federation_authority_sets") == 1


def test_a_member_colliding_with_a_revoked_manager_is_refused(rig, monkeypatch):
    k1, k2 = new_key(), new_key()
    real = RT.instance_id_of
    forced = {k1: "cd" * 6 + "01" * 10, k2: "cd" * 6 + "02" * 10}
    monkeypatch.setattr(RT, "instance_id_of", lambda k: forced.get(k) or real(k))
    F.next_set(rig.c, rig.root, [INSTANCE_A, k1], T0 + 1)
    F.revoke_manager(rig.c, rig.root, forced[k1], T0 + 2)
    with pytest.raises(F.AuthorityRefused) as e:
        F.next_set(rig.c, rig.root, [INSTANCE_A, k2], T0 + 3)
    assert e.value.code == "manager_id_collision"
    assert F.held_set(rig.c).authority_revision == 3


def test_a_revoked_key_is_never_admitted_again(rig):
    F.next_set(rig.c, rig.root, [INSTANCE_A, INSTANCE_B], T0 + 1)
    F.revoke_manager(rig.c, rig.root, F.instance_id_of(INSTANCE_B), T0 + 2)
    before = F.held_set(rig.c)
    with pytest.raises(F.AuthorityRefused) as e:
        F.next_set(rig.c, rig.root, [INSTANCE_A, INSTANCE_B], T0 + 3)
    assert e.value.code == "key_in_use"
    assert F.held_set(rig.c) == before


def test_other_limits_stay_and_a_failed_set_stores_nothing(rig):
    with pytest.raises(F.AuthorityRefused) as e:
        F.next_set(rig.c, rig.root, [new_key() for _ in range(9)], T0 + 1)
    assert e.value.code == "bad_authority_set"
    with pytest.raises(F.AuthorityRefused) as e:
        F.next_set(rig.c, rig.root, [], T0 + 1)
    assert e.value.code == "bad_authority_set"
    with pytest.raises(F.AuthorityRefused) as e:
        F.next_set(rig.c, rig.root, [INSTANCE_A, INSTANCE_A], T0 + 1)
    assert e.value.code == "bad_authority_set"
    with pytest.raises(F.AuthorityRefused) as e:
        F.next_set(rig.c, F.RootKey(seed_of("dak epoch 2")), [INSTANCE_A], T0 + 1)
    assert e.value.code == "root_not_held"
    assert rig.count("federation_authority_sets") == 1 and not rig.c.in_transaction


def test_revoking_a_non_member_is_refused_and_the_last_member_cannot_go(rig):
    with pytest.raises(F.AuthorityRefused) as e:
        F.revoke_manager(rig.c, rig.root, "00" * 16, T0 + 1)
    assert e.value.code == "not_a_member"
    with pytest.raises(F.AuthorityRefused) as e:
        F.revoke_manager(rig.c, rig.root, F.instance_id_of(INSTANCE_A), T0 + 1)
    assert e.value.code == "bad_authority_set"
    assert rig.count("federation_revoked") == 0 and rig.count("federation_authority_sets") == 1


# ---- 3. the register ---------------------------------------------------------------------------------------------------

def test_the_set_carries_the_newest_16_revoked_and_the_register_is_kept_whole(rig):
    ids = []
    for i in range(20):
        k = new_key()
        F.next_set(rig.c, rig.root, [INSTANCE_A, k], T0 + 10 * i + 1)
        F.revoke_manager(rig.c, rig.root, F.instance_id_of(k), T0 + 10 * i + 2)
        ids.append(F.instance_id_of(k))
    doc = rig.doc()
    assert doc["revoked"] == ids[-16:] and len(doc["revoked"]) == 16
    reg = F.revocation_register(rig.c)
    assert [r["manager_id"] for r in reg] == ids and len(reg) == 20
    assert [r["revoked_revision"] for r in reg] == [3 + 2 * i for i in range(20)]
    assert reg[0]["revoked_at"] == T0 + 2
    assert doc["authority_revision"] == 41 and [m["public_key"] for m in doc["members"]] == [INSTANCE_A]
    # an id that left the set stays in the register and its key is still never admitted again
    first_key = rig.c.execute("SELECT public_key FROM federation_revoked ORDER BY position LIMIT 1").fetchone()[0]
    with pytest.raises(F.AuthorityRefused) as e:
        F.next_set(rig.c, rig.root, [INSTANCE_A, first_key], T0 + 999)
    assert e.value.code == "key_in_use"


def test_a_member_keeps_its_admitted_revision_and_the_register_cannot_be_edited(rig):
    F.next_set(rig.c, rig.root, [INSTANCE_A, INSTANCE_B], T0 + 1)
    k = new_key()
    F.next_set(rig.c, rig.root, [INSTANCE_A, INSTANCE_B, k], T0 + 2)
    assert [m["admitted_revision"] for m in rig.doc()["members"]] == [1, 2, 3]
    F.revoke_manager(rig.c, rig.root, F.instance_id_of(k), T0 + 3)
    rig.rotate(T0 + 4)
    for sql in ("UPDATE federation_revoked SET revoked_at = 1", "DELETE FROM federation_revoked",
                "UPDATE federation_root_chain SET created_at = 1", "DELETE FROM federation_root_chain"):
        with pytest.raises(sqlite3.DatabaseError):
            rig.c.execute(sql)


# ---- 4. root rotation --------------------------------------------------------------------------------------------------

def test_a_rotation_is_signed_by_the_old_root_and_the_new_root_signs_the_set(rig):
    old_pub = rig.root.public_key
    out = rig.rotate(T0 + 100)
    row = rig.c.execute("SELECT * FROM federation_root_chain").fetchone()
    text = bytes(row["statement"]).decode()
    st = json.loads(text)
    new_pub = F.current_root(rig.c)[1]
    assert new_pub != old_pub and F.current_root(rig.c)[0] == 2
    assert st == {"v": 1, "deployment_id": FW_ID, "from_epoch": 1, "to_epoch": 2, "new_public_key": new_pub,
                  "issued_at": T0 + 100}
    assert st["to_epoch"] == st["from_epoch"] + 1
    assert list(st) == ["v", "deployment_id", "from_epoch", "to_epoch", "new_public_key", "issued_at"]
    assert F.verify_rotation(old_pub, text, row["signature"])
    assert not F.verify_rotation(new_pub, text, row["signature"])
    assert not F.verify_set(old_pub, text, row["signature"])  # not valid as a set either
    assert out.dak == new_pub and out.authority_epoch == 2 and out.authority_revision == 2
    assert F.verify_set(new_pub, out.authority_set, out.authority_set_sig)
    assert not F.verify_set(old_pub, out.authority_set, out.authority_set_sig)
    assert F.held_set(rig.c) == out
    assert [m["public_key"] for m in json.loads(out.authority_set)["members"]] == [INSTANCE_A]


def test_the_root_key_file_holds_the_new_root_with_the_same_custody_and_the_seed_goes_nowhere(rig, caplog):
    old_seed = Path(rig.file).read_text().strip()
    out = rig.rotate(T0 + 100)
    mode = stat.S_IMODE(os.stat(rig.file).st_mode)
    assert mode == 0o600 and not os.path.exists(rig.file + ".new")
    assert rig.current().public_key == out.dak == F.current_root(rig.c)[1]
    new_seed = Path(rig.file).read_text().strip()
    assert new_seed != old_seed and len(new_seed) == 64
    blob = json.dumps(out.__dict__) + caplog.text + repr(rig.current())
    assert new_seed not in blob and old_seed not in blob
    for table in ("federation_roots", "federation_root_chain", "federation_authority_sets"):
        assert new_seed.encode() not in json.dumps([list(map(str, r)) for r in rig.c.execute(f"SELECT * FROM {table}")]
                                                  ).encode()


def test_a_failure_midway_leaves_the_old_root_current_and_stores_nothing(rig, monkeypatch):
    old_seed = Path(rig.file).read_text()
    before = F.held_set(rig.c)

    def boom(self, text):
        raise RuntimeError("signing failed")

    monkeypatch.setattr(F.RootKey, "sign_set", boom)  # the new root signs the set last, after the statement is stored
    with pytest.raises(RuntimeError):
        rig.rotate(T0 + 100)
    monkeypatch.undo()
    assert F.current_root(rig.c) == (1, rig.root.public_key)
    assert rig.count("federation_roots") == 1 and rig.count("federation_root_chain") == 0
    assert F.held_set(rig.c) == before and not rig.c.in_transaction
    assert Path(rig.file).read_text() == old_seed and not os.path.exists(rig.file + ".new")
    assert rig.current().public_key == rig.root.public_key
    rig.rotate(T0 + 101)  # and the next try works
    assert F.current_root(rig.c)[0] == 2


def test_a_set_that_is_refused_during_a_rotation_stores_no_root(rig):
    F.next_set(rig.c, rig.root, [INSTANCE_A, INSTANCE_B], T0 + 1)
    with pytest.raises(F.AuthorityRefused) as e:
        rig.rotate(T0 + 2, members=[INSTANCE_A, new_key(), new_key(), new_key(), new_key(), new_key(), new_key(),
                                    new_key(), new_key()])
    assert e.value.code == "bad_authority_set"
    assert rig.count("federation_root_chain") == 0 and F.current_root(rig.c)[0] == 1
    assert not os.path.exists(rig.file + ".new")


def test_a_pending_new_file_a_reused_root_and_a_full_chain_are_refused(rig):
    Path(rig.file + ".new").write_text("x")
    with pytest.raises(F.AuthorityRefused) as e:
        rig.rotate(T0 + 1)
    assert e.value.code == "rotation_pending" and Path(rig.file + ".new").read_text() == "x"
    os.unlink(rig.file + ".new")
    with pytest.raises(F.AuthorityRefused) as e:
        rig.rotate(T0 + 1, new_seed=seed_of("dak epoch 1"))
    assert e.value.code == "key_in_use" and not os.path.exists(rig.file + ".new")
    for i in range(15):
        rig.rotate(T0 + 10 + i)
    assert F.current_root(rig.c)[0] == F.MAX_CHAIN_EPOCH == 16
    with pytest.raises(F.AuthorityRefused) as e:
        rig.rotate(T0 + 100)
    assert e.value.code == "chain_full" and F.current_root(rig.c)[0] == 16
    assert rig.count("federation_root_chain") == 15


def test_a_root_key_file_that_cannot_be_replaced_is_refused_before_anything_is_written(rig, monkeypatch):
    real = os.path.ismount
    monkeypatch.setattr(os.path, "ismount", lambda p: p == rig.file or real(p))
    with pytest.raises(F.AuthorityRefused) as e:
        rig.rotate(T0 + 1)
    assert e.value.code == "root_file_not_replaceable" and "mount point" in str(e.value)
    assert rig.file not in str(e.value)
    assert rig.count("federation_root_chain") == 0 and F.current_root(rig.c)[0] == 1
    assert not os.path.exists(rig.file + ".new")
    monkeypatch.setattr(os.path, "ismount", real)
    monkeypatch.setattr(os, "access", lambda p, mode: not (p == str(rig.dir) and mode & os.W_OK))
    with pytest.raises(F.AuthorityRefused) as e:
        rig.rotate(T0 + 1)
    assert e.value.code == "root_file_not_replaceable" and "not writable" in str(e.value)
    assert rig.count("federation_root_chain") == 0 and not os.path.exists(rig.file + ".new")


def test_a_stop_between_the_commit_and_the_replace_is_finished_from_the_new_file(rig, monkeypatch):
    old_public = rig.root.public_key
    assert F.pending_root(rig.c, rig.file) is None
    real = RT._replace_root_file
    monkeypatch.setattr(RT, "_replace_root_file", lambda a, b: (_ for _ in ()).throw(OSError("stopped")))
    with pytest.raises(F.AuthorityRefused) as e:
        rig.rotate(T0 + 1)
    assert e.value.code == "root_file_not_replaced" and "finish-rotation" in str(e.value)
    monkeypatch.setattr(RT, "_replace_root_file", real)
    # committed: the stored root is epoch 2, the file still holds epoch 1, the new root waits in .new
    assert F.current_root(rig.c)[0] == 2 and rig.current().public_key == old_public
    assert F.pending_root(rig.c, rig.file) == "current"
    assert "finish-rotation" in F.pending_root_hint("current")
    new_public = F.load_root_key(rig.file + ".new").public_key
    assert F.finish_rotation(rig.c, rig.file) == new_public == F.current_root(rig.c)[1]
    assert rig.current().public_key == new_public and not os.path.exists(rig.file + ".new")
    assert stat.S_IMODE(os.stat(rig.file).st_mode) == 0o600
    with pytest.raises(F.AuthorityRefused) as e:
        F.finish_rotation(rig.c, rig.file)
    assert e.value.code == "no_rotation_pending"


def test_a_new_file_that_is_not_the_stored_root_is_never_moved_into_place(rig):
    STRAY = Ed25519PrivateKey.generate().private_bytes_raw()
    write_seed_file(rig.file + ".new", STRAY)
    assert F.pending_root(rig.c, rig.file) == "not_current"
    with pytest.raises(F.AuthorityRefused) as e:
        F.finish_rotation(rig.c, rig.file)
    assert e.value.code == "pending_root_not_current"
    assert rig.current().public_key == rig.root.public_key
    assert F.load_root_key(rig.file + ".new").public_key == F.RootKey(STRAY).public_key
    os.chmod(rig.file + ".new", 0o644)
    assert F.pending_root(rig.c, rig.file) == "unreadable"
    with pytest.raises(F.AuthorityRefused) as e:
        F.finish_rotation(rig.c, rig.file)
    assert e.value.code == "pending_root_not_current" and rig.current().public_key == rig.root.public_key


def test_only_the_current_root_can_rotate_or_revoke(rig):
    with pytest.raises(F.AuthorityRefused) as e:
        F.rotate_root(rig.c, F.RootKey(seed_of("dak epoch 2")), rig.file, T0 + 1)
    assert e.value.code == "root_not_held" and not os.path.exists(rig.file + ".new")


# ---- 5. the window -----------------------------------------------------------------------------------------------------

def chain_of(rig: Rig, n: int) -> None:
    for i in range(n):
        rig.rotate(T0 + 100 + i)


def test_the_window_gives_0_1_and_8_statements_oldest_first_each_continuing_the_last(rig):
    chain_of(rig, 9)  # epoch 10
    assert F.current_root(rig.c)[0] == 10
    assert F.statements_from(rig.c, 10) == []
    one = F.statements_from(rig.c, 9)
    assert len(one) == 1 and json.loads(one[0]["rotation"])["from_epoch"] == 9
    eight = F.statements_from(rig.c, 2)
    assert len(eight) == 8
    assert [json.loads(s["rotation"])["from_epoch"] for s in eight] == list(range(2, 10))
    for a, b in zip(eight, eight[1:]):
        assert json.loads(a["rotation"])["new_public_key"] == b["from_key"]
    for s in eight:
        assert F.verify_rotation(s["from_key"], s["rotation"], s["sig"])
    assert json.loads(eight[-1]["rotation"])["new_public_key"] == F.current_root(rig.c)[1]


def test_nine_behind_needs_the_cable_and_so_does_a_device_ahead_never_provisioned_or_on_another_key(rig):
    chain_of(rig, 9)
    for epoch in (1, 0, -1, 11, 99, True, None, "2"):
        with pytest.raises(F.AuthorityRefused) as e:
            F.statements_from(rig.c, epoch)
        assert e.value.code == "device_needs_cable", epoch
    e1 = rig.c.execute("SELECT old_public_key FROM federation_root_chain WHERE epoch = 4").fetchone()[0]
    assert len(F.statements_from(rig.c, 3, device_dak=e1)) == 7
    with pytest.raises(F.AuthorityRefused) as e:
        F.statements_from(rig.c, 3, device_dak=new_key())
    assert e.value.code == "device_needs_cable"
    assert F.statements_from(rig.c, 10, device_dak=F.current_root(rig.c)[1]) == []
    with pytest.raises(F.AuthorityRefused) as e:
        F.statements_from(rig.c, 10, device_dak=new_key())
    assert e.value.code == "device_needs_cable"


def test_another_deployment_is_foreign_not_cable(rig):
    assert F.statements_from(rig.c, 1, device_deployment_id=FW_ID) == []
    with pytest.raises(F.AuthorityRefused) as e:
        F.statements_from(rig.c, 1, device_deployment_id="ab" * 16)
    assert e.value.code == "foreign_deployment"
    with pytest.raises(F.AuthorityRefused) as e:  # the Deployment is judged before the epoch
        F.statements_from(rig.c, 99, device_deployment_id="ab" * 16)
    assert e.value.code == "foreign_deployment"


# ---- 6. deployment.authority_update with statements --------------------------------------------------------------------

def test_the_update_request_carries_the_statements_before_the_set(rig):
    chain_of(rig, 2)
    held = F.held_set(rig.c)
    sts = F.statements_from(rig.c, 1)
    req = json.loads(F.authority_update_request(held, "r-3", statements=sts, bound=100000))
    assert list(req["args"]) == ["rotations", "authority_set", "authority_set_sig"]
    assert req["args"]["rotations"] == [{"rotation": s["rotation"], "sig": s["sig"]} for s in sts]
    assert req["args"]["authority_set"] == held.authority_set and req["op"] == "deployment.authority_update"
    assert "from_key" not in json.dumps(req) and "mecon_auth" not in json.dumps(req)
    none = json.loads(F.authority_update_request(held, "r-3"))
    assert none["args"] == {"authority_set": held.authority_set, "authority_set_sig": held.authority_set_sig}


def test_the_update_request_is_too_large_over_the_bound_and_never_truncated(rig):
    chain_of(rig, 8)
    held = F.held_set(rig.c)
    sts = F.statements_from(rig.c, 1)
    assert len(sts) == 8
    text = F.authority_update_request(held, "r-3", statements=sts, bound=100000)
    with pytest.raises(F.AuthorityRefused) as e:
        F.authority_update_request(held, "r-3", statements=sts, bound=len(text.encode()) - 1)
    assert e.value.code == "too_large"
    assert F.authority_update_request(held, "r-3", statements=sts, bound=len(text.encode())) == text
    with pytest.raises(F.AuthorityRefused) as e:  # seven statements do not fit a broker request by default
        F.authority_update_request(held, "r-3", statements=sts)
    assert e.value.code == "too_large"
    with pytest.raises(F.AuthorityRefused) as e:  # and nine are past what a device takes
        F.authority_update_request(held, "r-3", statements=sts + sts[:1], bound=100000)
    assert e.value.code == "device_needs_cable"


# ---- 7. the backup and the operator commands ---------------------------------------------------------------------------

@pytest.fixture
def world(tmp_path, monkeypatch, capsys) -> World:
    w = World(tmp_path, monkeypatch, capsys)
    assert w.status == 0, w.err
    core = Core(w.cfg()).open()
    try:
        build_authority(core)
    finally:
        core.close()
    capsys.readouterr()
    return w


def fed_conn(w: World) -> sqlite3.Connection:
    return connect(Core(w.cfg()).path(F.MODULE.file), busy_timeout_ms=1000)


def test_rotate_root_prints_public_facts_only_and_the_core_starts_on_the_new_root(world, capsys):
    old_seed = world.root_file.read_text().strip()
    assert cli.main(["--config", world.config(), "deployment", "rotate-root"]) == 0
    out = capsys.readouterr()
    new_seed = world.root_file.read_text().strip()
    assert new_seed != old_seed and stat.S_IMODE(os.stat(world.root_file).st_mode) == 0o600
    shown = json.loads(out.out)
    assert shown["authority_epoch"] == 2 and shown["authority_revision"] == 2
    assert shown["dak"] == F.load_root_key(str(world.root_file)).public_key
    for secret in (old_seed, new_seed):
        assert secret not in out.out and secret not in out.err
    assert "authority_revision = 2" in out.err
    # the core starts on the new root once [signer] names revision 2, and not before
    core = Core(world.cfg(revision=2)).open()
    try:
        assert build_authority(core).dak == shown["dak"]
    finally:
        core.close()
    c = Core(world.cfg(revision=1)).open()
    try:
        with pytest.raises(Exception, match="revision"):
            build_authority(c)
    finally:
        c.close()


def test_a_backup_after_a_rotation_seals_the_new_root(world, capsys):
    assert cli.main(["--config", world.config(), "deployment", "rotate-root"]) == 0
    capsys.readouterr()
    new_pub = F.load_root_key(str(world.root_file)).public_key
    core = Core(world.cfg(revision=2)).open()
    try:
        build_authority(core)
        out = core.backup(str(world.tmp / "backups"))
    finally:
        core.close()
    opened = F.open_sealed_root(os.path.join(out, "root-seal.json"), str(world.recovery_file), PASSPHRASE)
    assert opened["root_public_key"] == new_pub and opened["authority_epoch"] == 2
    assert opened["root_public_key"] != world.created["root_public_key"]


def test_revoke_manager_issues_the_next_set_without_it_and_prints_no_secret(world, capsys):
    b_pub = new_key()
    conn = fed_conn(world)
    try:
        F.next_set(conn, F.load_root_key(str(world.root_file)), [world.manager.public_key, b_pub], 1790000100)
    finally:
        conn.close()
    b_id = F.instance_id_of(b_pub)
    assert cli.main(["--config", world.config(revision=2), "deployment", "revoke-manager", b_id]) == 0
    out = capsys.readouterr()
    shown = json.loads(out.out)
    doc = json.loads(shown["authority_set"])
    assert doc["revoked"] == [b_id] and [m["public_key"] for m in doc["members"]] == [world.manager.public_key]
    assert shown["authority_revision"] == 3 and "authority_revision = 3" in out.err
    assert world.root_file.read_text().strip() not in out.out + out.err
    conn = fed_conn(world)
    try:
        assert [r["manager_id"] for r in F.revocation_register(conn)] == [b_id]
        assert F.verify_set(F.held_set(conn).dak, shown["authority_set"], shown["authority_set_sig"])
    finally:
        conn.close()


def test_revoke_manager_refuses_its_own_manager_an_unknown_id_and_a_bad_one(world, capsys):
    cfg = world.config()
    own = F.instance_id_of(world.manager.public_key)
    for arg, why in ((own, "own_manager"), ("00" * 16, "not_a_member"), ("xyz", "32 lowercase hex")):
        assert cli.main(["--config", cfg, "deployment", "revoke-manager", arg]) == 1
        assert why in capsys.readouterr().err
    conn = fed_conn(world)
    try:
        assert F.held_set(conn).authority_revision == 1 and F.revocation_register(conn) == []
    finally:
        conn.close()


def test_rotate_root_needs_a_deployment_section(world, capsys):
    assert cli.main(["--config", world.bare, "deployment", "rotate-root"]) == 1
    assert "no [deployment] section" in capsys.readouterr().err


def test_the_start_names_a_waiting_rotation_and_finish_rotation_completes_it(world, capsys, monkeypatch):
    real = RT._replace_root_file
    monkeypatch.setattr(RT, "_replace_root_file", lambda a, b: (_ for _ in ()).throw(OSError("stopped")))
    assert cli.main(["--config", world.config(), "deployment", "rotate-root"]) == 1
    assert "finish-rotation" in capsys.readouterr().err
    monkeypatch.setattr(RT, "_replace_root_file", real)
    pending = str(world.root_file) + ".new"
    new_seed = Path(pending).read_text().strip()
    core = Core(world.cfg(revision=2)).open()
    try:
        with pytest.raises(Exception) as e:
            build_authority(core)
        assert "root_not_held" in str(e.value) and "finish-rotation" in str(e.value)
        assert str(world.root_file) not in str(e.value)
    finally:
        core.close()
    assert cli.main(["--config", world.config(), "deployment", "finish-rotation"]) == 0
    out = capsys.readouterr()
    assert new_seed not in out.out and new_seed not in out.err
    assert json.loads(out.out)["dak"] == F.load_root_key(str(world.root_file)).public_key
    assert not os.path.exists(pending)
    core = Core(world.cfg(revision=2)).open()
    try:
        assert build_authority(core).dak == json.loads(out.out)["dak"]
    finally:
        core.close()
    assert cli.main(["--config", world.config(), "deployment", "finish-rotation"]) == 1
    assert "no_rotation_pending" in capsys.readouterr().err


def with_endpoints(w: World, revision: int, **changed):
    """The world's config with ``[endpoints]``; the spec's first link is signed by the genesis key, as an operator
    signs it with the recovery key."""
    genesis = Ed25519PrivateKey.from_private_bytes(R.open_recovery_file(str(w.recovery_file), PASSPHRASE))
    inst_file = w.keys / "instance_key"
    if not inst_file.exists():
        write_seed_file(str(inst_file), seed("t-cloud"))
    b64 = lambda h: D.b64u(bytes.fromhex(h))  # noqa: E731
    first = {"from": b64(w.created["genesis_public_key"]), "to": b64(w.created["root_public_key"])}
    spec = {"deployment_id": w.deployment_id, "genesis_key": first["from"], "root_key": first["to"],
            "root_chain": [{**first, "signature": D.b64u(genesis.sign(D.jcs(first)))}], "version": 7,
            "issued_at": 1_900_000_000, "expires_at": 1_900_086_400, "revoked_instances": [],
            "endpoints": [{"id": "cloud", "kind": "cloud", "instance_id": "inst-a", "tls": {"mode": "public_ca"},
                           "instance_key": D.b64u(Ed25519PrivateKey.from_private_bytes(seed("t-cloud"))
                                                  .public_key().public_bytes_raw()),
                           "origin": "https://reader.example.test"}], **changed}
    file = w.tmp / "spec.json"
    file.write_text(json.dumps(spec))
    return spec, dataclasses.replace(w.cfg(revision=revision),
                                     endpoints=EndpointsConfig(str(file), str(inst_file), "inst-a"))


def served(cfg) -> dict:
    core = Core(cfg).open()
    try:
        return build_discovery(core).catalogue("public")
    finally:
        core.close()


def follow(doc: dict) -> str:
    """The contract's ``cat-chain`` and ``cat-signed`` as a client reads them, with nothing of the module but the
    canonical form: the root key the chain leads to, which signed the document."""
    raw = lambda t: base64.urlsafe_b64decode(t + "=" * (-len(t) % 4))  # noqa: E731
    at = doc["genesis_key"]
    for step in doc["root_chain"]:
        assert step["from"] == at
        Ed25519PublicKey.from_public_bytes(raw(at)).verify(raw(step["signature"]),
                                                          D.jcs({"from": step["from"], "to": step["to"]}))
        at = step["to"]
    Ed25519PublicKey.from_public_bytes(raw(at)).verify(
        raw(doc["signature"]), D.jcs({k: v for k, v in doc.items() if k != "signature"}))
    return at


def test_the_catalogue_follows_each_rotation_with_the_old_roots_link_and_a_higher_version(world, capsys):
    spec, cfg = with_endpoints(world, 1)
    before = served(cfg)
    assert before["version"] == 7 and follow(before) == before["root_key"] == spec["root_key"]
    printed = []
    for _ in range(2):
        assert cli.main(["--config", world.config(), "deployment", "rotate-root"]) == 0
        printed.append(json.loads(capsys.readouterr().out)["root_chain_link"])
    now = D.b64u(bytes.fromhex(F.load_root_key(str(world.root_file)).public_key))
    after = served(with_endpoints(world, 3)[1])  # the operator's file is as it was before the rotations
    assert after["version"] == 9 and follow(after) == after["root_key"] == now
    assert after["root_chain"] == spec["root_chain"] + printed
    assert {k: after[k] for k in ("genesis_key", "endpoints", "issued_at", "expires_at")} \
        == {k: before[k] for k in ("genesis_key", "endpoints", "issued_at", "expires_at")}
    # a file written after the first rotation gets the second link only; one that names the newest root is left alone
    half = {"root_key": printed[0]["to"], "root_chain": spec["root_chain"] + printed[:1], "version": 8}
    assert served(with_endpoints(world, 3, **half)[1]) == after
    whole = {"root_key": now, "root_chain": spec["root_chain"] + printed, "version": 12}
    assert served(with_endpoints(world, 3, **whole)[1])["version"] == 12


def test_a_rotation_without_a_stored_link_refuses_the_start_as_before(world, capsys):
    assert cli.main(["--config", world.config(), "deployment", "rotate-root"]) == 0
    c = fed_conn(world)
    c.execute("DROP TRIGGER federation_root_links_kept")
    c.execute("DELETE FROM federation_root_links")  # a rotation made before step 4
    c.close()
    with pytest.raises(StartRefused, match="root_key is not the public key"):
        served(with_endpoints(world, 2)[1])


def test_a_bad_spec_is_refused_by_name_and_not_by_the_links(world, capsys):
    assert cli.main(["--config", world.config(), "deployment", "rotate-root"]) == 0
    for change, match in (({"version": True}, "version"), ({"root_chain": None}, "root_chain"),
                          ({"root_key": None}, "root_key")):
        with pytest.raises(StartRefused, match=match):
            served(with_endpoints(world, 2, **change)[1])


def test_a_stored_link_never_changes_and_a_failed_rotation_stores_none(rig, monkeypatch):
    rig.rotate(T0)
    for sql in ("UPDATE federation_root_links SET signature = signature", "DELETE FROM federation_root_links"):
        with pytest.raises(sqlite3.IntegrityError, match="never"):
            rig.c.execute(sql)
    monkeypatch.setattr(F.RootKey, "sign_catalogue", lambda self, m: 1 / 0)
    with pytest.raises(ZeroDivisionError):
        rig.rotate(T0 + 1)
    assert rig.count("federation_root_links") == rig.count("federation_root_chain") == 1


def test_the_rotation_step_is_numbered_2_and_its_down_script_runs(tmp_path):
    assert F.MODULE.head == 4
    c = sqlite3.connect(str(tmp_path / "x.db"), isolation_level=None)
    for step in F.MODULE.steps:
        for stmt in statements(step.up):
            c.execute(stmt)
    for step in reversed(F.MODULE.steps[1:]):  # the links (step 4) and the import's marker (step 3) go first
        for stmt in statements(step.down):
            c.execute(stmt)
    names = {r[0] for r in c.execute("SELECT name FROM sqlite_master")}
    assert "federation_revoked" not in names and "federation_root_chain" not in names
