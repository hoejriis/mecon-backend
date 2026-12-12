"""This peer as its Deployment's authority (Issue #520): ``mecon-core deployment create``, the ``[deployment]`` config
and its start checks, the root key's custody, the authority set against the firmware's public vectors
(``fixtures/deployment_authority_public_v1.json``, copied unchanged from the firmware), the set held byte for byte,
the provisioning record and the ``deployment.authority_update`` request.

Every key here is either the firmware's public test key (valid nowhere) or one generated in the test's temporary
directory; the passphrase is a made-up test value."""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import pickle
import sqlite3
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from federation_helpers import FAST_KDF, PASSPHRASE, World
from helpers import make_cfg, write_toml
from mecon_core import cli
from mecon_core.app import build_authority, create_app
from mecon_core.config import ConfigError, load
from mecon_core.db import connect
from mecon_core.devices import api as devices_api
from mecon_core.errors import StartRefused
from mecon_core.federation import api as F
from mecon_core.federation import recovery as R
from mecon_core.jobs import api as jobs_api
from mecon_core.jobs.signer import DeviceSigner, SignerRefused
from mecon_core.service import Core

VECTORS = json.loads((Path(__file__).parent / "fixtures" / "deployment_authority_public_v1.json").read_text())
KEYS = VECTORS["keys"]


def started(cfg) -> tuple[Core, F.HeldSet]:
    core = Core(cfg).open()
    try:
        return core, build_authority(core)
    except BaseException:
        core.close()
        raise


@pytest.fixture
def world(tmp_path, monkeypatch, capsys) -> World:
    w = World(tmp_path, monkeypatch, capsys)
    assert w.status == 0, w.err
    return w


# ---- 1. deployment create ----------------------------------------------------------------------------------------------

def test_create_makes_the_keys_derives_the_id_and_prints_only_public_values(world):
    out = world.created
    assert set(out) == {"deployment_id", "genesis_public_key", "root_public_key", "recovery_file"}
    genesis = bytes.fromhex(out["genesis_public_key"])
    assert out["deployment_id"] == "dep_" + hashlib.sha256(genesis).digest()[:16].hex()  # jr-dak-mapping
    assert out["recovery_file"] == str(world.recovery_file.resolve())
    assert os.stat(world.root_file).st_mode & 0o777 == 0o600
    assert os.stat(world.recovery_file).st_mode & 0o777 == 0o600
    root = F.load_root_key(str(world.root_file))
    assert root.public_key == out["root_public_key"] != out["genesis_public_key"]
    # the recovery file holds the genesis seed, under the passphrase only
    seed = R.open_recovery_file(str(world.recovery_file), PASSPHRASE)
    assert Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw() == genesis
    # the passphrase was asked twice at the terminal; nothing printed holds a seed
    assert len(world.asked) == 2
    root_seed = world.root_file.read_text().strip()
    for text in (world.out, world.err):
        assert seed.hex() not in text and root_seed not in text and PASSPHRASE not in text
    with connect(str(world.data / "core.sqlite3")) as c:
        assert F.deployment_row(c)["deployment_id"] == out["deployment_id"]
        assert F.current_root(c) == (1, out["root_public_key"])
        assert F.held_set(c) is None  # signed at the first start with [deployment]


def test_the_core_never_keeps_the_genesis_key(world):
    seed = R.open_recovery_file(str(world.recovery_file), PASSPHRASE)
    core, _ = started(world.cfg())
    core.backup(str(world.tmp / "backups"))
    core.close()
    for f in world.secret_files():
        data = f.read_bytes()
        assert seed not in data and seed.hex().encode() not in data, f.name
    assert not any(seed.hex() in p.read_text() for p in world.keys.iterdir())


