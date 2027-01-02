"""Enrolment in the devices module (``devices.enrolment``, ``devices.proofs``) and the two jobs ports it feeds
(``jobs.device_ports.DeviceTopicIds`` and ``DeviceVerifier``), against a real SQLite core with every module at its head.

The contract's own cases are replayed in ``test_devices_enrolment_cases.py``. Here: the firmware's public vectors
(its authority contract, sections 3.4 and 3.5, as contracts/device-management/v1 carries them), the nonce drawn from
a CSPRNG, the schema's guarantees below the code (one device id and one node key per Deployment, the hex forms, a
spent nonce), and what an enrolled device gives the jobs module: its own id on the topics and a ``resp`` envelope
opened with its own enrolled key. Every key here is the firmware's published test key or made up for the test.
"""
from __future__ import annotations

import base64
import json
import sqlite3

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from devices_helpers import T0, account, fleet, member, migrated, tx
from mecon_core.db import transaction
from mecon_core.devices import api as devices_api
from mecon_core.devices import enrolment as E
from mecon_core.devices import proofs
from mecon_core.devices import store as dstore
from mecon_core.jobs.device_ports import DeviceReach, DeviceTopicIds, DeviceVerifier

# The firmware's public test seeds ("never valid anywhere"), the device id of its vectors, and the vectors.
FW_DEVICE_NODE = "dfcf5dd8bea5eb69a6c9f3b6aec86e0b28cb8b7af326d7384808cc32f9d30c58"
FW_INSTANCE_A = "6c6d7282822217ba84348f7f2bfb32c03d51049ec02746c6fe5408a9b0c0e435"
FW_UID = "00112233445566778899aabbccddeeff"
VEC_NONCE = ("r-7.nonce_A",
             "6wfM1vPbP0d986+f+WnvrYDUaoBl69qpJKZm9DLTTREC8vz9AilKH4Ox3T1NSU1Nj8GHNiDx/zVo/2+99FNRDw==")
VEC_FOREIGN = "hm1lYTpb990NmpETs6fu/zTUC0HkmbI5Efpv9+yfMEmoqcShH1veuII1VUwcvb51PBxHJDwCeMXJtwwEVdK1Bg=="
VEC_UPLINK = ('{"v":1,"id":"r-1","status":"ok","result":{"complete":true},"op":"config.apply","job_id":1,'
              '"usig_boot":7,"usig_seq":13,"usig":"YnT/xY4gijYtrOwvQ8U6olAdOelH7g6b8mtwOsjJ6cpunuMQ9Vx6+N/IlcPn73CJh'
              'mKvyQj7oUbFuSSjtF+eCw=="}')
VEC_UPLINK_SIGNED_HEX = ("4d45434f4e2d55504c494e4b2d763100726573756c74007b2276223a312c226964223a22722d31222c227374617475"
                         "73223a226f6b222c22726573756c74223a7b22636f6d706c657465223a747275657d2c226f70223a22636f6e666967"
                         "2e6170706c79222c226a6f625f6964223a312c22757369675f626f6f74223a372c22757369675f736571223a31337d")
VEC_FOREIGN_SIGNED_HEX = ("4d45434f4e2d44455649442d76310000112233445566778899aabbccddeeff0a4fd2193efbe65b1de067cfe0f653f1c"
                          "7172d897dd9741de055779963397ea6")


class Key:
    """An Ed25519 key from a seed: the firmware's test seeds, or one made up here."""

    def __init__(self, seed_hex: str) -> None:
        self.priv = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(seed_hex))
        self.public = self.priv.public_key().public_bytes(serialization.Encoding.Raw,
                                                          serialization.PublicFormat.Raw).hex()

    def sign(self, message: bytes) -> str:
        return base64.b64encode(self.priv.sign(message)).decode("ascii")

    def bind(self, uid: str, nonce: str) -> str:
        return self.sign(proofs.binding_message(uid, self.public, nonce))

    def result(self, members: dict) -> str:
        """A signed result as the firmware sends it: the members in order, then ``usig`` as the very last."""
        text = json.dumps(members, separators=(",", ":"))
        return text[:-1] + ',"usig":"' + self.sign(proofs.result_message(text)) + '"}'


