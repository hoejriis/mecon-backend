"""The device-request signer (``jobs/signer.py``) against the firmware's authority contract (``docs/contract/
AUTHORITY.md`` in hoejriis/mecon-firmware, sections 2, 3.3, 7 and 8) and its public vector ``iface_request``
(``fixtures/deployment_authority_public_v1.json``, copied unchanged; see ``fixtures/README.md``): the bytes, the
wrapper, the refusals, the key file's custody, the job number across a restart and after a ``replay``, the identical
bytes of a retry, and the running core's wiring of ``[signer]``.

Every key here is either the firmware's public test key (valid nowhere) or one generated in the test."""
from __future__ import annotations

import base64
import hashlib
import io
import json
import logging
import os
import pickle
import stat
from contextlib import redirect_stdout
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from helpers import make_cfg
from mecon_core import cli
from mecon_core import migrations as M
from mecon_core.app import build_broker
from mecon_core.config import BrokerConfig, BrokerUrl, ConfigError, SignerConfig, parse
from mecon_core.db import connect
from mecon_core.errors import StartRefused
from mecon_core.jobs import api as jobs_api
from mecon_core.jobs.service import NO_ENVELOPES
from mecon_core.jobs.signer import (BROKER_REQUEST_BOUND, DeviceSigner, KeyGenerationFailed, ManagerKey, SignerRefused,
                                    generate_key_file,
                                    load_manager_key, signed_message)
from mecon_core.service import Core

VECTORS = json.loads((Path(__file__).parent / "fixtures" / "deployment_authority_public_v1.json").read_text())
V = VECTORS["iface_request"]
INSTANCE_B = VECTORS["keys"]["instance b"]
NODE = VECTORS["keys"]["device node"]["public_key"]
IID = VECTORS["instance_ids"]["b"]
DEP = VECTORS["deployment_id"]
DEVICE = "dev-a"
T0 = 1_790_001_100
APPLY = {"op": "config.apply", "args": {"settings": {"name": "test.example"}}}


class Clock:
    def __init__(self, t: int = T0) -> None:
        self.t = t

    def __call__(self) -> int:
        return self.t


def vector_key() -> ManagerKey:
    return ManagerKey(bytes.fromhex(INSTANCE_B["seed_hex"]))


def signer(*, clock=None, nodes=None, nonce=None, revision: int = 2, key: ManagerKey | None = None) -> DeviceSigner:
    nodes = {DEVICE: NODE} if nodes is None else nodes
    # the firmware's vector issuer is not derived from its key, so the vector's own id is passed as the test-only issuer
    return DeviceSigner(key or vector_key(), deployment_id=DEP, authority_revision=revision,
                        node_key=nodes.get, clock=clock or Clock(), channel_nonce=nonce, _issuer_for_vector=IID)


def opened(wire: str) -> tuple[dict, dict]:
    w = json.loads(wire)
    return w, json.loads(w["body"])


def verify(wire: str, public_key: str) -> None:
    w = json.loads(wire)
    Ed25519PublicKey.from_public_bytes(bytes.fromhex(public_key)).verify(
        base64.b64decode(w["sig"], validate=True), b"MECON-DEVMSG-v1\x00iface\x00" + w["body"].encode("utf-8"))


# ---- the vector and the envelope -------------------------------------------------------------------------------------

def test_the_firmware_vector_is_reproduced_byte_for_byte():
    assert V["signer"] == "instance b" and V["suffix"] == "iface"
    s = signer()
    command = {"op": "config.apply", "args": {"values": {"name": "test.example"}}}
    body = s.body(DEVICE, "r-1", 1, command)
    assert signed_message(body).hex() == V["signed_bytes_hex"]
    assert s.sign(DEVICE, "r-1", 1, command) == V["wire"]
    assert s.public_key == INSTANCE_B["public_key"]
    verify(V["wire"], INSTANCE_B["public_key"])


def test_the_envelope_has_the_contracts_shape_and_order():
    wire = signer().sign(DEVICE, "rq-7", 42, APPLY)
    w, body = opened(wire)
    assert list(w) == ["mecon_auth", "issuer", "sig", "body"]
    assert w["mecon_auth"] == 1 and w["issuer"] == IID and len(w["sig"]) == 88 and w["sig"].endswith("==")
    assert list(body) == ["v", "id", "op", "args", "issuer", "deployment_id", "authority_revision", "issued_at",
                          "target_public_key", "job_id"]
    assert body == {"v": 1, "id": "rq-7", "op": "config.apply", "args": APPLY["args"], "issuer": IID,
                    "deployment_id": DEP, "authority_revision": 2, "issued_at": T0, "target_public_key": NODE,
                    "job_id": 42}
    assert " " not in w["body"]
    verify(wire, INSTANCE_B["public_key"])