def test_the_recovery_file_is_never_overwritten(tmp_path, monkeypatch, capsys):
    tmp_path.joinpath("recovery.json").write_text("an earlier recovery file\n")
    w = World(tmp_path, monkeypatch, capsys)
    assert w.status == 1 and "never replaced" in w.err
    assert tmp_path.joinpath("recovery.json").read_text() == "an earlier recovery file\n"
    assert not w.root_file.exists() and w.asked == []
    # the file primitive itself refuses, a link included
    with pytest.raises(FileExistsError):
        R.write_recovery_file(str(tmp_path / "recovery.json"), b"x")
    os.symlink(tmp_path / "elsewhere", tmp_path / "link.json")
    with pytest.raises(FileExistsError):
        R.write_recovery_file(str(tmp_path / "link.json"), b"x")
    assert not (tmp_path / "elsewhere").exists()


def test_a_second_create_is_refused_and_writes_no_file(world, monkeypatch, capsys):
    before = world.recovery_file.read_bytes()
    assert cli.main(["--config", world.bare, "deployment", "create", str(world.keys / "root2"),
                     str(world.tmp / "recovery2.json")]) == 1
    assert "deployment_exists" in capsys.readouterr().err
    assert not (world.keys / "root2").exists() and not (world.tmp / "recovery2.json").exists()
    assert world.recovery_file.read_bytes() == before


def test_a_failed_record_removes_the_files_it_made(tmp_path):
    def record(*_):
        raise F.AuthorityRefused("deployment_exists")

    with pytest.raises(F.AuthorityRefused):
        F.create_deployment(str(tmp_path / "root"), str(tmp_path / "rec.json"), PASSPHRASE, record, kdf=FAST_KDF)
    assert list(tmp_path.iterdir()) == []


def test_the_passphrase_is_never_taken_from_an_argument_or_the_environment(tmp_path, monkeypatch, capsys):
    for flag in ("--passphrase", "--recovery-passphrase", "--password"):
        with pytest.raises(SystemExit) as e:
            cli.main(["--config", str(tmp_path / "x.toml"), "deployment", "create", "a", "b", flag, PASSPHRASE])
        assert e.value.code == 2
    for name in ("MECON_RECOVERY_PASSPHRASE", "MECON_CORE_PASSPHRASE", "PASSPHRASE", "MECON_PASSPHRASE"):
        monkeypatch.setenv(name, "an environment passphrase")
    w = World(tmp_path, monkeypatch, capsys, passphrase="the terminal passphrase")
    assert w.status == 0 and len(w.asked) == 2
    R.open_recovery_file(str(w.recovery_file), "the terminal passphrase")
    with pytest.raises(R.RecoveryRefused) as e:
        R.open_recovery_file(str(w.recovery_file), "an environment passphrase")
    assert e.value.code == "recovery_passphrase_wrong"


def test_two_different_passphrases_or_a_short_one_make_nothing(tmp_path, monkeypatch, capsys):
    answers = iter(["first passphrase here", "second passphrase here"])
    monkeypatch.setattr("getpass.getpass", lambda prompt="": next(answers))
    cfg = write_toml(tmp_path / "c.toml", str(tmp_path / "data"))
    assert cli.main(["--config", cfg, "deployment", "create", str(tmp_path / "r"), str(tmp_path / "rec")]) == 1
    assert "differ" in capsys.readouterr().err
    monkeypatch.setattr("getpass.getpass", lambda prompt="": "short")
    assert cli.main(["--config", cfg, "deployment", "create", str(tmp_path / "r"), str(tmp_path / "rec")]) == 1
    assert "recovery_passphrase_too_short" in capsys.readouterr().err
    assert not (tmp_path / "r").exists() and not (tmp_path / "rec").exists()