NODE, INSTANCE = Key(FW_DEVICE_NODE), Key(FW_INSTANCE_A)
MADE_UP = Key("11" * 32)
DEPLOYMENT = {"deployment_id": "dep-test-1", "deployment_name": "Test deployment", "dak": "ab" * 32,
              "authority_epoch": 1, "authority_set": '{"v":1}', "authority_set_sig": "A" * 86 + "==",
              "broker": {"profile": 1, "role": "primary", "keys": {"host": "broker.example.invalid", "port": 8883,
                                                                   "tls": True}, "fingerprint": "made-up"}}


# ---- the firmware's vectors ------------------------------------------------------------------------------------------

def test_the_firmware_vectors_verify_and_the_foreign_binding_does_not_bind_the_device():
    assert NODE.public == "c78ad1f42ff649e780aaa83b3c9eb160e670f133c93109594335b9069f5b46fe"
    nonce, sig = VEC_NONCE
    assert proofs._verify(NODE.public, proofs.binding_message(FW_UID, NODE.public, nonce), sig)
    # device_id_binding_foreign: instance a's valid signature over the device's id and its own key, with no nonce
    assert proofs.binding_message(FW_UID, INSTANCE.public, "").hex() == VEC_FOREIGN_SIGNED_HEX
    assert proofs._verify(INSTANCE.public, bytes.fromhex(VEC_FOREIGN_SIGNED_HEX), VEC_FOREIGN)
    for key in (NODE.public, INSTANCE.public):
        for n in ("", nonce, "0" * 32):
            assert not proofs._verify(key, proofs.binding_message(FW_UID, NODE.public, n), VEC_FOREIGN)
    # uplink_result: the device node's signed result, the bytes as the vector gives them
    assert proofs.result_message(VEC_UPLINK[:VEC_UPLINK.index(',"usig":')] + "}").hex() == VEC_UPLINK_SIGNED_HEX
    assert proofs.open_signed_result(VEC_UPLINK, NODE.public)["result"] == {"complete": True}
    assert proofs.open_signed_result(VEC_UPLINK, INSTANCE.public) is None
    assert proofs.open_signed_result(VEC_UPLINK.replace('"job_id":1', '"job_id":2'), NODE.public) is None
    assert proofs.open_signed_result(VEC_UPLINK.replace("usig", "xsig"), NODE.public) is None


def test_a_binding_verifies_only_for_its_own_id_key_and_nonce():
    nonce = "0f" * 16
    sig = MADE_UP.bind(FW_UID, nonce)
    assert proofs.binding_ok(FW_UID, MADE_UP.public, nonce, sig)
    assert not proofs.binding_ok(FW_UID, MADE_UP.public, "1f" * 16, sig)              # another nonce
    assert not proofs.binding_ok("ff" * 16, MADE_UP.public, nonce, sig)               # another device id
    assert not proofs.binding_ok(FW_UID, NODE.public, nonce, sig)                     # another key
    assert not proofs.binding_ok(FW_UID, MADE_UP.public, nonce, NODE.bind(FW_UID, nonce))  # signed by another key
    assert not proofs.binding_ok(FW_UID.upper(), MADE_UP.public, nonce, sig)
    assert not proofs.binding_ok(FW_UID, MADE_UP.public, nonce, sig[:-2] + "A=")


# ---- an enrolment, end to end, on the store ---------------------------------------------------------------------------

