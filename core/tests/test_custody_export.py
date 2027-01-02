"""Identity custody (contracts/identity-custody/v1), Issue #134: the acceptance of a Companion's export, sealed to the
instance key and signed by the device's node key."""
from __future__ import annotations

import json
import os

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import schema_check as sc
from custody_export_helpers import ExportWorld, make_export_world
from custody_helpers import DEPLOYMENT, INSTANCE, OTHER, Identity, instance_seed, new_identity, serving
from mecon_core.custody import hpke, keys
from mecon_core.custody.api import Accepted, Refused, parse_export
from test_custody import leaks  # the same search for the test key in every encoding

FIXTURES = json.loads((sc.DIR / "fixtures/examples.json").read_text("utf-8"))


@pytest.fixture
def w(tmp_path):
    world = make_export_world(tmp_path)
    yield world
    world.conn.close()


def test_the_seal_opens_with_the_instance_key_and_with_nothing_else():
    seed, other = instance_seed("a"), instance_seed("b")
    pub = hpke.recipient_public(Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw())
    info = hpke.info(DEPLOYMENT, "pk", INSTANCE)
    enc, ct = hpke.seal(pub, info, b"x" * 64)
    assert len(enc) == 32 and len(ct) == 80
    assert hpke.open_sealed(seed, enc, ct, info) == b"x" * 64
    for bad in (lambda: hpke.open_sealed(other, enc, ct, info), lambda: hpke.open_sealed(seed, enc, ct, info + b"x"),
                lambda: hpke.open_sealed(seed, enc, ct[:-1] + bytes([ct[-1] ^ 1]), info),
                lambda: hpke.open_sealed(seed, bytes([enc[0] ^ 1]) + enc[1:], ct, info),
                lambda: hpke.open_sealed(seed, bytes(32), ct, info)):
        with pytest.raises(hpke.SealFailed):
            bad()


KAT_SEED = bytes(range(32))
KAT_INFO = b"mecon-identity-custody/1|dep_x|pk|peer-a"
KAT_PLAIN = bytes(range(64, 128))
KAT_ENC = bytes.fromhex("358072d6365880d1aeea329adf9121383851ed21a28e3b75e965d0d2cd166254")
KAT_CT = bytes.fromhex("e874d1dd23119efaf4349c8dbcd500b59ee01d9aa9859a0fdfe6bb464dbafa5fddd5ce3192bc9765459a52d6201197177592ce92d3c48514"
                       "aeda97908cbc1177a6af62a1c4b412ef1157f1401a583438")


def test_the_seal_is_hpke_base_mode_by_a_known_answer():
    """A fixed recipient seed, ephemeral key, ``info`` and plaintext give these bytes. The vector was made by the
    independent node:crypto seal of ``tests/node/hpke_seal.mjs`` (which itself reproduces RFC 9180 A.2.1), so a change
    to any label, order or length of the construction fails here."""
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
    pub = Ed25519PrivateKey.from_private_bytes(KAT_SEED).public_key().public_bytes_raw()
    recipient = hpke.recipient_public(pub)
    assert recipient.hex() == "4701d08488451f545a409fb58ae3e58581ca40ac3f7f114698cd71deac73ca01"
    enc, ct = hpke.seal(recipient, KAT_INFO, KAT_PLAIN, ephemeral=X25519PrivateKey.from_private_bytes(bytes(range(32, 64))))
    assert (enc, ct) == (KAT_ENC, KAT_CT)
    assert hpke.open_sealed(KAT_SEED, KAT_ENC, KAT_CT, KAT_INFO) == KAT_PLAIN


def test_the_info_of_a_seal_binds_the_deployment_the_identity_and_the_recipient():
    assert hpke.info("dep_x", "pk", "peer-a") == KAT_INFO
    assert len({hpke.info("dep_x", "pk", "peer-a"), hpke.info("dep_y", "pk", "peer-a"), hpke.info("dep_x", "pj", "peer-a"),
                hpke.info("dep_x", "pk", "peer-b")}) == 4


def test_the_core_parses_the_golden_export_and_refuses_every_refused_export_example():
    assert parse_export(FIXTURES["golden"]["export"]) is not None
    for item in FIXTURES["invalid"]:
        if item["schema"] == "export":
            assert parse_export(item["doc"]) is None, item["why"]