def test_the_recovery_file_carries_its_parameters_and_refuses_a_wrong_passphrase(tmp_path):
    seed = os.urandom(32)
    data = R.wrap(seed, PASSPHRASE, kdf=FAST_KDF)
    doc = json.loads(data)
    assert doc["kdf"] == {"name": "argon2id", **FAST_KDF, "salt": doc["kdf"]["salt"]}
    assert doc["aead"] == "chacha20-poly1305" and seed.hex() not in data.decode()
    assert R.open_recovery(data, PASSPHRASE) == seed
    with pytest.raises(R.RecoveryRefused, match="recovery_passphrase_wrong"):
        R.open_recovery(data, PASSPHRASE + "x")
    # the header is bound: another Deployment's id and key on this ciphertext do not open
    other = Ed25519PrivateKey.generate().public_key().public_bytes_raw()
    moved = dict(doc, genesis_public_key=other.hex(), deployment_id=R.deployment_id_of(other))
    with pytest.raises(R.RecoveryRefused, match="recovery_passphrase_wrong"):
        R.open_recovery(json.dumps(moved).encode(), PASSPHRASE)
    with pytest.raises(R.RecoveryRefused, match="recovery_key_wrong"):
        R.open_recovery(json.dumps(dict(doc, deployment_id="dep_" + "0" * 32)).encode(), PASSPHRASE)
    big = dict(doc, kdf=dict(doc["kdf"], memory_cost_kib=1 << 22))
    with pytest.raises(R.RecoveryRefused, match="recovery_file_invalid"):
        R.open_recovery(json.dumps(big).encode(), PASSPHRASE)


# ---- 2. [deployment] and the root key's custody ------------------------------------------------------------------------

def test_the_config_table_and_its_cross_checks(world, tmp_path):
    cfg = world.cfg()
    assert cfg.deployment.deployment_id == world.deployment_id
    assert cfg.deployment.root_key_file == str(world.root_file)
    data = str(tmp_path / "d")
    dep = world.deployment_id
    signer = f'[signer]\nmanager_key_file = "m"\ndeployment_id = "{dep[4:]}"\nauthority_revision = 1\n'
    cases = {
        f'[deployment]\nroot_key_file = "r"\ndeployment_id = "{dep}"\n': "[deployment] needs [signer]",
        signer + f'[deployment]\nroot_key_file = "r"\ndeployment_id = "{dep[4:]}"\n': "dep_ and 32",
        signer.replace(dep[4:], "0" * 32) + f'[deployment]\nroot_key_file = "r"\ndeployment_id = "{dep}"\n':
            "signer.deployment_id is not deployment.deployment_id",
        signer + f'[deployment]\ndeployment_id = "{dep}"\n': "deployment.root_key_file is missing",
        signer + f'[deployment]\nroot_key_file = "r"\ndeployment_id = "{dep}"\nroot_key = "x"\n': "unknown",
    }
    for extra, why in cases.items():
        with pytest.raises(ConfigError, match=why.replace("[", r"\[").replace("]", r"\]")):
            load(write_toml(tmp_path / "c.toml", data, extra=extra))


@pytest.mark.parametrize("breach", ["mode", "group", "owner", "link", "missing", "content"])
def test_the_root_key_file_has_the_manager_keys_custody(world, breach):
    path = world.root_file
    uid = None
    if breach == "mode":
        os.chmod(path, 0o644)
    elif breach == "group":
        os.chmod(path, 0o640)
    elif breach == "owner":
        uid = os.geteuid() + 1
    elif breach == "link":
        link = world.keys / "root_link"
        os.symlink(path, link)
        path = link
    elif breach == "missing":
        path = world.keys / "absent"
    else:
        os.chmod(path, 0o600)
        path.write_text("not a seed\n")
    with pytest.raises(ConfigError) as e:
        F.load_root_key(str(path), uid=uid)
    assert str(e.value).startswith("deployment.root_key_file")
    assert str(path) not in str(e.value) and str(world.keys) not in str(e.value)


def test_0400_and_0600_are_accepted(world):
    os.chmod(world.root_file, 0o400)
    assert F.load_root_key(str(world.root_file)).public_key == world.created["root_public_key"]


def test_a_start_refuses_a_root_key_file_that_fails_custody_naming_the_setting(world):
    os.chmod(world.root_file, 0o644)
    core = Core(world.cfg()).open()
    try:
        with pytest.raises(StartRefused) as e:
            create_app(core, close_on_shutdown=False)
    finally:
        core.close()
    assert "deployment.root_key_file" in str(e.value) and str(world.root_file) not in str(e.value)


