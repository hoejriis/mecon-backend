"""The backup's sealed root (Issue #520; the join-recovery contract's ``jr-backup-root-seal``): the Ed25519 to X25519
conversion of the genesis key, the seal and its opening (checked against an independent opening written from the
contract's text here), the refusals, ``mecon-core backup`` carrying the seal and ``mecon-core deployment
open-sealed-root``.

Every key here is generated in the test; the passphrase is a made-up test value."""
from __future__ import annotations

import dataclasses
import hashlib
import json
import os

import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from federation_helpers import PASSPHRASE, World
from mecon_core import cli
from mecon_core.app import build_authority
from mecon_core.backup import BackupFailed
from mecon_core.federation import api as F
from mecon_core.federation import recovery as R
from mecon_core.federation import rootseal as S
from mecon_core.service import Core

P = 2 ** 255 - 19
DEP = "dep_" + "5a" * 16


def b64u(s: str) -> bytes:
    return R.unb64u(s)


def pair() -> tuple[bytes, bytes]:
    k = Ed25519PrivateKey.generate()
    return k.private_bytes_raw(), k.public_key().public_bytes_raw()


@pytest.fixture
def world(tmp_path, monkeypatch, capsys) -> World:
    w = World(tmp_path, monkeypatch, capsys)
    assert w.status == 0, w.err
    return w


# ---- the conversion ----------------------------------------------------------------------------------------------------

def test_the_montgomery_u_of_the_public_key_is_the_x25519_key_of_the_clamped_seed_scalar():
    for _ in range(24):
        seed, public = pair()
        x_public = X25519PrivateKey.from_private_bytes(S.x25519_scalar(seed)).public_key().public_bytes_raw()
        assert S.montgomery_u(public) == x_public


def test_the_clamped_scalar_is_rfc_8032s():
    seen = set()
    for i in range(16):  # enough seeds that each clamped bit starts both set and clear
        seed = bytes([i]) * 32
        h = bytearray(hashlib.sha512(seed).digest()[:32])
        s = S.x25519_scalar(seed)
        assert s[0] == h[0] & 248 and s[31] == (h[31] & 127) | 64 and s[1:31] == bytes(h[1:31])
        seen.add((h[0] & 7 != 0, h[31] & 64 != 0, h[31] & 128 != 0))
    assert {b for t in seen for b in [t[1]]} == {True, False} and {t[2] for t in seen} == {True, False}


def test_a_key_that_is_no_point_of_the_curve_is_refused():
    with pytest.raises(ValueError):
        S.montgomery_u((1).to_bytes(32, "little"))  # y = 1, the identity: u = 0
    with pytest.raises(ValueError):
        S.montgomery_u(P.to_bytes(32, "little"))  # y = p, not canonical
    with pytest.raises(ValueError):
        S.montgomery_u((2).to_bytes(32, "little"))  # y = 2 has no x on the curve
    with pytest.raises(ValueError):
        S.montgomery_u(b"\x00" * 31)


# ---- the seal ----------------------------------------------------------------------------------------------------------

def independent_open(env: dict, genesis_seed: bytes) -> bytes:
    """The contract's ``jr-backup-root-seal`` opening, written from its text and nothing of the module."""
    h = bytearray(hashlib.sha512(genesis_seed).digest()[:32])
    h[0] &= 248
    h[31] = (h[31] & 127) | 64
    own = X25519PrivateKey.from_private_bytes(bytes(h))
    recipient = own.public_key().public_bytes_raw()
    eph = b64u(env["ephemeral_key"])
    shared = own.exchange(X25519PublicKey.from_public_bytes(eph))
    info = b"MECON-JR-ROOTSEAL-v1" + b"\x00" + bytes.fromhex(env["deployment_id"][4:]) \
        + env["authority_epoch"].to_bytes(4, "big")
    key = HKDF(algorithm=hashes.SHA256(), length=32, salt=eph + recipient, info=info).derive(shared)
    return ChaCha20Poly1305(key).decrypt(bytes(12), b64u(env["ciphertext"]), info + b64u(env["root_key"]))