def test_a_wrong_domain_or_suffix_does_not_verify():
    wire = signer().sign(DEVICE, "rq-7", 42, APPLY)
    w = json.loads(wire)
    pub = Ed25519PublicKey.from_public_bytes(bytes.fromhex(INSTANCE_B["public_key"]))
    sig = base64.b64decode(w["sig"])
    for wrong in (b"MECON-DEVMSG-v1\x00" + w["body"].encode(), b"MECON-DEVMSG-v1iface\x00" + w["body"].encode(),
                  b"MECON-UPLINK-v1\x00iface\x00" + w["body"].encode()):
        with pytest.raises(Exception):
            pub.verify(sig, wrong)


def test_non_ascii_arguments_are_signed_as_their_utf8_bytes():
    cmd = {"op": "config.apply", "args": {"settings": {"name": "Søren"}}}
    wire = signer().sign(DEVICE, "rq-1", 1, cmd)
    assert "Søren" in json.loads(wire)["body"]
    verify(wire, INSTANCE_B["public_key"])


def test_a_plain_read_carries_no_job_id_and_a_signed_op_must():
    _, body = opened(signer().sign(DEVICE, "rq-2", None, {"op": "job.get", "args": {"target_job_number": 1}}))
    assert "job_id" not in body and "channel_nonce" not in body
    for op in ("config.apply", "message.get", "device.reboot"):
        with pytest.raises(SignerRefused) as e:
            signer().sign(DEVICE, "rq-2", None, {"op": op, "args": {}})
        assert e.value.reason == "job_id_required"


@pytest.mark.parametrize("number", [0, 4294967295, 4294967296, -1, True, 1.0, "5"])
def test_a_job_id_outside_1_to_4294967294_is_refused(number):
    with pytest.raises(SignerRefused) as e:
        signer().sign(DEVICE, "rq-1", number, APPLY)
    assert e.value.reason == "job_id_out_of_range"


def test_the_largest_job_id_is_signed():
    assert opened(signer().sign(DEVICE, "rq-1", 4294967294, APPLY))[1]["job_id"] == 4294967294


# ---- the bound -------------------------------------------------------------------------------------------------------

def _padded(n: int) -> dict:
    return {"op": "config.apply", "args": {"settings": {"name": "x" * n}}}


def test_a_request_at_the_broker_bound_is_signed_and_one_byte_over_is_refused():
    s = signer()
    base = len(s.sign(DEVICE, "rq-1", 1, _padded(0)).encode())
    fits = _padded(BROKER_REQUEST_BOUND - base)
    assert len(s.sign(DEVICE, "rq-1", 1, fits).encode()) == BROKER_REQUEST_BOUND
    with pytest.raises(SignerRefused) as e:
        s.sign(DEVICE, "rq-1", 1, _padded(BROKER_REQUEST_BOUND - base + 1))
    assert e.value.reason == "too_large" and "1552 bytes" in str(e.value) and "never truncated" in str(e.value)


def test_an_escaped_argument_counts_at_its_escaped_size():
    s = signer()
    with pytest.raises(SignerRefused) as e:
        s.sign(DEVICE, "rq-1", 1, {"op": "config.apply", "args": {"settings": {"name": '"' * 400}}})
    assert e.value.reason == "too_large"


# ---- the device and the nonce ----------------------------------------------------------------------------------------

@pytest.mark.parametrize("nodes", [{}, {DEVICE: None}, {DEVICE: ""}, {DEVICE: "ab" * 31}, {DEVICE: NODE.upper()}])
def test_a_device_with_no_valid_node_key_is_refused_never_signed(nodes):
    with pytest.raises(SignerRefused) as e:
        signer(nodes=nodes).sign(DEVICE, "rq-1", 1, APPLY)
    assert e.value.reason == "unknown_device"