def test_the_root_key_shows_no_seed_and_is_never_pickled(world, caplog):
    seed_hex = world.root_file.read_text().strip()
    root = F.load_root_key(str(world.root_file))
    assert seed_hex not in repr(root) and seed_hex not in str(root) and root.public_key in repr(root)
    assert not any("seed" in n or "private" in n for n in dir(root))
    with pytest.raises(TypeError):
        pickle.dumps(root)
    with pytest.raises(AttributeError):
        root.extra = 1  # __slots__: nothing can be hung on it
    with caplog.at_level(logging.DEBUG):
        core, held = started(world.cfg())
        core.close()
    assert seed_hex not in caplog.text


# ---- 3. the authority set ----------------------------------------------------------------------------------------------

def _vector_members(rev: int) -> list[F.Member]:
    doc = json.loads(VECTORS[f"authority_set_rev{rev}"]["authority_set"])
    return [F.Member(m["instance_id"], m["public_key"], m["admitted_revision"]) for m in doc["members"]]


@pytest.mark.parametrize("rev", [1, 2])
def test_the_firmware_vectors_authority_sets_byte_for_byte(rev):
    v = VECTORS[f"authority_set_rev{rev}"]
    doc = json.loads(v["authority_set"])
    text = F.set_text(VECTORS["deployment_id"], doc["authority_epoch"], doc["authority_revision"], doc["issued_at"],
                      _vector_members(rev), doc["revoked"])
    assert text == v["authority_set"]
    root = F.RootKey(bytes.fromhex(KEYS[v["signer"]]["seed_hex"]))
    assert root.public_key == KEYS[v["signer"]]["public_key"]
    assert F.authset_message(text).hex() == v["signed_bytes_hex"]
    assert root.sign_set(text) == v["sig"] and len(v["sig"]) == 88
    assert F.verify_set(root.public_key, text, v["sig"])
    assert not F.verify_set(KEYS["dak epoch 1" if rev == 2 else "dak epoch 2"]["public_key"], text, v["sig"])


def test_the_set_text_keeps_the_firmwares_limits():
    dep = VECTORS["deployment_id"]

    def member(i: int, admitted: int = 1) -> F.Member:
        pk = Ed25519PrivateKey.generate().public_key().public_bytes_raw().hex()
        return F.Member(F.instance_id_of(pk), pk, admitted)

    ok = [member(i) for i in range(8)]
    assert F.set_text(dep, 1, 1, 0, ok)
    bad = {
        "nine members": dict(members=ok + [member(9)]),
        "no member": dict(members=[]),
        "epoch 0": dict(epoch=0),
        "epoch over 2^31": dict(epoch=2 ** 31 + 1),
        "admitted above the revision": dict(members=[member(0, admitted=2)]),
        "a shared six-byte prefix": dict(members=[ok[0], F.Member(ok[0].instance_id[:12] + "0" * 20,
                                                                    ok[1].public_key, 1)]),
        "a shared key": dict(members=[ok[0], F.Member(ok[1].instance_id, ok[0].public_key, 1)]),
        "a revoked member": dict(revoked=[ok[0].instance_id]),
        "seventeen revoked": dict(revoked=[os.urandom(16).hex() for _ in range(17)]),
    }
    for why, kw in bad.items():
        args = dict(epoch=1, members=ok[:1], revoked=[]) | kw
        with pytest.raises(F.AuthorityRefused) as e:
            F.set_text(dep, args["epoch"], 1, 0, args["members"], args["revoked"])
        assert e.value.code == "bad_authority_set", why
    assert F.set_text(dep, 2 ** 31, 1, 0, ok[:1])
    full = F.set_text(dep, 2 ** 31, 4294967295, 10 ** 12, ok, [os.urandom(16).hex() for _ in range(16)])
    assert len(full) <= 2048  # the most the limits allow fits the firmware's 2,048 bytes