def test_a_seal_round_trips_and_matches_the_contract_text():
    genesis_seed, genesis_public = pair()
    root_seed, root_public = pair()
    env = S.seal(root_seed, genesis_public, DEP, 1)
    assert set(env) == {"scheme", "deployment_id", "authority_epoch", "root_key", "ephemeral_key", "ciphertext"}
    assert env["scheme"] == "mecon-jr-root-seal-v1" and env["deployment_id"] == DEP and env["authority_epoch"] == 1
    assert b64u(env["root_key"]) == root_public and len(b64u(env["ciphertext"])) == 48
    assert root_seed.hex() not in json.dumps(env)
    assert S.open_sealed(env, genesis_seed) == root_seed
    assert independent_open(env, genesis_seed) == root_seed
    again = S.seal(root_seed, genesis_public, DEP, 1)
    assert again["ephemeral_key"] != env["ephemeral_key"]  # a fresh ephemeral key for each seal


def test_a_seal_at_another_epoch_binds_that_epoch():
    genesis_seed, genesis_public = pair()
    root_seed, _ = pair()
    env = S.seal(root_seed, genesis_public, DEP, 7)
    assert independent_open(env, genesis_seed) == root_seed
    with pytest.raises(S.SealInvalid):
        S.open_sealed(dict(env, authority_epoch=1), genesis_seed)


@pytest.mark.parametrize("change", ["genesis", "deployment", "epoch", "root_key", "ciphertext", "ephemeral", "scheme"])
def test_anything_else_is_sealed_root_invalid(change):
    genesis_seed, genesis_public = pair()
    root_seed, _ = pair()
    env = S.seal(root_seed, genesis_public, DEP, 1)
    key = genesis_seed
    if change == "genesis":
        key = pair()[0]
    elif change == "deployment":
        env["deployment_id"] = "dep_" + "5b" * 16
    elif change == "epoch":
        env["authority_epoch"] = 2
    elif change == "root_key":
        env["root_key"] = R.b64u(pair()[1])
    elif change == "ciphertext":
        ct = bytearray(b64u(env["ciphertext"]))
        ct[0] ^= 1
        env["ciphertext"] = R.b64u(bytes(ct))
    elif change == "ephemeral":
        env["ephemeral_key"] = R.b64u(X25519PrivateKey.generate().public_key().public_bytes_raw())
    else:
        env["scheme"] = "mecon-jr-root-seal-v2"
    with pytest.raises(S.SealInvalid) as e:
        S.open_sealed(env, key)
    assert str(e.value) == "sealed_root_invalid" and root_seed.hex() not in repr(e.value)


def test_an_all_zero_shared_secret_is_refused():
    with pytest.raises(ValueError):
        S.checked_shared(bytes(32))
    assert S.checked_shared(b"\x01" + bytes(31)) == b"\x01" + bytes(31)
    # an Ed25519 point of order 2 (y = -1) has u = 0, and every X25519 with it is zero: nothing is sealed to it
    order_two = (P - 1).to_bytes(32, "little")
    assert S.montgomery_u(order_two) == bytes(32)
    with pytest.raises(ValueError):
        S.seal(pair()[0], order_two, DEP, 1)
    # nor is a seal opened with a small-order ephemeral key
    genesis_seed, genesis_public = pair()
    env = S.seal(pair()[0], genesis_public, DEP, 1)
    with pytest.raises(S.SealInvalid):
        S.open_sealed(dict(env, ephemeral_key=R.b64u(bytes(32))), genesis_seed)


# ---- the backup and the operator's check -------------------------------------------------------------------------------

def backed_up(world: World) -> str:
    core = Core(world.cfg()).open()
    try:
        build_authority(core)
        return core.backup(str(world.tmp / "backups"))
    finally:
        core.close()