def test_the_target_is_each_devices_own_node_key():
    other = "11" * 32
    s = signer(nodes={DEVICE: NODE, "dev-b": other})
    assert opened(s.sign(DEVICE, "rq-1", 1, APPLY))[1]["target_public_key"] == NODE
    assert opened(s.sign("dev-b", "rq-2", 1, APPLY))[1]["target_public_key"] == other


@pytest.mark.parametrize("command", [
    {"op": "ble.pin.get", "args": {}}, {"op": "identity.key.export", "args": {}},
    {"op": "identity.rotate", "args": {}}, {"op": "sub.start", "args": {"stream": "logs"}},
    {"op": "sub.start", "args": {"stream": "rf"}}])
def test_a_sensitive_operation_is_refused_without_a_nonce_and_bound_to_one_with_it(command):
    with pytest.raises(SignerRefused) as e:
        signer().sign(DEVICE, "rq-1", 3, command)
    assert e.value.reason == "no_channel_nonce"
    with pytest.raises(SignerRefused):
        signer(nonce=lambda d: None).sign(DEVICE, "rq-1", 3, command)
    _, body = opened(signer(nonce=lambda d: "n-1").sign(DEVICE, "rq-1", 3, command))
    assert list(body)[-1] == "channel_nonce" and body["channel_nonce"] == "n-1"


def test_a_private_stream_needs_no_job_id_and_a_public_one_no_nonce():
    _, body = opened(signer(nonce=lambda d: "n-2").sign(DEVICE, "rq-1", None, {"op": "sub.start",
                                                                              "args": {"stream": "screen"}}))
    assert "job_id" not in body and body["channel_nonce"] == "n-2"
    _, body = opened(signer().sign(DEVICE, "rq-1", 4, {"op": "sub.start", "args": {"stream": "health"}}))
    assert "channel_nonce" not in body and body["job_id"] == 4


@pytest.mark.parametrize("rid, command", [("", APPLY), (None, APPLY), ("rq-1", {"args": {}}),
                                          ("rq-1", {"op": "config.apply", "args": []})])
def test_a_malformed_request_is_refused(rid, command):
    with pytest.raises(SignerRefused) as e:
        signer().sign(DEVICE, rid, 1, command)
    assert e.value.reason == "invalid_request"


# ---- the key file ----------------------------------------------------------------------------------------------------

def test_a_generated_key_file_is_mode_600_and_loads_to_the_same_key(tmp_path):
    p = str(tmp_path / "manager.key")
    key = generate_key_file(p)
    assert stat.S_IMODE(os.stat(p).st_mode) == 0o600
    text = Path(p).read_bytes()
    assert len(text) == 65 and text.endswith(b"\n")
    assert load_manager_key(p).public_key == key.public_key
    with pytest.raises(FileExistsError):
        generate_key_file(p)
    assert Path(p).read_bytes() == text


def test_a_key_file_with_mode_400_or_no_newline_is_accepted(tmp_path):
    p = tmp_path / "k"
    p.write_bytes(INSTANCE_B["seed_hex"].encode())
    p.chmod(0o400)
    assert load_manager_key(str(p)).public_key == INSTANCE_B["public_key"]


@pytest.mark.parametrize("mode", [0o644, 0o640, 0o604, 0o700, 0o610, 0o601])
def test_a_key_file_with_a_wider_mode_is_refused(tmp_path, mode):
    p = tmp_path / "k"
    p.write_bytes(INSTANCE_B["seed_hex"].encode() + b"\n")
    p.chmod(mode)
    with pytest.raises(ConfigError) as e:
        load_manager_key(str(p))
    assert "wider than 0600" in str(e.value)
    assert str(p) not in str(e.value) and INSTANCE_B["seed_hex"] not in str(e.value)


def test_a_symlink_to_a_good_key_file_is_refused(tmp_path):
    real = tmp_path / "real"
    real.write_bytes(INSTANCE_B["seed_hex"].encode())
    real.chmod(0o600)
    link = tmp_path / "link"
    link.symlink_to(real)
    with pytest.raises(ConfigError) as e:
        load_manager_key(str(link))
    assert "symbolic link" in str(e.value) and str(real) not in str(e.value)


def test_a_key_file_owned_by_another_user_is_refused(tmp_path):
    p = tmp_path / "k"
    p.write_bytes(INSTANCE_B["seed_hex"].encode())
    p.chmod(0o600)
    with pytest.raises(ConfigError) as e:
        load_manager_key(str(p), uid=os.geteuid() + 1)
    assert "not owned by the user the core runs as" in str(e.value)