def test_the_first_start_signs_epoch_1_revision_1_listing_this_manager(world):
    core, held = started(world.cfg())
    core.close()
    doc = json.loads(held.authority_set)
    manager = world.manager
    assert list(doc) == ["v", "deployment_id", "authority_epoch", "authority_revision", "issued_at", "members",
                         "revoked"]
    assert doc["deployment_id"] == world.deployment_id[4:] == held.firmware_deployment_id
    assert (doc["authority_epoch"], doc["authority_revision"], doc["revoked"]) == (1, 1, [])
    # the member is this peer's manager, its instance id derived exactly as the signer derives it
    assert doc["members"] == [{"instance_id": manager.instance_id, "public_key": manager.public_key,
                               "admitted_revision": 1}]
    assert held.dak == world.created["root_public_key"] and held.authority_epoch == 1
    assert F.verify_set(held.dak, held.authority_set, held.authority_set_sig)
    # the signer signs under the same revision and issuer the set names
    signer = DeviceSigner(manager, deployment_id=doc["deployment_id"], authority_revision=held.authority_revision,
                          node_key=lambda d: "ab" * 32)
    body = json.loads(signer.body("dev", "r-1", 1, {"op": "config.apply", "args": {}}))
    assert body["issuer"] == doc["members"][0]["instance_id"] and body["authority_revision"] == 1


def test_the_held_set_is_byte_identical_on_every_re_read(world):
    cfg = world.cfg()
    core, first = started(cfg)
    core.close()
    clock = iter(range(2_000_000_000, 2_000_000_100))
    for _ in range(3):
        core = Core(cfg, clock=lambda: next(clock)).open()
        try:
            again = build_authority(core)
            with core.read() as c:
                read = F.held_set(c)
        finally:
            core.close()
        assert again == read == first
        assert again.authority_set.encode() == first.authority_set.encode()
    with connect(str(world.data / "core.sqlite3")) as c:
        assert c.execute("SELECT count(*) FROM federation_authority_sets").fetchone()[0] == 1
        assert c.execute("SELECT typeof(set_text) FROM federation_authority_sets").fetchone()[0] == "blob"
        for sql in ("UPDATE federation_authority_sets SET set_text = X'7b7d'",
                    "DELETE FROM federation_authority_sets",
                    "INSERT INTO federation_authority_sets VALUES (1, 1, X'7b7d', '" + "A" * 88 + "', 0)",
                    "UPDATE federation_roots SET public_key = '" + "0" * 64 + "'",
                    "UPDATE federation_deployment SET created_at = 0"):
            with pytest.raises(sqlite3.IntegrityError):
                c.execute(sql)


@pytest.mark.parametrize("mismatch,code", [("root", "root_not_held"), ("revision", "revision_mismatch"),
                                           ("manager", "manager_not_member"), ("deployment", "deployment_mismatch")])
def test_a_start_refuses_a_deployment_that_is_not_the_configured_one(world, mismatch, code):
    core, _ = started(world.cfg())  # the first set is held
    core.close()
    kw = {}
    if mismatch == "root":
        other = world.keys / "other_root"
        jobs_api.generate_key_file(str(other))
        kw["root_file"] = other
    elif mismatch == "revision":
        kw["revision"] = 2
    elif mismatch == "manager":
        other = world.keys / "other_manager"
        jobs_api.generate_key_file(str(other))
        kw["manager_file"] = other
    else:
        kw["deployment_id"] = "dep_" + "1" * 32
    with pytest.raises(StartRefused) as e:
        core, _ = started(world.cfg(**kw))
        core.close()
    assert code in str(e.value)


def test_a_start_with_no_deployment_or_a_first_revision_other_than_1_is_refused(world, tmp_path):
    with pytest.raises(StartRefused, match="revision_mismatch"):
        started(world.cfg(revision=3))
    other = make_cfg(tmp_path / "elsewhere", signer=world.cfg().signer, deployment=world.cfg().deployment)
    with pytest.raises(StartRefused, match="no_deployment"):
        started(other)