def test_a_backup_carries_the_root_sealed_to_the_recovery_key(world):
    out = backed_up(world)
    seal_file = os.path.join(out, "root-seal.json")
    assert os.stat(seal_file).st_mode & 0o777 == 0o600
    data = open(seal_file, "rb").read()
    assert open(seal_file + ".sha256").read() == f"{hashlib.sha256(data).hexdigest()}  root-seal.json\n"
    env = json.loads(data)
    root_seed = bytes.fromhex(world.root_file.read_text().strip())
    assert root_seed.hex().encode() not in data and root_seed not in data
    assert env["deployment_id"] == world.deployment_id and env["authority_epoch"] == 1
    genesis_seed = R.open_recovery_file(str(world.recovery_file), PASSPHRASE)
    assert independent_open(env, genesis_seed) == root_seed
    # the copies hold no seed either
    for f in os.listdir(out):
        content = open(os.path.join(out, f), "rb").read()
        assert root_seed not in content and genesis_seed not in content and root_seed.hex().encode() not in content


def test_the_digest_over_the_set_covers_the_sealed_root(world, capsys):
    out = backed_up(world)
    named = {line.split("  ")[1]: line.split("  ")[0] for line in open(os.path.join(out, "SHA256SUMS")).read().split("\n")
             if line}
    assert set(named) == {"core.sqlite3", "root-seal.json"}
    assert cli.main(["restore-check", out]) == 0
    assert json.loads(capsys.readouterr().out)["sealed_root"] is True
    seal = os.path.join(out, "root-seal.json")
    other = open(os.path.join(backed_up(world), "root-seal.json"), "rb").read()  # a good seal, of another backup
    with open(seal, "wb") as f:
        f.write(other)
    with open(seal + ".sha256", "w") as f:  # with a digest of its own that matches
        f.write(f"{hashlib.sha256(other).hexdigest()}  root-seal.json\n")
    assert cli.main(["restore-check", out]) == 1
    assert "root-seal.json: sha256 does not match SHA256SUMS" in capsys.readouterr().err
    os.unlink(seal)
    assert cli.main(["restore-check", out]) == 1
    assert "missing ['root-seal.json']" in capsys.readouterr().err


def test_a_deployment_without_its_config_section_makes_no_backup_and_a_bad_root_fails_it(world):
    core = Core(dataclasses.replace(world.cfg(), deployment=None)).open()
    try:
        with pytest.raises(BackupFailed, match="root_not_held"):
            core.backup(str(world.tmp / "plain"))
    finally:
        core.close()
    assert not os.path.exists(world.tmp / "plain")
    os.chmod(world.root_file, 0o644)
    with pytest.raises(BackupFailed, match="deployment.root_key_file"):
        Core(world.cfg()).backup(str(world.tmp / "b2"))
    assert not os.path.exists(world.tmp / "b2") or not os.listdir(world.tmp / "b2")


def test_open_sealed_root_prints_the_root_public_key_only(world, monkeypatch, capsys):
    out = backed_up(world)
    for target in (out, os.path.join(out, "root-seal.json")):
        capsys.readouterr()
        assert cli.main(["deployment", "open-sealed-root", target, str(world.recovery_file)]) == 0
        shown = capsys.readouterr()
        assert json.loads(shown.out) == {"deployment_id": world.deployment_id, "authority_epoch": 1,
                                         "root_public_key": world.created["root_public_key"]}
        assert world.root_file.read_text().strip() not in shown.out + shown.err


def test_open_sealed_root_refuses_a_wrong_passphrase_or_recovery_file(world, tmp_path, monkeypatch, capsys):
    out = backed_up(world)
    monkeypatch.setattr("getpass.getpass", lambda prompt="": PASSPHRASE + " wrong")
    assert cli.main(["deployment", "open-sealed-root", out, str(world.recovery_file)]) == 1
    assert "sealed_root_invalid" in capsys.readouterr().err
    # another Deployment's recovery file, with its own right passphrase
    monkeypatch.setattr("getpass.getpass", lambda prompt="": PASSPHRASE)
    other = tmp_path / "other.json"
    R.write_recovery_file(str(other), R.wrap(pair()[0], PASSPHRASE, kdf={"memory_cost_kib": 64, "iterations": 1,
                                                                          "lanes": 1}))
    assert cli.main(["deployment", "open-sealed-root", out, str(other)]) == 1
    assert "sealed_root_invalid" in capsys.readouterr().err
    assert cli.main(["deployment", "open-sealed-root", str(tmp_path / "nothing"), str(world.recovery_file)]) == 1
    assert "sealed_root_invalid" in capsys.readouterr().err