def test_a_directory_a_fifo_a_missing_file_and_bad_content_are_refused(tmp_path):
    d = tmp_path / "dir"
    d.mkdir(mode=0o700)
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo, 0o600)
    with pytest.raises(ConfigError, match="not a regular file"):
        load_manager_key(str(d))
    with pytest.raises(ConfigError, match="not a regular file"):
        load_manager_key(str(fifo))
    with pytest.raises(ConfigError, match="no such file"):
        load_manager_key(str(tmp_path / "missing"))
    for content in (b"", INSTANCE_B["seed_hex"].upper().encode(), INSTANCE_B["seed_hex"][:-2].encode(),
                    INSTANCE_B["seed_hex"].encode() + b"\n\n", INSTANCE_B["seed_hex"].encode() + b"00"):
        p = tmp_path / "bad"
        p.write_bytes(content)
        p.chmod(0o600)
        with pytest.raises(ConfigError) as e:
            load_manager_key(str(p))
        assert "64 lowercase hex" in str(e.value) and INSTANCE_B["seed_hex"][:16] not in str(e.value).lower()


def test_the_key_never_shows_in_repr_str_pickle_or_a_refusal(caplog):
    caplog.set_level(logging.DEBUG)
    key, s = vector_key(), signer()
    seed = INSTANCE_B["seed_hex"]
    shown = [repr(key), str(key), repr(s), str(s), f"{key!r} {s}"]
    assert all(seed not in t and seed.upper() not in t for t in shown)
    assert INSTANCE_B["public_key"] in repr(key) and IID in repr(s)
    assert not hasattr(key, "__dict__")
    for obj in (key, s):
        with pytest.raises(TypeError):
            pickle.dumps(obj)
    with pytest.raises(SignerRefused) as e:
        signer(nodes={}).sign(DEVICE, "rq-1", 1, APPLY)
    assert seed not in str(e.value) and seed not in repr(e.value)
    assert seed not in caplog.text


def test_the_instance_id_is_the_first_16_bytes_of_the_sha256_of_the_public_key():
    key = ManagerKey(bytes(range(32)))
    pub = bytes.fromhex(key.public_key)
    assert len(pub) == 32 and key.instance_id == hashlib.sha256(pub).hexdigest()[:32]
    assert key.instance_id == hashlib.sha256(pub).digest()[:16].hex() and len(key.instance_id) == 32
    assert key.instance_id != hashlib.sha256(bytes(range(32))).hexdigest()[:32]  # not the hash of the seed
    # the firmware's vector issuer is not derived this way, which is why the vector test passes its own issuer
    assert ManagerKey(bytes.fromhex(INSTANCE_B["seed_hex"])).instance_id != IID
    assert DeviceSigner(key, deployment_id=DEP, authority_revision=1, node_key={}.get).instance_id == key.instance_id


def test_a_signer_signs_as_its_keys_own_instance_id():
    key = vector_key()
    s = DeviceSigner(key, deployment_id=DEP, authority_revision=2, node_key={DEVICE: NODE}.get, clock=Clock())
    w, body = opened(s.sign(DEVICE, "rq-1", 1, APPLY))
    assert w["issuer"] == body["issuer"] == key.instance_id != IID


def test_keygen_draws_again_until_the_six_byte_prefix_is_free(tmp_path, monkeypatch):
    seeds = iter([bytes([1]) * 32, bytes([2]) * 32, bytes([3]) * 32])
    monkeypatch.setattr("mecon_core.jobs.signer.Ed25519PrivateKey.generate",
                        staticmethod(lambda: Ed25519PrivateKey.from_private_bytes(next(seeds))))
    first, second = ManagerKey(bytes([1]) * 32).instance_id, ManagerKey(bytes([2]) * 32).instance_id
    path = str(tmp_path / "k")
    key = generate_key_file(path, [first.upper(), second[:12] + "00" * 10])
    assert key.instance_id == ManagerKey(bytes([3]) * 32).instance_id
    assert load_manager_key(path).instance_id == key.instance_id