class World:
    def __init__(self, path: str) -> None:
        self.conn = c = migrated(path)
        with transaction(c):
            self.owner, self.user, self.other = account(c, "owner"), account(c, "user"), account(c, "other")
        self.fleet = fleet(c, self.owner)
        member(c, self.fleet, self.user)
        self.en = devices_api.Enrolments("peer-test", DEPLOYMENT)
        self.now = T0

    def do(self, op: str, *args) -> tuple[int, dict]:
        try:
            return tx(self.conn, getattr(self.en, op), *args, self.now)
        except E.Refused as r:
            return E.error(r.code)

    def open(self, assign_to: str | None = None, key: str = "k1") -> dict:
        body = {"role": "companion", **({"assign_to": assign_to} if assign_to else {})}
        status, out = self.do("create", self.owner, self.fleet, key, body)
        assert status == 201, out
        return out

    def bind_body(self, out: dict, key: Key, uid: str, transport: str = "usb",
                  caps: tuple = ("health.read",)) -> dict:
        return {"fleet_id": self.fleet, "binding_nonce": out["binding_nonce"], "connection": {"transport": transport},
                "device": {"device_uid": uid, "node_key": key.public,
                           "device_id_sig_nonce": key.bind(uid, out["binding_nonce"]), "hardware": "Test board",
                           "role": "companion", "deployment_state": "none", "firmware_version": "0.4.0",
                           "capabilities": list(caps)}}

    def read_back(self, key: Key, uid: str, **over) -> dict:
        result = {"state": "provisioned", "device_id": uid, "node_key": key.public, "deployment_id": "dep-test-1",
                  "provision_revision": 1, **over}
        return {"outcome": "provisioned", "read_back": key.result({"v": 1, "id": "r-1", "status": "ok",
                                                                   "result": result, "op": "deployment.provision",
                                                                   "usig_boot": 3, "usig_seq": 9})}

    def enrol(self, key: Key, uid: str, who: str | None = None) -> str:
        who = who or self.owner
        out = self.open(None if who == self.owner else who, key=f"k-{uid}")
        status, bound = self.do("bind", who, out["enrolment_id"], self.bind_body(out, key, uid))
        assert status == 200, bound
        status, done = self.do("confirm", who, out["enrolment_id"], self.read_back(key, uid))
        assert status == 200 and done["state"] == "completed", done
        return done["device_id"]


@pytest.fixture
def w(tmp_path):
    world = World(str(tmp_path / "core.sqlite3"))
    yield world
    world.conn.close()


def test_an_enrolled_device_keeps_its_own_id_its_node_key_and_the_binding_proof(w):
    out = w.open(w.user)
    nonce = out["binding_nonce"]
    status, bound = w.do("bind", w.user, out["enrolment_id"], w.bind_body(out, MADE_UP, FW_UID))
    assert status == 200 and bound["provisioning"]["deployment"]["node_public_key"] == MADE_UP.public
    assert json.loads(bound["provisioning"]["deployment_text"]) == bound["provisioning"]["deployment"]
    device = bound["device_id"]
    status, done = w.do("confirm", w.user, out["enrolment_id"], w.read_back(MADE_UP, FW_UID))
    assert status == 200 and done["state"] == "completed" and done["job"]["state"] == "succeeded"
    row = w.conn.execute("SELECT device_uid, node_key, binding_nonce, binding_sig, usig_boot, usig_seq "
                         "FROM devices_identities WHERE device_id = ?", (device,)).fetchone()
    assert row[:3] == (FW_UID, MADE_UP.public, nonce) and proofs.binding_ok(row[0], row[1], row[2], row[3])
    assert row[4:] == (3, 9)
    assert devices_api.device_identity(w.conn, device) == {"device_uid": FW_UID, "node_key": MADE_UP.public}
    assert w.conn.execute("SELECT account_id FROM devices_assignments WHERE device_id = ? AND ended_at IS NULL",
                          (device,)).fetchone()[0] == w.user