def refused_with(w, doc, code):
    """The export is refused with ``code``, and nothing but the audit entry was stored."""
    before = [w.conn.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
              for t in ("custody_wraps", "custody_nonces", "custody_exports")]
    states = w.conn.execute("SELECT identity_id, state, identity_public_key FROM custody_records ORDER BY 1").fetchall()
    out = w.accept(doc)
    assert out == Refused(code), out
    assert [w.conn.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
            for t in ("custody_wraps", "custody_nonces", "custody_exports")] == before
    assert w.conn.execute("SELECT identity_id, state, identity_public_key FROM custody_records ORDER BY 1").fetchall() == states
    last = w.custody.audit(w.conn)[-1]
    assert last["kind"] == "export_refused" and last["code"] == code and sc.valid(last, sc.load("audit.schema.json"))
    return out


def test_a_good_export_is_accepted_stored_wrapped_audited_and_answered_again_without_a_second_copy(w):
    c = w.companion()
    job = w.job(c)
    x = w.export(c, job)
    assert w.accept(x) == Accepted(job["identity_id"], "held")
    assert w.accept(x) == Accepted(job["identity_id"], "held")  # ic-export-replay
    assert w.conn.execute("SELECT count(*) FROM custody_wraps").fetchone()[0] == 1
    assert [e["kind"] for e in w.custody.audit(w.conn)] == ["export_accepted", "custody_held"]
    assert w.custody.audit(w.conn)[0]["job_id"] == job["job_id"]


def test_a_tampered_export_is_refused_bad_signature_and_stores_nothing(w):
    c = w.companion()
    job = w.job(c)
    other = new_identity()

    def tamper(doc):
        doc["identity_public_key"] = other.public_text
    x = w.export(c, job, mutate=tamper, resign=False)
    refused_with(w, x, "bad_signature")
    x2 = w.export(c, job)
    ct = x2["sealed_key"]["ciphertext"]
    x2["sealed_key"]["ciphertext"] = ct[:10] + ("A" if ct[10] != "A" else "B") + ct[11:]  # one changed sealed byte
    refused_with(w, x2, "bad_signature")
    x3 = w.export(c, job)
    x3["created_at"] += 1
    refused_with(w, x3, "bad_signature")


def test_an_export_signed_by_another_key_is_bad_signature(w):
    c, d = w.companion("alice"), w.companion("bob")
    job = w.job(c)
    x = w.export(d, job)  # signed by bob's node key, naming alice's device
    x["device_id"] = c.device_id
    refused_with(w, x, "bad_signature")


def test_an_export_sealed_to_another_instance_key_is_seal_failed(w):
    c = w.companion()
    job = w.job(c)
    refused_with(w, w.export(c, job, seal_seed=instance_seed("another-instance")), "seal_failed")
    refused_with(w, w.export(c, job, info_instance=OTHER), "seal_failed")


def test_an_export_naming_another_recipient_or_key_fingerprint_or_deployment_is_refused_before_anything_opens(w):
    c = w.companion()
    job = w.job(c)

    def to(doc):
        doc["recipient"]["instance_id"] = OTHER
    refused_with(w, w.export(c, job, mutate=to), "wrong_recipient")

    def fingerprint_of_other(doc):
        doc["recipient"]["instance_key_fingerprint"] = keys.fingerprint(
            Ed25519PrivateKey.from_private_bytes(instance_seed(OTHER)).public_key().public_bytes_raw())
    refused_with(w, w.export(c, job, mutate=fingerprint_of_other), "wrong_recipient")

    def foreign(doc):
        doc["deployment_id"] = "dep_" + "cd" * 16
    refused_with(w, w.export(c, job, mutate=foreign), "foreign_deployment")


def test_an_export_of_an_unknown_not_enrolled_or_revoked_device_is_refused(w):
    c = w.companion()
    job = w.job(c)
    refused_with(w, w.export(c, job, mutate=lambda d: d.update(device_id="dev-unknown")), "unknown_device")
    n = w.companion("bob", enrolled=False)
    jn = w.job(n)
    refused_with(w, w.export(n, jn), "unknown_device")
    tx_ = lambda sql: (w.conn.execute("BEGIN IMMEDIATE"), w.conn.execute(sql, (c.device_id,)), w.conn.execute("COMMIT"))
    tx_("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?")
    refused_with(w, w.export(c, job), "device_revoked")
    tx_("UPDATE devices_devices SET lifecycle = 'lost' WHERE device_id = ?")
    refused_with(w, w.export(c, job), "device_revoked")