def test_keygen_gives_up_after_16_tries_and_writes_no_file(tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr("mecon_core.jobs.signer.Ed25519PrivateKey.generate",
                        staticmethod(lambda: calls.append(1) or Ed25519PrivateKey.from_private_bytes(bytes([9]) * 32)))
    path = tmp_path / "k"
    with pytest.raises(KeyGenerationFailed):
        generate_key_file(str(path), [ManagerKey(bytes([9]) * 32).instance_id])
    assert len(calls) == 16 and not path.exists()


# ---- the job number and the store ------------------------------------------------------------------------------------

class World:
    """Authority for the store: every caller may run any op on the one Companion."""

    def role(self, device: str) -> str | None:
        return "companion" if device == DEVICE else None

    def allowed(self, caller: str, device: str) -> bool:
        return device == DEVICE


class Counting:
    def __init__(self, inner: DeviceSigner) -> None:
        self.inner, self.calls = inner, 0

    def sign(self, *a) -> str:
        self.calls += 1
        return self.inner.sign(*a)


class Rig:
    def __init__(self, path: str, *, nodes=None, settings=jobs_api.DEFAULTS) -> None:
        self.path, self.clock, self.settings = path, Clock(), settings
        self.signer = Counting(signer(clock=self.clock, nodes=nodes))
        conn = connect(path)
        M.ensure_framework(conn)
        M.up(conn, jobs_api.MODULE)
        conn.close()
        self.open()

    def open(self) -> None:
        self.conn = connect(self.path)
        self.store = jobs_api.JobStore(self.conn, clock=self.clock, authority=World(), signer=self.signer,
                                       settings=self.settings)

    def restart(self) -> None:
        self.conn.close()
        self.open()

    def job(self, command: dict = APPLY) -> str:
        a = self.store.create("acc_1", {"device": DEVICE, "command": command})
        assert a.response["outcome"] == "created", a.response
        return a.response["job_id"]

    def deliver(self, job: str):
        assert self.store.claim("w", job).response["outcome"] == "claimed"
        return self.store.deliver("w", job)

    def body(self, handover: dict) -> dict:
        return opened(handover["bytes"])[1]

    def answer(self, handover: dict, **r) -> dict:
        return self.store.device_answer({"signed_by": DEVICE, "request_id": handover["request_id"],
                                         "job_number": handover["job_number"], **r}).response


@pytest.fixture
def rig(tmp_path):
    r = Rig(str(tmp_path / "jobs.sqlite3"))
    yield r
    r.conn.close()


def test_the_job_id_is_the_stores_per_device_number_and_increases_across_a_restart(rig):
    first = rig.deliver(rig.job()).deliveries[0]
    assert rig.body(first)["job_id"] == first["job_number"] == 1
    rig.restart()
    second = rig.deliver(rig.job()).deliveries[0]
    assert rig.body(second)["job_id"] == second["job_number"] == 2
    rig.restart()
    assert rig.conn.execute("SELECT last FROM jobs_device_numbers WHERE device = ?", (DEVICE,)).fetchone()[0] == 2
    third = rig.deliver(rig.job()).deliveries[0]
    assert rig.body(third)["job_id"] == 3
    for h in (first, second, third):
        verify(h["bytes"], INSTANCE_B["public_key"])


def test_after_a_replay_refusal_the_new_attempt_is_signed_above_the_mark(rig):
    job = rig.job()
    first = rig.deliver(job).deliveries[0]
    rig.clock.t += 5
    assert rig.answer(first, status="refused", error="replay", mark=300) == {"outcome": "applied"}
    again = rig.store.deliver("w", job)
    assert again.response["outcome"] == "delivered"
    h = again.deliveries[0]
    assert rig.body(h)["job_id"] == h["job_number"] == 301 and h["request_id"] != first["request_id"]
    assert rig.body(h)["issued_at"] == T0 + 5 and h["bytes"] != first["bytes"]
    # the next new job continues above the mark too
    assert rig.body(rig.deliver(rig.job()).deliveries[0])["job_id"] == 302


def test_a_mark_at_the_last_job_id_leaves_nothing_to_sign(rig):
    job = rig.job()
    first = rig.deliver(job).deliveries[0]
    rig.answer(first, status="refused", error="replay", mark=4294967294)
    before = rig.conn.execute("SELECT count(*) FROM jobs_attempts").fetchone()[0]
    with pytest.raises(SignerRefused) as e:
        rig.store.deliver("w", job)
    assert e.value.reason == "job_id_out_of_range"
    assert rig.conn.execute("SELECT count(*) FROM jobs_attempts").fetchone()[0] == before
    assert rig.conn.execute("SELECT last FROM jobs_device_numbers").fetchone()[0] == 4294967294


def test_a_retry_resends_the_stored_bytes_and_never_signs_again(rig):
    job = rig.job()
    first = rig.deliver(job).deliveries[0]
    assert rig.signer.calls == 1
    rig.clock.t += rig.settings.redeliver_s + 30  # a new signing would carry another issued_at
    again = rig.deliver(job)
    assert again.response["outcome"] == "redelivered"
    assert again.deliveries[0]["bytes"] == first["bytes"] and rig.signer.calls == 1
    rig.restart()  # and after a restart, from the stored row
    rig.clock.t += rig.settings.redeliver_s
    third = rig.deliver(job)
    assert third.response["outcome"] == "redelivered" and third.deliveries[0]["bytes"] == first["bytes"]
    assert rig.signer.calls == 1


def test_an_unknown_device_is_refused_and_nothing_is_stored(tmp_path):
    r = Rig(str(tmp_path / "jobs.sqlite3"), nodes={})
    try:
        job = r.job()
        r.store.claim("w", job)
        with pytest.raises(SignerRefused) as e:
            r.store.deliver("w", job)
        assert e.value.reason == "unknown_device"
        assert r.conn.execute("SELECT count(*) FROM jobs_attempts").fetchone()[0] == 0
        assert r.conn.execute("SELECT count(*) FROM jobs_device_numbers").fetchone()[0] == 0
    finally:
        r.conn.close()


def test_the_database_never_holds_the_key(rig):
    rig.deliver(rig.job())
    rig.conn.close()
    raw = Path(rig.path).read_bytes() + (Path(rig.path + "-wal").read_bytes() if Path(rig.path + "-wal").exists()
                                         else b"")
    seed = bytes.fromhex(INSTANCE_B["seed_hex"])
    assert seed not in raw and INSTANCE_B["seed_hex"].encode() not in raw
    rig.open()


# ---- the running core ------------------------------------------------------------------------------------------------

def key_file(tmp_path, mode: int = 0o600) -> str:
    p = tmp_path / "manager.key"
    p.write_bytes(INSTANCE_B["seed_hex"].encode() + b"\n")
    p.chmod(mode)
    return str(p)


def broker_cfg(tmp_path) -> BrokerConfig:
    cred = tmp_path / "broker-credential"
    cred.write_text("made-up-broker-credential\n")
    cred.chmod(0o600)
    return BrokerConfig(brokers=(BrokerUrl("cloud:8883", "cloud", 8883, True, False),), login="backend-test",
                        credential_file=str(cred))


def signer_cfg(path: str) -> SignerConfig:
    return SignerConfig(manager_key_file=path, deployment_id=DEP, authority_revision=2)


def core_with(tmp_path, **kw) -> Core:
    return Core(make_cfg(tmp_path, **kw), clock=lambda: 1_800_000_000).open()


def no_link(url, cfg, transport):
    return object()


def test_a_core_with_broker_and_signer_builds_the_device_signer(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    core = core_with(tmp_path, broker=broker_cfg(tmp_path), signer=signer_cfg(key_file(tmp_path)))
    try:
        svc = build_broker(core, link=no_link)
        s = svc.envelopes.signer
        assert isinstance(s, jobs_api.DeviceSigner) and s.public_key == INSTANCE_B["public_key"]
        assert isinstance(svc.envelopes.verifier, jobs_api.DeviceVerifier)
        assert isinstance(svc.envelopes.device_ids, jobs_api.DeviceTopicIds)
        with pytest.raises(SignerRefused) as e:  # no enrolled device: its node key is read from the devices module
            s.sign("dev_unknown", "rq-1", 1, APPLY)
        assert e.value.reason == "unknown_device"
    finally:
        core.close()
    assert INSTANCE_B["seed_hex"] not in caplog.text


def test_a_core_with_broker_and_no_signer_still_refuses(tmp_path):
    core = core_with(tmp_path, broker=broker_cfg(tmp_path))
    try:
        with pytest.raises(StartRefused) as e:
            build_broker(core, link=no_link)
        assert str(e.value) == NO_ENVELOPES
    finally:
        core.close()


@pytest.mark.parametrize("with_broker", [True, False])
def test_an_open_key_file_refuses_the_start_naming_only_the_key(tmp_path, with_broker):
    path = key_file(tmp_path, 0o644)
    core = core_with(tmp_path, broker=broker_cfg(tmp_path) if with_broker else None, signer=signer_cfg(path))
    try:
        with pytest.raises(StartRefused) as e:
            build_broker(core, link=no_link)
        assert "signer.manager_key_file" in str(e.value)
        assert path not in str(e.value) and INSTANCE_B["seed_hex"] not in str(e.value)
    finally:
        core.close()


def test_the_signer_config_is_parsed_and_checked():
    base = 'config_version = 1\n[storage]\ndata_dir = "/d"\n[signer]\nmanager_key_file = "/run/k"\n'
    ok = base + f'deployment_id = "{DEP}"\nauthority_revision = 3\n'
    import tomllib
    cfg = parse(tomllib.loads(ok))
    assert cfg.signer == SignerConfig("/run/k", DEP, 3)
    assert parse(tomllib.loads('config_version = 1\n[storage]\ndata_dir = "/d"\n')).signer is None
    for bad, msg in ((ok + f'instance_id = "{IID}"\n', "signer.instance_id is no longer set"),
                     (ok.replace(DEP, DEP.upper()), "signer.deployment_id is not 32 lowercase hex"),
                     (ok.replace(DEP, DEP[:-1]), "signer.deployment_id is not 32 lowercase hex"),
                     (ok.replace("authority_revision = 3", "authority_revision = 0"), "outside"),
                     (ok.replace('manager_key_file = "/run/k"\n', ""), "signer.manager_key_file is missing"),
                     (ok + 'manager_key = "x"\n', "unknown config keys in [signer]")):
        with pytest.raises(ConfigError, match=msg.replace("[", r"\[").replace("]", r"\]")):
            parse(tomllib.loads(bad))


def test_the_operator_command_makes_a_key_file_and_prints_only_public_values(tmp_path):
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(f'config_version = 1\n[storage]\ndata_dir = "{tmp_path / "data"}"\n[signer]\n'
                        f'manager_key_file = "{tmp_path / "unused"}"\n'
                        f'deployment_id = "{DEP}"\nauthority_revision = 1\n')
    out_file = str(tmp_path / "new.key")
    buf = io.StringIO()
    with redirect_stdout(buf):
        rc = cli.main(["--config", str(cfg_path), "signer", "keygen", out_file, "--avoid", "ab" * 16])
    assert rc == 0
    printed = json.loads(buf.getvalue())
    assert sorted(printed) == ["instance_id", "public_key"]
    assert len(printed["instance_id"]) == 32 and printed["instance_id"][:12] != "ab" * 6
    assert stat.S_IMODE(os.stat(out_file).st_mode) == 0o600
    key = load_manager_key(out_file)
    assert printed["public_key"] == key.public_key and printed["instance_id"] == key.instance_id
    assert printed["instance_id"] == hashlib.sha256(bytes.fromhex(key.public_key)).hexdigest()[:32]
    assert Path(out_file).read_text().strip() not in buf.getvalue()
    buf = io.StringIO()
    with redirect_stdout(buf):
        assert cli.main(["--config", str(cfg_path), "signer", "keygen", out_file]) == 1
    assert buf.getvalue() == "" and load_manager_key(out_file).public_key == key.public_key


def test_the_worker_logs_a_refused_signing_once_and_keeps_delivering_the_rest(tmp_path, caplog):
    from broker_world import World as BrokerWorld
    from mecon_core.jobs.worker import BrokerWorker

    caplog.set_level(logging.DEBUG, logger="mecon_core.jobs.worker")
    w = BrokerWorld(str(tmp_path / "core.sqlite3"))
    try:
        s = signer(clock=w.clock, nodes={w.rpt: NODE})  # the Companion has no node key on record
        w.worker = BrokerWorker(w.write, w.transport, signer=s, clock=w.clock)
        w.store = w.worker.store
        w.attach()
        w.devices[w.dev].connect("cloud")
        w.devices[w.rpt].connect("cloud")
        refused, sent = w.job(), w.job(dev=w.rpt)
        assert w.worker.step() == [{"outcome": "published", "broker": "cloud"}]
        w.worker.step()
        assert caplog.text.count(f"job {refused} not delivered") == 1 and "unknown_device" in caplog.text
        assert w.view(refused)["attempts"] == [] and w.view(refused)["state"] == "accepted"
        [m] = w.reqs()
        assert opened(m["payload"].decode())[1]["target_public_key"] == NODE
        assert w.view(sent)["state"] == "dispatched"
        assert INSTANCE_B["seed_hex"] not in caplog.text
    finally:
        w.conn.close()


def test_debug_is_a_private_stream_signed_with_the_nonce_alone():
    with pytest.raises(SignerRefused) as e:
        signer().sign(DEVICE, "rq-1", None, {"op": "sub.start", "args": {"stream": "debug"}})
    assert e.value.reason == "no_channel_nonce"
    wire = signer(nonce=lambda d: "n0nce-for-this-link").sign(DEVICE, "rq-1", None,
                                                             {"op": "sub.start", "args": {"stream": "debug"}})
    _, body = opened(wire)
    assert "job_id" not in body and list(body)[-1] == "channel_nonce" and body["channel_nonce"] == "n0nce-for-this-link"
    # the stop carries a job id and no nonce
    _, body = opened(signer().sign(DEVICE, "rq-2", 5, {"op": "sub.stop", "args": {"stream": "debug"}}))
    assert body["job_id"] == 5 and "channel_nonce" not in body


def test_nonce_of_reads_the_nonce_a_wire_carries_and_nothing_from_anything_else():
    s = signer(nonce=lambda d: "n-9")
    with_nonce = s.sign(DEVICE, "rq-1", 3, {"op": "ble.pin.get", "args": {}})
    without = s.sign(DEVICE, "rq-2", 4, APPLY)
    assert DeviceSigner.nonce_of(with_nonce) == "n-9" and s.nonce_of(without) is None
    for junk in ["", "{", "[]", "null", "7", json.dumps({"body": "x"}), json.dumps({"body": "[1]"}),
                 json.dumps({"body": json.dumps({"channel_nonce": ""})}),
                 json.dumps({"body": json.dumps({"channel_nonce": 5})}), json.dumps({"channel_nonce": "top-level"})]:
        assert DeviceSigner.nonce_of(junk) is None, junk


@pytest.mark.parametrize("job_number, command, fields", [
    # the firmware's DEBUG contract: sub.start of the private stream carries the link's nonce (a job id the device does
    # not need is harmless, AUTHORITY 7.1), sub.stop a job id alone, and each debug.list and diag.wifi.scan page both
    (None, {"op": "sub.start", "args": {"stream": "debug", "lifetime_s": 60}}, {"channel_nonce"}),
    (7, {"op": "sub.start", "args": {"stream": "debug", "lifetime_s": 60}}, {"job_id", "channel_nonce"}),
    (8, {"op": "sub.stop", "args": {"stream": "debug"}}, {"job_id"}),
    (9, {"op": "debug.list", "args": {"boot": "previous", "from": 0}}, {"job_id", "channel_nonce"}),
    (10, {"op": "diag.wifi.scan", "args": {"fresh": True, "from": 16}}, {"job_id", "channel_nonce"}),
], ids=["start-plain", "start-numbered", "stop", "list", "scan"])
def test_each_debug_operation_carries_exactly_the_authority_fields_the_firmware_contract_names(job_number, command,
                                                                                               fields):
    _, body = opened(signer(nonce=lambda d: "n-link").sign(DEVICE, "rq-1", job_number, command))
    assert {k for k in ("job_id", "channel_nonce") if k in body} == fields
    assert body["op"] == command["op"] and body["args"] == command["args"]
    if "job_id" in fields:
        assert body["job_id"] == job_number
    if "channel_nonce" in fields:
        assert body["channel_nonce"] == "n-link" and list(body)[-1] == "channel_nonce"


@pytest.mark.parametrize("job_number, command", [
    (9, {"op": "debug.list", "args": {"boot": "this"}}), (10, {"op": "diag.wifi.scan", "args": {}}),
    (None, {"op": "debug.list", "args": {"boot": "this"}}), (None, {"op": "diag.wifi.scan", "args": {}}),
])
def test_a_debug_read_is_refused_without_the_links_nonce_and_without_a_job_id(job_number, command):
    with pytest.raises(SignerRefused) as e:
        signer().sign(DEVICE, "rq-1", job_number, command)
    assert e.value.reason == ("no_channel_nonce" if job_number is not None else "job_id_required")
    with pytest.raises(SignerRefused) as e:
        signer(nonce=lambda d: "n-link").sign(DEVICE, "rq-1", None, command)
    assert e.value.reason == "job_id_required"