def test_a_device_that_lists_no_mqtt_anchor_gets_no_broker_steps_and_no_broker_roles(w):
    out = w.open(w.user)
    status, lora = w.do("bind", w.user, out["enrolment_id"], w.bind_body(out, MADE_UP, FW_UID))
    p = lora["provisioning"]
    assert status == 200 and p["before"] == [] and "broker_roles" not in p["deployment"]
    assert json.loads(p["deployment_text"]) == p["deployment"]
    assert p["deployment"]["node_public_key"] == MADE_UP.public and lora["state"] == "bound"
    status, again = w.do("bind", w.user, out["enrolment_id"], w.bind_body(out, MADE_UP, FW_UID))
    assert status == 200 and again == lora  # the same bytes for a repeat
    status, done = w.do("confirm", w.user, out["enrolment_id"], w.read_back(MADE_UP, FW_UID))
    assert status == 200 and done["state"] == "completed"
    # a device that lists it gets the steps and the roles, as before
    other = Key("33" * 32)
    out2 = w.open(w.user, key="k-2")
    status, mq = w.do("bind", w.user, out2["enrolment_id"],
                      w.bind_body(out2, other, "e" * 32, caps=("health.read", "mqtt.profile.anchor")))
    p2 = mq["provisioning"]
    assert status == 200 and [s["kind"] for s in p2["before"]] == ["broker_profile", "ca_anchor"]
    assert p2["deployment"]["broker_roles"] == [{"profile": 1, "role": "primary"}]


def test_a_bind_takes_the_whole_hello_up_to_256_capabilities_and_reads_all_of_it(w):
    fill = tuple(f"x.cap{i}" for i in range(254))
    out = w.open(w.user)
    status, over = w.do("bind", w.user, out["enrolment_id"],
                        w.bind_body(out, MADE_UP, FW_UID, caps=fill + ("x.a", "x.b", "mqtt.profile.anchor")))
    assert status == 422 and over["code"] == "invalid_value"  # 257
    status, mq = w.do("bind", w.user, out["enrolment_id"],
                      w.bind_body(out, MADE_UP, FW_UID, caps=fill + ("x.a", "mqtt.profile.anchor")))  # 256, anchor last
    assert status == 200 and [s["kind"] for s in mq["provisioning"]["before"]] == ["broker_profile", "ca_anchor"]


def test_the_nonce_is_drawn_fresh_for_each_enrolment(w):
    nonces = {w.open(key=f"k{i}")["binding_nonce"] for i in range(4)}
    assert len(nonces) == 4 and all(proofs.NONCE.fullmatch(n) for n in nonces)


def test_a_nonce_is_spent_by_the_bind_and_a_second_device_cannot_use_it(w):
    out = w.open()
    assert w.do("bind", w.owner, out["enrolment_id"], w.bind_body(out, MADE_UP, FW_UID))[0] == 200
    other = Key("22" * 32)
    status, err = w.do("bind", w.owner, out["enrolment_id"], w.bind_body(out, other, "ab" * 16))
    assert (status, err["code"]) == (409, "enrolment_state")
    # below the code: a bound enrolment never goes back to open, nor binds again
    with pytest.raises(sqlite3.IntegrityError, match="enrolment_state"):
        tx(w.conn, lambda c: c.execute("UPDATE devices_enrolments SET state = 'open' WHERE enrolment_id = ?",
                                       (out["enrolment_id"],)))
    with pytest.raises(sqlite3.IntegrityError, match="enrolment_state"):
        tx(w.conn, lambda c: c.execute("UPDATE devices_enrolments SET state = 'bound' WHERE enrolment_id = ?",
                                       (out["enrolment_id"],)))


def test_a_binding_by_another_key_or_for_another_nonce_is_refused(w):
    out = w.open()
    body = w.bind_body(out, MADE_UP, FW_UID)
    body["device"]["device_id_sig_nonce"] = NODE.bind(FW_UID, out["binding_nonce"])  # a foreign key's signature
    assert w.do("bind", w.owner, out["enrolment_id"], body)[1]["code"] == "binding_invalid"
    body = w.bind_body(out, MADE_UP, FW_UID)
    body["device"]["device_id_sig_nonce"] = MADE_UP.bind(FW_UID, "ab" * 16)  # signed for another nonce
    assert w.do("bind", w.owner, out["enrolment_id"], body)[1]["code"] == "binding_invalid"
    assert w.conn.execute("SELECT state FROM devices_enrolments").fetchone()[0] == "open"


def test_one_device_id_one_key_whichever_comes_second(w):
    w.enrol(MADE_UP, FW_UID)
    for key, uid in ((Key("33" * 32), FW_UID), (MADE_UP, "cd" * 16)):  # the same id, another key; the same key
        out = w.open(key=f"k-again-{uid}-{key.public[:4]}")
        status, err = w.do("bind", w.owner, out["enrolment_id"], w.bind_body(out, key, uid))
        assert (status, err["code"]) == (409, "already_enrolled")