def test_an_export_for_an_unassigned_or_reassigned_device_is_stale_assignment(w):
    from devices_helpers import assign, unassign
    c = w.companion("alice")
    job = w.job(c)
    x = w.export(c, job)
    unassign(w.conn, c.device_id)
    refused_with(w, x, "stale_assignment")  # the device is unassigned
    bob = w.companion("bob", assigned=False)
    assign(w.conn, c.device_id, bob.user)
    refused_with(w, x, "stale_assignment")  # a later assignment overtook it
    j2 = w.job(c)
    assert j2["identity_id"] != job["identity_id"] and j2["job_id"] != job["job_id"]
    assert w.custody.status(w.conn, c.device_id).view["state"] == "pending"
    # the old job answers for the old stamp only: the new stamp with the old job is stale too
    y = w.export(c, j2, mutate=lambda d: d.update(job_id=job["job_id"]))  # signed, naming the old job
    refused_with(w, y, "stale_assignment")


def test_an_accepted_export_sent_again_after_a_reassignment_is_stale_assignment(w):
    """The record of an overtaken assignment has ended, so for an export never accepted that refuses too. One accepted
    before would get its first answer again: only the check of the current assignment refuses it."""
    from devices_helpers import assign, unassign
    c = w.companion("alice")
    x = w.export(c, w.job(c))
    assert isinstance(w.accept(x), Accepted)
    unassign(w.conn, c.device_id)
    assign(w.conn, c.device_id, w.companion("bob", assigned=False).user)
    refused_with(w, x, "stale_assignment")


def test_an_export_naming_no_job_of_this_device_or_another_devices_job_is_unknown_job(w):
    c, d = w.companion("alice"), w.companion("bob")
    job, jd = w.job(c), w.job(d)
    refused_with(w, w.export(c, job, mutate=lambda x: x.update(job_id="job-99")), "unknown_job")
    refused_with(w, w.export(c, job, mutate=lambda x: x.update(job_id=jd["job_id"])), "unknown_job")


def test_a_replayed_nonce_is_refused_and_a_replayed_whole_export_is_answered_as_the_first_time(w):
    c = w.companion()
    job = w.job(c)
    x = w.export(c, job)
    assert w.accept(x) == Accepted(job["identity_id"], "held")
    y = w.export(c, job, nonce=x["nonce"])  # another export, the same nonce
    refused_with(w, y, "replayed_nonce")
    assert w.accept(x) == Accepted(job["identity_id"], "held")


def test_a_nonce_is_per_device(w):
    c, d = w.companion("alice"), w.companion("bob")
    x = w.export(c, w.job(c))
    assert isinstance(w.accept(x), Accepted)
    y = w.export(d, w.job(d), nonce=x["nonce"])
    assert isinstance(w.accept(y), Accepted)


def test_an_export_with_no_usable_kek_is_refused_before_the_seal_is_opened(w, monkeypatch):
    c = w.companion()
    job = w.job(c)
    x = w.export(c, job)
    os.unlink(os.path.join(w.kek_dir, "kek-1.key"))
    opened = []
    real = hpke.open_sealed
    monkeypatch.setattr("mecon_core.custody.service.hpke.open_sealed", lambda *a, **k: (opened.append(1), real(*a, **k))[1])
    refused_with(w, x, "custody_unavailable")
    assert opened == []
    refused_with(w, w.export(c, job, seal_seed=instance_seed("another")), "custody_unavailable")  # not seal_failed: no KEK first
    assert opened == []


def test_a_key_that_is_not_64_bytes_not_clamped_or_not_the_stated_public_key_is_key_mismatch(w):
    c = w.companion()
    job = w.job(c)
    i = new_identity()
    # a plaintext of another length (contract case exp-16) opens, and is refused for its length
    refused_with(w, w.export(c, job, i, plain=i.plain[:63]), "key_mismatch")
    refused_with(w, w.export(c, job, i, plain=i.plain + b"\x00"), "key_mismatch")
    refused_with(w, w.export(c, job, i, plain=bytes([i.plain[0] | 1]) + i.plain[1:]), "key_mismatch")
    j = new_identity()
    refused_with(w, w.export(c, job, i, plain=j.plain), "key_mismatch")
    # an honest-looking identity whose public key was derived from a scalar that is not clamped
    for index, change in ((0, 0x01), (31, 0x80), (31, -0x40)):
        scalar = bytearray(i.plain[:32])
        scalar[index] = scalar[index] | change if change > 0 else scalar[index] & 0xBF
        bad = Identity(bytes(scalar) + i.plain[32:], keys.derive_public(bytes(scalar)))
        refused_with(w, w.export(c, job, bad), "key_mismatch")  # a key that derives another public key
    assert w.custody.status(w.conn, c.device_id).view["state"] == "pending"