def test_deployment_show_prints_the_held_set_and_no_secret(world, capsys):
    cfg = world.config()
    assert cli.main(["--config", cfg, "deployment", "show"]) == 0
    out = capsys.readouterr()
    assert "no authority set is held yet" in out.err
    core, held = started(load(cfg))
    core.close()
    assert cli.main(["--config", cfg, "deployment", "show"]) == 0
    shown = json.loads(capsys.readouterr().out)
    assert shown["authority_set"] == held.authority_set and shown["dak"] == held.dak
    assert world.root_file.read_text().strip() not in json.dumps(shown)


# ---- 4. the provisioning record ----------------------------------------------------------------------------------------

BROKER = {"profile": 1, "role": "primary", "keys": {"host": "broker.example.invalid", "port": 8883, "tls": True},
          "fingerprint": "made-up"}


def test_the_enrolments_deployment_record_is_built_from_the_held_set(world):
    core, held = started(world.cfg())
    core.close()
    record = F.provisioning_record(held, deployment_name="Test deployment", broker=BROKER)
    assert record == {"deployment_id": world.deployment_id[4:], "deployment_name": "Test deployment",
                      "dak": world.created["root_public_key"], "authority_epoch": 1,
                      "authority_set": held.authority_set, "authority_set_sig": held.authority_set_sig,
                      "broker": BROKER}
    en = devices_api.Enrolments("peer-test", record)
    hello = json.dumps({"capabilities": ["mqtt.profile.anchor"]})
    out = en.provisioning({"hello": hello, "node_key": "cd" * 32, "provisioning_expires_at": 1})
    d = out["deployment"]
    assert (d["dak"], d["authority_epoch"], d["authority_set"], d["authority_set_sig"]) == \
        (held.dak, 1, held.authority_set, held.authority_set_sig)
    assert d["deployment_id"] == held.firmware_deployment_id
    # the device verifies the set's bytes after the provisioning's JSON escapes are undone
    assert json.loads(out["deployment_text"])["authority_set"] == held.authority_set
    assert F.verify_set(d["dak"], json.loads(out["deployment_text"])["authority_set"], d["authority_set_sig"])
    with pytest.raises(ValueError):
        F.provisioning_record(held, deployment_name="", broker=BROKER)


# ---- 5. deployment.authority_update ------------------------------------------------------------------------------------

def test_the_authority_update_is_a_plain_request_with_the_held_set(world):
    core, held = started(world.cfg())
    core.close()
    text = F.authority_update_request(held, "r-9")
    req = json.loads(text)
    assert req == {"v": 1, "id": "r-9", "op": "deployment.authority_update",
                   "args": {"authority_set": held.authority_set, "authority_set_sig": held.authority_set_sig}}
    assert "mecon_auth" not in text and "job_id" not in text and "issuer" not in text
    with pytest.raises(F.AuthorityRefused, match="too_large"):
        F.authority_update_request(held, "r-9", bound=len(text) - 1)


def test_the_manager_never_signs_an_authority_update():
    signer = DeviceSigner(jobs_api.ManagerKey(bytes.fromhex(KEYS["instance b"]["seed_hex"])),
                          deployment_id=VECTORS["deployment_id"], authority_revision=1, node_key=lambda d: "ab" * 32)
    for number in (None, 7):
        with pytest.raises(SignerRefused) as e:
            signer.sign("dev", "r-1", number, {"op": "deployment.authority_update", "args": {}})
        assert e.value.reason == "not_manager_signed"


# ---- secrets at rest ---------------------------------------------------------------------------------------------------

def test_no_seed_in_the_sqlite_file_or_its_wal(world):
    root_seed = bytes.fromhex(world.root_file.read_text().strip())
    genesis_seed = R.open_recovery_file(str(world.recovery_file), PASSPHRASE)
    manager_seed = bytes.fromhex(world.manager_file.read_text().strip())
    core, _ = started(world.cfg())
    try:
        files = [world.data / n for n in ("core.sqlite3", "core.sqlite3-wal")]
        assert all(f.exists() for f in files)  # read while the WAL is still open
        for f in files:
            data = f.read_bytes()
            for seed in (root_seed, genesis_seed, manager_seed):
                assert seed not in data and seed.hex().encode() not in data, f.name
                assert base64.b64encode(seed) not in data
    finally:
        core.close()