def test_the_schema_holds_one_device_id_and_one_node_key_below_the_code(w):
    first = w.enrol(MADE_UP, FW_UID)

    def add(uid, key, enrolment):
        def run(c):
            dev = dstore.add_device(c, w.fleet, "companion", "x", w.now)
            c.execute("INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, "
                      "enrolment_id, usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)",
                      (dev, uid, key, "0" * 32, "A" * 86 + "==", enrolment, w.now))
        tx(w.conn, run)
    with pytest.raises(sqlite3.IntegrityError, match="device_uid"):
        add(FW_UID, "44" * 32, "e-x1")
    with pytest.raises(sqlite3.IntegrityError, match="node_key"):
        add("ef" * 16, MADE_UP.public, "e-x2")
    for uid, key in ((FW_UID.upper(), "55" * 32), ("ab" * 15, "66" * 32), ("ef" * 16, "77" * 31)):
        with pytest.raises(sqlite3.IntegrityError, match="CHECK"):
            add(uid, key, "e-x3")
    with pytest.raises(sqlite3.IntegrityError, match="identity_fixed"):
        tx(w.conn, lambda c: c.execute("UPDATE devices_identities SET node_key = ? WHERE device_id = ?",
                                       ("88" * 32, first)))


def test_two_bound_enrolments_cannot_hold_one_key_or_one_id(w):
    a, b = w.open(key="a"), w.open(key="b")
    assert w.do("bind", w.owner, a["enrolment_id"], w.bind_body(a, MADE_UP, FW_UID))[0] == 200
    for key, uid in ((MADE_UP, "cd" * 16), (Key("99" * 32), FW_UID)):
        with pytest.raises(sqlite3.IntegrityError, match="UNIQUE"):
            tx(w.conn, lambda c: c.execute(
                "UPDATE devices_enrolments SET state = 'bound', device_id = 'dev_x', device_uid = ?, node_key = ?, "
                "binding_sig = 'x' WHERE enrolment_id = ?", (uid, key.public, b["enrolment_id"])))


def test_only_the_enrolee_reads_the_nonce_and_only_while_open(w):
    out = w.open(w.user)
    _, mine = w.do("read", w.user, out["enrolment_id"])
    _, owners = w.do("read", w.owner, out["enrolment_id"])
    assert mine["binding_nonce"] == out["binding_nonce"] and "binding_nonce" not in owners
    assert out["binding_nonce"] not in json.dumps(owners)
    assert w.do("read", w.other, out["enrolment_id"])[1]["code"] == "not_found"
    w.do("bind", w.user, out["enrolment_id"], w.bind_body(out, MADE_UP, FW_UID))
    assert w.do("read", w.user, out["enrolment_id"])[1]["binding_nonce"] is None


# ---- what the jobs module reads ---------------------------------------------------------------------------------------