def test_a_second_different_key_for_the_assignment_is_custody_exists_and_the_held_key_stays(w):
    c, job, ident, _ = w.held()
    refused_with(w, w.export(c, job), "custody_exists")
    assert w.custody._open(w.conn, job["identity_id"]) == ident.plain
    # the same key again under a new nonce is accepted as already held, with no second copy
    assert w.accept(w.export(c, job, ident)) == Accepted(job["identity_id"], "held")
    assert w.conn.execute("SELECT count(*) FROM custody_wraps").fetchone()[0] == 1


def test_an_export_that_does_not_fit_the_schema_is_malformed_and_nothing_of_it_is_audited(w):
    c = w.companion()
    job = w.job(c)
    x = w.export(c, job)
    for doc in (None, [], "x", {}, {**x, "extra": 1}, {k: v for k, v in x.items() if k != "nonce"},
                {**x, "nonce": "short"}, {**x, "contract": "mecon-identity-custody/9.9.9"},
                {**x, "sealed_key": {**x["sealed_key"], "suite": "another"}},
                {**x, "assignment": {"event_id": "peer-a:42", "lamport": 0}},
                {**x, "created_at": True}, {**x, "device_id": ["a"]}):
        out = w.accept(doc)
        assert out == Refused("malformed")
    audits = [e for e in w.custody.audit(w.conn) if e["kind"] == "export_refused"]
    assert len(audits) == 12 and all(sc.valid(e, sc.load("audit.schema.json")) for e in audits)
    assert {e["device_id"] for e in audits} <= {c.device_id, "unknown"}
    assert w.conn.execute("SELECT count(*) FROM custody_nonces").fetchone()[0] == 0


def test_no_refusal_or_audit_text_carries_key_material_sealed_values_or_nonces(w):
    c = w.companion()
    job = w.job(c)
    i = new_identity()
    docs = [w.export(c, job, i, plain=i.plain[:63]), w.export(c, job, i, seal_seed=instance_seed("z")),
            w.export(c, job, i, plain=bytes([i.plain[0] | 1]) + i.plain[1:]),
            w.export(c, job, i, mutate=lambda d: d.update(job_id="job-9"))]
    answers = [w.accept(d) for d in docs]
    text = json.dumps([a.__dict__ for a in answers] + w.custody.audit(w.conn)).encode()
    for d in docs:
        for secret in (d["nonce"], d["sealed_key"]["enc"], d["sealed_key"]["ciphertext"], d["signature"]):
            assert secret.encode() not in text
    assert leaks(text, i.plain) == [] and {a.code for a in answers} == {"key_mismatch", "seal_failed", "unknown_job"}


def test_the_checks_run_in_the_contracts_order(w):
    from mecon_core.custody.service import EXPORT_REFUSALS
    order = json.loads((sc.DIR / "profile.json").read_text())["export_refusals"]
    assert list(EXPORT_REFUSALS) == order


def test_the_export_route_accepts_refuses_and_leaks_nothing(served):
    w, client, auth = served
    c = w.companion()
    job = w.job(c)
    x = w.export(c, job)
    assert client.post("/custody/exports/accept", json=x).status_code == 401
    assert client.post("/custody/exports/accept", json=x, headers={"Authorization": "Bearer nope"}).status_code == 401
    r = client.post("/custody/exports/accept", json=x, headers=auth)
    assert r.status_code == 200 and r.json() == {"accepted": True, "identity_id": job["identity_id"], "state": "held"}
    again = client.post("/custody/exports/accept", json=x, headers=auth)
    assert again.status_code == 200 and again.json() == r.json()
    bad = client.post("/custody/exports/accept", json=w.export(c, job, nonce=x["nonce"]), headers=auth)
    assert bad.status_code == 409 and bad.json() == {"kind": "custody_refusal", "code": "replayed_nonce"}
    assert sc.valid(bad.json(), sc.load("custody.schema.json"))
    audited = len(w.custody.audit(w.conn))
    junk = client.post("/custody/exports/accept", content=b"{not json", headers=auth)
    assert junk.status_code == 422 and junk.json() == {"kind": "custody_refusal", "code": "malformed"}
    assert len(w.custody.audit(w.conn)) == audited  # a body that is not even JSON names no device: nothing to audit
    for resp in (r, again, bad, junk):
        assert leaks(resp.content, c.identities[-1].plain) == [] and resp.headers["cache-control"] == "no-store"


@pytest.fixture
def served(tmp_path):
    with serving(tmp_path, ExportWorld) as s:
        yield s


def test_a_sealed_value_shorter_than_a_tag_or_longer_than_128_bytes_is_malformed(w):
    c = w.companion()
    job = w.job(c)
    for n in (15, 129):
        doc = w.export(c, job)
        doc["sealed_key"]["ciphertext"] = keys.b64u(os.urandom(n))
        assert w.accept(doc) == Refused("malformed")