def test_the_jobs_ports_read_the_enrolled_id_and_open_answers_with_the_enrolled_key(w):
    device = w.enrol(MADE_UP, FW_UID)
    unenrolled = dstore.add_device(w.conn, w.fleet, "companion", "old", w.now)

    def read(fn):
        return fn(w.conn)
    assert DeviceTopicIds(read).topic_ids() == {device: FW_UID}
    assert DeviceReach(w.conn, lambda: w.now).device(device)["node_key"] == MADE_UP.public
    assert DeviceReach(w.conn, lambda: w.now).device(unenrolled)["node_key"] is None
    v = DeviceVerifier(read)
    ok = {"v": 1, "id": "rq-4", "status": "ok", "result": {"state": "applied"}, "op": "device.reboot", "job_id": 7,
          "usig_boot": 3, "usig_seq": 10}
    assert v.open(device, MADE_UP.result(ok).encode()) == {"signed_by": device, "request_id": "rq-4",
                                                          "job_number": 7, "status": "ok", "state": "applied", "boot": 3}
    refused = {"v": 1, "id": "rq-5", "status": "refused", "error": "replay", "result": {"mark": 12},
               "op": "device.reboot", "job_id": 8, "usig_boot": 3, "usig_seq": 11}
    assert v.open(device, MADE_UP.result(refused).encode())["mark"] == 12
    # a gateway's own answer to an rf.request names no job state: whether it took the bytes, how long to wait, or why not
    rf = {"v": 1, "id": "rq-6", "op": "rf.request", "job_id": 9, "usig_boot": 3, "usig_seq": 12}
    said = {"signed_by": device, "request_id": "rq-6", "job_number": 9}
    for sent, read_as in (
            ({"status": "ok", "result": {"xid": 0, "frames": 4}}, {"status": "ok", "relayed": True}),
            ({"status": "ok", "result": {"xid": 0}}, {"status": "ok"}),
            ({"status": "ok", "result": {"xid": True, "frames": 4}}, {"status": "ok"}),
            ({"status": "ok", "result": {"state": "applied", "relayed": True}}, {"status": "ok"}),
            ({"status": "ok"}, {"status": "ok"}),
            ({"status": "busy", "error": "duty", "result": {"wait_s": 41}},
             {"status": "busy", "error": "duty", "wait_s": 41}),
            ({"status": "refused", "error": "replay", "result": {"mark": 12}},
             {"status": "refused", "error": "replay", "mark": 12})):
        assert v.open(device, MADE_UP.result({**rf, **sent}).encode()) == {**said, **read_as}, sent
    assert v.open(device, NODE.result(ok).encode()) is None                  # another device's key
    assert v.open(unenrolled, MADE_UP.result(ok).encode()) is None           # no enrolled key
    assert v.open(device, MADE_UP.result(ok).replace('"job_id":7', '"job_id":9')
                  .encode()) is None                                           # a byte changed after signing
    assert v.open(device, MADE_UP.result({**ok, "ev": "logs"}).encode()) is None  # an event is not opened
    # the firmware answers a reboot with an empty result: its acknowledgement, in the start it signed
    ack = {**ok, "result": {}}
    assert v.open(device, MADE_UP.result(ack).encode()) == {"signed_by": device, "request_id": "rq-4", "job_number": 7,
                                                           "status": "ok", "state": "accepted", "boot": 3}
    for other in ({**ack, "op": "config.apply"}, {**ack, "result": {"scope": "x"}}, {**ack, "result": None}):
        assert v.open(device, MADE_UP.result(other).encode()) is None, other
    # the answer to a hello names no job and says the counter it was signed under
    hello = {"v": 1, "id": "rq-6", "status": "ok", "result": {"interface": "1.0", "epoch": 4}, "op": "hello",
             "usig_boot": 4, "usig_seq": 1}
    assert v.open(device, MADE_UP.result(hello).encode()) == {"signed_by": device, "request_id": "rq-6",
                                                             "job_number": None, "status": "ok", "hello": True, "boot": 4}
    assert v.open(device, NODE.result(hello).encode()) is None
    for bad in ({"result": {"epoch": 5}}, {"result": {}}, {"result": [4]}, {"usig_boot": True, "result": {"epoch": True}},
                {"usig_boot": "4", "result": {"epoch": "4"}}, {"status": "busy"}, {"job_id": 7}, {"id": "6"},
                {"op": "status.get"}):
        assert v.open(device, MADE_UP.result({**hello, **bad}).encode()) is None, bad
    w.conn.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (device,))
    assert DeviceTopicIds(read).topic_ids() == {}


RECORD = {"state": "provisioned", "deployment_id": "ab" * 16, "authority_epoch": 2, "authority_revision": 3}


def test_the_verifier_opens_a_read_of_the_record_only_with_a_well_formed_record(w):
    device = w.enrol(MADE_UP, FW_UID)
    v = DeviceVerifier(lambda fn: fn(w.conn))
    env = {"v": 1, "id": "rq-4", "status": "ok", "op": "deployment.get", "usig_boot": 3, "usig_seq": 10}

    def opened(result):
        return v.open(device, MADE_UP.result({**env, "result": result}).encode())
    # The firmware's result carries more (names, marks, members): only what the contract names is passed on.
    assert opened({**RECORD, "deployment_name": "Home", "provision_revision": 1})["deployment"] == RECORD
    assert opened({"state": "none", "extra": 1})["deployment"] == {"state": "none"}
    assert opened({"state": "corrupt"})["deployment"] == {"state": "corrupt"}
    for bad in ({}, [], {"state": "other"}, {"state": "provisioned"}, {**RECORD, "authority_epoch": 0},
                {**RECORD, "authority_revision": True}, {**RECORD, "authority_revision": 2 ** 32},
                {**RECORD, "deployment_id": "AB" * 16}, {**RECORD, "deployment_id": 5}):
        assert opened(bad) is None, bad
    assert v.open(device, MADE_UP.result(env).encode()) is None
    busy = {**env, "status": "busy", "error": "no-memory"}
    assert v.open(device, MADE_UP.result(busy).encode()) == {"signed_by": device, "request_id": "rq-4",
                                                            "status": "busy", "op": "deployment.get",
                                                            "error": "no-memory"}


def test_an_enrolment_records_what_the_read_back_says_the_device_holds(w):
    first = w.enrol(MADE_UP, FW_UID)  # its read-back names no epoch and no revision: nothing is known yet
    assert devices_api.authority_record(w.conn, first) is None
    out = w.open(key="k-second")
    uid, dep = "0f" * 16, "ab" * 16
    w.en.deployment = {**w.en.deployment, "deployment_id": dep}
    assert w.do("bind", w.owner, out["enrolment_id"], w.bind_body(out, NODE, uid))[0] == 200
    back = w.read_back(NODE, uid, **RECORD)
    status, done = w.do("confirm", w.owner, out["enrolment_id"], back)
    assert (status, done["state"]) == (200, "completed")
    assert devices_api.authority_record(w.conn, done["device_id"]) == {**RECORD, "seen_at": w.now}


def test_the_verifier_opens_the_answer_to_the_un_numbered_op_by_its_op_and_never_without_one(w):
    device = w.enrol(MADE_UP, FW_UID)
    v = DeviceVerifier(lambda fn: fn(w.conn))
    op = "deployment.authority_update"
    ok = {"v": 1, "id": "rq-4", "status": "ok", "op": op, "usig_boot": 3, "usig_seq": 10}
    assert v.open(device, MADE_UP.result(ok).encode()) == {"signed_by": device, "request_id": "rq-4", "status": "ok",
                                                          "op": op}
    # As the firmware answers: its Deployment record, whose state is not a job's (deployment.authority_update.result.json).
    record = {"state": "provisioned", "authority_epoch": 2, "authority_revision": 2, "duplicate": True}
    assert v.open(device, MADE_UP.result({**ok, "result": record}).encode()) == {
        "signed_by": device, "request_id": "rq-4", "status": "ok", "op": op}
    refused = {"v": 1, "id": "rq-5", "status": "refused", "error": "bad_authority_set", "op": op, "usig_boot": 3,
               "usig_seq": 11}
    whole = {**record, "deployment_id": "ab" * 16}
    assert v.open(device, MADE_UP.result({**ok, "result": whole}).encode())["deployment"] == {
        "state": "provisioned", "deployment_id": "ab" * 16, "authority_epoch": 2, "authority_revision": 2}
    assert "deployment" not in v.open(device, MADE_UP.result({**refused, "result": whole}).encode())
    assert v.open(device, MADE_UP.result(refused).encode()) == {"signed_by": device, "request_id": "rq-5",
                                                               "status": "refused", "op": op,
                                                               "error": "bad_authority_set"}
    for members in ({**ok, "op": "status.get"},          # no job id and not an un-numbered op
                    {k: x for k, x in ok.items() if k != "op"},
                    {**ok, "job_id": 4},                 # a numbered answer needs its state, which this one lacks
                    {**ok, "job_id": 0}):
        assert v.open(device, MADE_UP.result(members).encode()) is None, members
    assert v.open(device, NODE.result(ok).encode()) is None  # another key
