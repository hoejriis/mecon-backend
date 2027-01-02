"""Taking over a running Deployment by rotation (Issue #17): ``deployment new-root`` and ``deployment import-handover``.
A synthetic chain of three epochs and the handover to this core's new root, signed in the sorted-key form of another
peer and in this core's ``v``-first form, verified and stored as received; every named refusal stores nothing; a
statement re-encoded in the other key order fails; the window then returns the received bytes. Every key is made from
a fixed seed in this file (valid nowhere) or generated in a test's temporary directory; no seed is printed."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import sqlite3
import stat
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from helpers import write_toml
from mecon_core import cli
from mecon_core.app import build_authority
from mecon_core.config import load
from mecon_core.db import connect, statements
from mecon_core.federation import api as F
from mecon_core.federation import authority as AU
from mecon_core.federation import handover as HO
from mecon_core.federation import rotation as RT
from mecon_core.jobs import api as jobs_api
from mecon_core.keyfile import write_seed_file
from mecon_core.service import Core

FW = "c3a1f0e45b7d29a8160fe4d3b2c19075"  # a given id: random, not the hash of any key
T0 = 1790000000
NOW = 1790100000
TABLES = ("federation_deployment", "federation_deployment_given", "federation_roots", "federation_root_chain", "federation_authority_sets",
          "federation_revoked")


def sk(n: int) -> Ed25519PrivateKey:
    return Ed25519PrivateKey.from_private_bytes(bytes([n]) * 32)


def pub(n: int) -> str:
    return sk(n).public_key().public_bytes_raw().hex()


CORE_SEED = bytes([0xC0]) * 32
CORE_ROOT = F.RootKey(CORE_SEED)
OLD_MANAGERS = [pub(0xA1), pub(0xA2), pub(0xA3)]  # the old peer's managers, three members of its set


def gid(key: str) -> str:
    """An id the admitting peer gave a manager: 16 bytes that are not ``instance_id_of(key)``."""
    return hashlib.sha256(b"given-id:" + bytes.fromhex(key)).digest()[:16].hex()



def b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def sorted_text(fw: str, from_epoch: int, new_key: str, issued_at: int) -> str:
    """Another peer's form: compact JSON, keys sorted (deployment_id, from_epoch, issued_at, new_public_key, to_epoch, v)."""
    return json.dumps({"v": 1, "deployment_id": fw, "from_epoch": from_epoch, "to_epoch": from_epoch + 1,
                       "new_public_key": new_key, "issued_at": issued_at}, sort_keys=True, separators=(",", ":"))


def vfirst_text(fw: str, from_epoch: int, new_key: str, issued_at: int) -> str:
    return RT.rotation_text(fw, from_epoch, new_key, issued_at)


def sign_rotation(signer: Ed25519PrivateKey, text: str) -> str:
    return b64(signer.sign(b"MECON-DAKROT-v1\x00" + text.encode("utf-8")))


def sign_set(signer: Ed25519PrivateKey, text: str) -> str:
    return b64(signer.sign(b"MECON-AUTHSET-v1\x00" + text.encode("utf-8")))


def old_set(fw: str, epoch: int, revision: int = 4, issued_at: int = T0 + 500, revoked=(), member_keys=None,
            ids: dict | None = None) -> str:
    members = [AU.Member((ids or {}).get(k) or gid(k), k, 1 if i == 0 else 3)
               for i, k in enumerate(member_keys or OLD_MANAGERS)]
    return AU.set_text(fw, epoch, revision, issued_at, members, list(revoked))


def revoked_entries(keys, ids: dict | None = None) -> list[dict]:
    return [{"manager_id": (ids or {}).get(k) or gid(k), "public_key": k, "revoked_at": T0 + 10 + i}
            for i, k in enumerate(keys)]


def make_bundle(n: int = 3, forms: str = "sorted", fw: str | None = None, core_key: str | None = None,
                revoked_keys=(), member_keys=None, ids: dict | None = None) -> dict:
    """A bundle whose chain has ``n`` epochs (root key seeds 1..n), each statement in ``forms`` ("sorted", "vfirst" or
    "mixed": sorted and v-first alternately), then the handover from epoch ``n`` to this core's new root."""
    fw = fw or FW
    revoked = revoked_entries(revoked_keys, ids)
    form = {"sorted": [sorted_text], "vfirst": [vfirst_text], "mixed": [sorted_text, vfirst_text]}[forms]
    chain = [{"epoch": 1, "public_key_hex": pub(1), "rotation_text": None, "rotation_sig": None}]
    for e in range(2, n + 1):
        text = form[e % len(form)](fw, e - 1, pub(e), T0 + e)
        chain.append({"epoch": e, "public_key_hex": pub(e), "rotation_text": text,
                      "rotation_sig": sign_rotation(sk(e - 1), text)})
    htext = form[(n + 1) % len(form)](fw, n, core_key or CORE_ROOT.public_key, T0 + n + 1)
    text = old_set(fw, n, revoked=[r["manager_id"] for r in revoked], member_keys=member_keys, ids=ids)
    return {"deployment_id": fw, "genesis_public_key": pub(1), "chain": chain, "authority_set": text,
            "revoked": revoked,
            "authority_set_sig": sign_set(sk(n), text),
            "handover": {"rotation_text": htext, "rotation_sig": sign_rotation(sk(n), htext)}}


def fresh_db(tmp: Path, name: str = "fed.db") -> sqlite3.Connection:
    c = sqlite3.connect(str(tmp / name), isolation_level=None)
    c.row_factory = sqlite3.Row
    for step in F.MODULE.steps:
        for stmt in statements(step.up):
            c.execute(stmt)
    return c


def counts(c: sqlite3.Connection) -> dict:
    return {t: c.execute(f"SELECT count(*) FROM {t}").fetchone()[0] for t in TABLES}


@pytest.fixture
def db(tmp_path) -> sqlite3.Connection:
    return fresh_db(tmp_path)


def raw(bundle) -> bytes:
    return bundle if isinstance(bundle, bytes) else json.dumps(bundle).encode()


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def do_import(c, bundle, **kw):
    """The import of ``bundle`` (a dict, serialised here, or the bytes) with the digest of those bytes, unless the test
    names ``expect_sha256`` (``None`` for none)."""
    data = raw(bundle)
    kw.setdefault("expect_sha256", digest(data))
    return F.import_handover(c, data, kw.pop("root", CORE_ROOT), kw.pop("now", NOW), **kw)


def cli_import(config: str, path, *extra: str, sha: str | None = "") -> int:
    """``deployment import-handover`` with the file's digest (``sha=None`` for no ``--expect-sha256``)."""
    args = ["--config", config, "deployment", "import-handover", str(path)]
    if sha is not None:
        args += ["--expect-sha256", sha or (digest(Path(path).read_bytes()) if Path(path).exists() else "0" * 64)]
    return cli.main(args + list(extra))


def refused(c, bundle, code: str, **kw) -> None:
    before = counts(c)
    with pytest.raises(F.AuthorityRefused) as e:
        do_import(c, bundle, **kw)
    assert e.value.code == code, str(e.value)
    assert counts(c) == before


def refused_empty(c, bundle, code: str, **kw) -> None:
    assert counts(c) == dict.fromkeys(TABLES, 0)
    refused(c, bundle, code, **kw)
    assert counts(c) == dict.fromkeys(TABLES, 0)


# ---- 1. the import: both forms, stored as received -------------------------------------------------------------------

@pytest.mark.parametrize("forms", ["sorted", "vfirst", "mixed"])
def test_a_three_epoch_chain_and_handover_import_in_either_key_order_and_are_stored_as_received(db, forms):
    bundle = make_bundle(3, forms)
    held = do_import(db, bundle)
    fw = bundle["deployment_id"]
    assert F.deployment_row(db) == {"deployment_id": "dep_" + fw, "genesis_public_key": pub(1),
                                    "created_at": NOW, "id_given": True}
    assert [tuple(r) for r in db.execute("SELECT epoch, public_key FROM federation_roots ORDER BY epoch")] == [
        (1, pub(1)), (2, pub(2)), (3, pub(3)), (4, CORE_ROOT.public_key)]
    sent = [(r["epoch"], r["rotation_text"], r["rotation_sig"]) for r in bundle["chain"][1:]] + [
        (4, bundle["handover"]["rotation_text"], bundle["handover"]["rotation_sig"])]
    rows = db.execute("SELECT epoch, old_public_key, new_public_key, statement, signature FROM federation_root_chain "
                      "ORDER BY epoch").fetchall()
    assert [(r["epoch"], bytes(r["statement"]), r["signature"]) for r in rows] == [
        (e, t.encode("utf-8"), s) for e, t, s in sent]
    assert [(r["old_public_key"], r["new_public_key"]) for r in rows] == [
        (pub(1), pub(2)), (pub(2), pub(3)), (pub(3), CORE_ROOT.public_key)]
    for r in rows:
        assert F.verify_rotation(r["old_public_key"], bytes(r["statement"]).decode(), r["signature"])
    assert F.current_root(db) == (4, CORE_ROOT.public_key)
    # the old peer's set is held at its epoch, then the next set at the new epoch, signed by the new root
    sets = db.execute("SELECT epoch, revision, set_text, set_sig FROM federation_authority_sets "
                      "ORDER BY revision").fetchall()
    assert [(r["epoch"], r["revision"]) for r in sets] == [(3, 4), (4, 5)]
    assert (bytes(sets[0]["set_text"]).decode(), sets[0]["set_sig"]) == (bundle["authority_set"],
                                                                         bundle["authority_set_sig"])
    assert held.authority_epoch == 4 and held.authority_revision == 5 and held.dak == CORE_ROOT.public_key
    assert held.deployment_id == "dep_" + fw
    assert F.verify_set(CORE_ROOT.public_key, held.authority_set, held.authority_set_sig)
    doc = json.loads(held.authority_set)
    assert doc["authority_epoch"] == 4 and doc["authority_revision"] == 5 and doc["issued_at"] == NOW
    assert [m["public_key"] for m in doc["members"]] == OLD_MANAGERS
    assert [m["admitted_revision"] for m in doc["members"]] == [1, 3, 3]  # kept, not re-admitted
    assert F.held_set(db) == held


def test_the_forms_sign_different_bytes_and_both_are_what_the_peers_wrote():
    s, v = make_bundle(3, "sorted"), make_bundle(3, "vfirst")
    assert s["chain"][1]["rotation_text"] != v["chain"][1]["rotation_text"]
    assert json.loads(s["chain"][1]["rotation_text"]) == json.loads(v["chain"][1]["rotation_text"])
    assert s["chain"][1]["rotation_text"].startswith('{"deployment_id"') and s["chain"][1]["rotation_text"].endswith('"v":1}')
    assert v["chain"][1]["rotation_text"].startswith('{"v":1,"deployment_id"')


def test_the_members_given_replace_the_old_sets_and_a_new_member_is_admitted_at_the_new_revision(db):
    extra = pub(0xB7)
    held = do_import(db, make_bundle(3), members=[OLD_MANAGERS[1], extra])
    doc = json.loads(held.authority_set)
    assert [(m["public_key"], m["admitted_revision"]) for m in doc["members"]] == [(OLD_MANAGERS[1], 3), (extra, 5)]


def test_statements_from_returns_the_imported_statements_exactly_as_received(db):
    bundle = make_bundle(3, "mixed")
    do_import(db, bundle)
    sent = [(r["rotation_text"], r["rotation_sig"]) for r in bundle["chain"][1:]] + [
        (bundle["handover"]["rotation_text"], bundle["handover"]["rotation_sig"])]
    out = F.statements_from(db, 1, device_deployment_id=bundle["deployment_id"], device_dak=pub(1))
    assert [(s["rotation"], s["sig"]) for s in out] == sent
    assert [s["rotation"].encode("utf-8") for s in out] == [t.encode("utf-8") for t, _ in sent]
    assert [s["from_key"] for s in out] == [pub(1), pub(2), pub(3)]
    assert [(s["rotation"], s["sig"]) for s in F.statements_from(db, 3)] == sent[2:]
    assert F.statements_from(db, 4) == []
    with pytest.raises(F.AuthorityRefused) as e:
        F.statements_from(db, 1, device_dak=pub(2))
    assert e.value.code == "device_needs_cable"
    with pytest.raises(F.AuthorityRefused) as e:
        F.statements_from(db, 1, device_deployment_id="ab" * 16)
    assert e.value.code == "foreign_deployment"
    req = json.loads(F.authority_update_request(F.held_set(db), "rq-1", statements=F.statements_from(db, 1), bound=10 ** 5))
    assert [(r["rotation"], r["sig"]) for r in req["args"]["rotations"]] == sent


def test_a_chain_of_fifteen_epochs_with_the_handover_makes_sixteen_and_imports(db):
    held = do_import(db, make_bundle(15))
    assert held.authority_epoch == 16 == F.MAX_CHAIN_EPOCH
    assert counts(db)["federation_roots"] == 16 and counts(db)["federation_root_chain"] == 15
    assert len(F.statements_from(db, 8)) == 8
    with pytest.raises(F.AuthorityRefused) as e:
        F.statements_from(db, 7)
    assert e.value.code == "device_needs_cable"


def test_a_single_epoch_chain_imports(db):
    held = do_import(db, make_bundle(1))
    assert held.authority_epoch == 2 and counts(db)["federation_root_chain"] == 1


# ---- 2. the refusals, each storing nothing -----------------------------------------------------------------------------

def test_a_chain_that_would_pass_16_epochs_is_chain_full(db):
    refused_empty(db, make_bundle(16), "chain_full")
    big = make_bundle(15)
    big["chain"] = big["chain"] + [dict(big["chain"][-1], epoch=16)]
    refused_empty(db, big, "chain_full")
    huge = make_bundle(3)
    huge["chain"] = huge["chain"] * 6  # 18 rows: refused by length before its rows are read
    refused_empty(db, huge, "chain_full")


def test_a_skipped_epoch_is_a_broken_chain(db):
    b = make_bundle(3)
    b["chain"][2]["epoch"] = 4
    refused_empty(db, b, "broken_chain")
    b = make_bundle(3)
    del b["chain"][1]  # epoch 3 follows epoch 1: its statement does not step from there
    refused_empty(db, b, "broken_chain")
    b = make_bundle(3)
    b["chain"][0]["epoch"] = 2
    refused_empty(db, b, "broken_chain")


def test_a_first_epoch_with_a_statement_is_a_broken_chain(db):
    for field in ("rotation_text", "rotation_sig"):
        b = make_bundle(3)
        b["chain"][0][field] = b["chain"][1][field]
        refused_empty(db, b, "broken_chain")


def test_a_later_epoch_without_its_statement_is_a_broken_chain(db):
    for field in ("rotation_text", "rotation_sig"):
        b = make_bundle(3)
        b["chain"][1][field] = None
        refused_empty(db, b, "broken_chain")


def test_a_statement_that_rotates_to_another_key_than_its_row_is_a_broken_chain(db):
    b = make_bundle(3)
    b["chain"][2]["public_key_hex"] = pub(9)
    refused_empty(db, b, "broken_chain")


def test_a_statement_for_another_step_is_a_broken_chain(db):
    fw = make_bundle(3)["deployment_id"]
    for from_epoch, to_epoch in ((2, 3), (1, 3), (5, 6), (5, 2), (2, 2)):
        b = make_bundle(3)
        doc = json.loads(b["chain"][1]["rotation_text"])
        doc.update(from_epoch=from_epoch, to_epoch=to_epoch)
        text = json.dumps(doc, sort_keys=True, separators=(",", ":"))
        b["chain"][1].update(rotation_text=text, rotation_sig=sign_rotation(sk(1), text))
        refused_empty(db, b, "broken_chain")
    b = make_bundle(3)
    htext = sorted_text(fw, 2, CORE_ROOT.public_key, T0)  # the handover from the wrong epoch
    b["handover"] = {"rotation_text": htext, "rotation_sig": sign_rotation(sk(3), htext)}
    refused_empty(db, b, "broken_chain")
    b = make_bundle(3)
    htext = sorted_text(fw, 3, CORE_ROOT.public_key, T0).replace('"to_epoch":4', '"to_epoch":5')
    b["handover"] = {"rotation_text": htext, "rotation_sig": sign_rotation(sk(3), htext)}
    refused_empty(db, b, "broken_chain")


def test_a_repeated_root_key_is_a_broken_chain(db):
    b = make_bundle(3)
    text = sorted_text(b["deployment_id"], 2, pub(1), T0)
    b["chain"][2].update(public_key_hex=pub(1), rotation_text=text, rotation_sig=sign_rotation(sk(2), text))
    refused_empty(db, b, "broken_chain")
    b = make_bundle(3, core_key=pub(2))  # the handover back to a key the chain had
    refused_empty(db, b, "broken_chain", root=F.RootKey(bytes([2]) * 32))


def test_a_wrong_deployment_id_in_a_statement_is_foreign_deployment(db):
    other = "ab" * 16
    b = make_bundle(3)
    text = sorted_text(other, 2, pub(3), T0)
    b["chain"][2].update(rotation_text=text, rotation_sig=sign_rotation(sk(2), text))
    refused_empty(db, b, "foreign_deployment")
    b = make_bundle(3)
    htext = sorted_text(other, 3, CORE_ROOT.public_key, T0)
    b["handover"] = {"rotation_text": htext, "rotation_sig": sign_rotation(sk(3), htext)}
    refused_empty(db, b, "foreign_deployment")


def test_a_tampered_signature_is_a_bad_statement(db):
    def flip(sig: str) -> str:
        return ("A" if sig[0] != "A" else "B") + sig[1:]

    b = make_bundle(3)
    b["chain"][1]["rotation_sig"] = flip(b["chain"][1]["rotation_sig"])
    refused_empty(db, b, "bad_statement")
    b = make_bundle(3)
    b["handover"]["rotation_sig"] = flip(b["handover"]["rotation_sig"])
    refused_empty(db, b, "bad_statement")
    b = make_bundle(3)
    b["chain"][1]["rotation_sig"] = "!" * 88  # not base64
    refused_empty(db, b, "bad_statement")
    b = make_bundle(3)
    b["chain"][1]["rotation_sig"] = b["chain"][1]["rotation_sig"][:-4]  # not 88 characters
    refused_empty(db, b, "bad_statement")


def test_a_statement_signed_by_the_wrong_key_or_domain_is_a_bad_statement(db):
    b = make_bundle(3)
    t = b["chain"][2]["rotation_text"]
    b["chain"][2]["rotation_sig"] = sign_rotation(sk(1), t)  # epoch 3 must be signed by epoch 2's key
    refused_empty(db, b, "bad_statement")
    b = make_bundle(3)
    t = b["chain"][1]["rotation_text"]
    b["chain"][1]["rotation_sig"] = sign_set(sk(1), t)  # the set's domain
    refused_empty(db, b, "bad_statement")
    b = make_bundle(3)
    t = b["chain"][1]["rotation_text"]
    b["chain"][1]["rotation_sig"] = b64(sk(1).sign(b"MECON-DAKROT-v1" + t.encode()))  # no NUL
    refused_empty(db, b, "bad_statement")
    b = make_bundle(3)
    h = b["handover"]["rotation_text"]
    b["handover"]["rotation_sig"] = sign_rotation(sk(2), h)  # not the newest key
    refused_empty(db, b, "bad_statement")


@pytest.mark.parametrize("edit", [
    lambda d: d.update(v=2),
    lambda d: d.update(v=True),
    lambda d: d.update(issued_at="1790000000"),
    lambda d: d.update(issued_at=True),
    lambda d: d.update(issued_at=-1),
    lambda d: d.update(extra=1),
    lambda d: d.pop("issued_at"),
])
def test_a_statement_that_verifies_but_is_not_the_six_fields_is_a_bad_statement(db, edit):
    b = make_bundle(3)
    doc = json.loads(b["chain"][1]["rotation_text"])
    edit(doc)
    text = json.dumps(doc, sort_keys=True, separators=(",", ":"))
    b["chain"][1].update(rotation_text=text, rotation_sig=sign_rotation(sk(1), text))
    refused_empty(db, b, "bad_statement")
    b = make_bundle(3)
    doc = json.loads(b["handover"]["rotation_text"])
    edit(doc)
    text = json.dumps(doc, sort_keys=True, separators=(",", ":"))
    b["handover"] = {"rotation_text": text, "rotation_sig": sign_rotation(sk(3), text)}
    refused_empty(db, b, "bad_statement")


def test_a_statement_that_is_not_json_or_too_long_is_a_bad_statement(db):
    long = make_bundle(3)["chain"][1]["rotation_text"] + " " * 1100  # valid, signed, and over the 1,024 bytes
    for text in ("not json", "[1]", "x" * 1100, '{"v":1}', long):
        b = make_bundle(3)
        b["chain"][1].update(rotation_text=text, rotation_sig=sign_rotation(sk(1), text))
        refused_empty(db, b, "bad_statement")
    b = make_bundle(3)
    h = b["handover"]["rotation_text"] + " " * 1100
    b["handover"] = {"rotation_text": h, "rotation_sig": sign_rotation(sk(3), h)}
    refused_empty(db, b, "bad_statement")
    b = make_bundle(3)
    ok = b["chain"][1]["rotation_text"] + " " * (1024 - len(b["chain"][1]["rotation_text"]))  # exactly 1,024
    b["chain"][1].update(rotation_text=ok, rotation_sig=sign_rotation(sk(1), ok))
    do_import(db, b)
    assert bytes(db.execute("SELECT statement FROM federation_root_chain WHERE epoch = 2").fetchone()[0]) \
        == ok.encode()


def test_a_re_encoded_copy_of_a_valid_statement_fails_its_signature_in_both_directions(db):
    for forms, other in (("sorted", vfirst_text), ("vfirst", sorted_text)):
        b = make_bundle(3, forms)
        doc = json.loads(b["chain"][1]["rotation_text"])
        again = other(doc["deployment_id"], doc["from_epoch"], doc["new_public_key"], doc["issued_at"])
        assert again != b["chain"][1]["rotation_text"] and json.loads(again) == doc  # the same JSON
        b["chain"][1]["rotation_text"] = again  # the signature was made over the other order
        refused_empty(db, b, "bad_statement")
        b = make_bundle(3, forms)
        doc = json.loads(b["handover"]["rotation_text"])
        b["handover"]["rotation_text"] = other(doc["deployment_id"], doc["from_epoch"], doc["new_public_key"],
                                               doc["issued_at"])
        refused_empty(db, b, "bad_statement")
    b = make_bundle(3)
    b["chain"][1]["rotation_text"] = " " + b["chain"][1]["rotation_text"]  # whitespace is not the received text
    refused_empty(db, b, "bad_statement")


def test_a_handover_to_a_key_the_core_does_not_hold_is_not_our_root(db):
    refused_empty(db, make_bundle(3, core_key=pub(0xEE)), "not_our_root")
    refused_empty(db, make_bundle(3), "not_our_root", root=F.RootKey(bytes([0xC1]) * 32))


def test_an_authority_set_that_does_not_verify_under_the_newest_key_is_a_bad_authority_set(db):
    b = make_bundle(3)
    b["authority_set_sig"] = sign_set(sk(2), b["authority_set"])  # an older chain key
    refused_empty(db, b, "bad_authority_set")
    b = make_bundle(3)
    b["authority_set_sig"] = sign_rotation(sk(3), b["authority_set"])  # the statement's domain
    refused_empty(db, b, "bad_authority_set")
    b = make_bundle(3)
    s = b["authority_set_sig"]
    b["authority_set_sig"] = ("A" if s[0] != "A" else "B") + s[1:]
    refused_empty(db, b, "bad_authority_set")
    b = make_bundle(3)
    b["authority_set"] = b["authority_set"].replace('"authority_revision":4', '"authority_revision":9')
    refused_empty(db, b, "bad_authority_set")


def test_a_verified_set_of_another_epoch_or_deployment_or_with_revoked_ids_is_a_bad_authority_set(db):
    fw = make_bundle(3)["deployment_id"]
    for text in (old_set(fw, 2), old_set("ab" * 16, 3), old_set(fw, 3, revoked=["cd" * 16]), "[1]", '{"v":1}'):
        b = make_bundle(3)
        b["authority_set"], b["authority_set_sig"] = text, sign_set(sk(3), text)
        refused_empty(db, b, "bad_authority_set")
    members = [AU.Member(gid(OLD_MANAGERS[0]), OLD_MANAGERS[0], 5)]  # admitted above its revision 4
    bad = json.dumps({"v": 1, "deployment_id": fw, "authority_epoch": 3, "authority_revision": 4,
                      "issued_at": T0, "members": [{"instance_id": m.instance_id, "public_key": m.public_key,
                                                    "admitted_revision": m.admitted_revision} for m in members],
                      "revoked": []}, separators=(",", ":"))
    b = make_bundle(3)
    b["authority_set"], b["authority_set_sig"] = bad, sign_set(sk(3), bad)
    refused_empty(db, b, "bad_authority_set")


def test_a_genesis_key_that_is_not_the_epoch_1_root_is_a_broken_chain_and_the_id_needs_no_hash(db):
    b = make_bundle(3)
    b["genesis_public_key"] = pub(2)
    refused_empty(db, b, "broken_chain")
    from mecon_core.federation.recovery import deployment_id_of
    assert deployment_id_of(bytes.fromhex(pub(1))) != "dep_" + FW  # the id is given: it is not the genesis key's hash
    do_import(db, make_bundle(3))
    assert F.deployment_row(db)["deployment_id"] == "dep_" + FW


def test_a_configured_deployment_that_is_not_the_bundles_is_a_deployment_mismatch(db):
    refused_empty(db, make_bundle(3), "deployment_mismatch", expected_deployment_id="dep_" + "ab" * 16)


def test_the_configured_deployment_may_be_the_bundles(db):
    do_import(db, make_bundle(3), expected_deployment_id="dep_" + FW)
    assert counts(db)["federation_roots"] == 4


def test_a_core_that_holds_another_deployment_is_a_deployment_mismatch_and_the_same_is_already_imported(tmp_path):
    c = fresh_db(tmp_path)
    c.execute("INSERT INTO federation_deployment VALUES (1, ?, ?, ?)", ("dep_" + "ab" * 16, "11" * 32, T0))
    before = counts(c)
    refused(c, make_bundle(3), "deployment_mismatch")
    assert counts(c) == before and before["federation_deployment"] == 1
    d = fresh_db(tmp_path, "second.db")
    do_import(d, make_bundle(3))
    after = counts(d)
    refused(d, make_bundle(3), "already_imported")
    assert counts(d) == after


@pytest.mark.parametrize("edit", [
    lambda b: b.pop("handover"),
    lambda b: b.update(extra=1),
    lambda b: b.update(deployment_id="AB" * 16),
    lambda b: b.update(deployment_id="ab" * 15),
    lambda b: b.update(genesis_public_key="zz"),
    lambda b: b.update(chain=[]),
    lambda b: b.update(chain="x"),
    lambda b: b["chain"][0].pop("epoch"),
    lambda b: b["chain"][0].update(epoch=True),
    lambda b: b["chain"][0].update(epoch="1"),
    lambda b: b["chain"][0].update(public_key_hex="AB" * 32),
    lambda b: b["chain"][1].update(rotation_text=5),
    lambda b: b["chain"][1].update(rotation_sig=["x"]),
    lambda b: b.update(authority_set=None),
    lambda b: b.update(authority_set_sig=7),
    lambda b: b["handover"].update(rotation_sig=None),
    lambda b: b.update(handover=[]),
    lambda b: b.update(chain=b["chain"] * 17 + [{"epoch": "x"}]),
])
def test_a_bundle_that_is_not_the_shape_is_a_bad_bundle(db, edit):
    b = make_bundle(3)
    edit(b)
    # rows past the 16th are not read: a chain of 18 is chain_full whatever its rows hold
    refused_empty(db, b, "chain_full" if isinstance(b["chain"], list) and len(b["chain"]) > 16 else "bad_bundle")


def test_parse_bundle_reads_json_bytes_and_refuses_the_rest():
    b = make_bundle(3)
    assert F.parse_bundle(json.dumps(b).encode()) == b
    for data in (b"not json", b"\xff\xfe", b"[]", b"{}", json.dumps(b).encode() + b" " * F.MAX_BUNDLE_BYTES):
        with pytest.raises(F.AuthorityRefused) as e:
            F.parse_bundle(data)
        assert e.value.code == "bad_bundle"
    with pytest.raises(F.AuthorityRefused):
        F.parse_bundle("{}")  # type: ignore[arg-type]


# ---- 3. all or nothing -------------------------------------------------------------------------------------------------

def test_a_failure_after_the_rows_are_written_rolls_every_row_back(db):
    for members in (["zz"], [OLD_MANAGERS[0], OLD_MANAGERS[0].upper()], []):
        before = counts(db)
        with pytest.raises(F.AuthorityRefused) as e:
            do_import(db, make_bundle(3), members=members)
        assert e.value.code == "bad_authority_set"
        assert counts(db) == before == dict.fromkeys(TABLES, 0)
        assert not db.in_transaction


def test_an_import_after_a_refused_one_still_works(db):
    refused_empty(db, make_bundle(3, core_key=pub(0xEE)), "not_our_root")
    do_import(db, make_bundle(3))
    assert counts(db)["federation_root_chain"] == 3


def test_the_old_sets_revision_is_continued_and_the_core_goes_on_from_the_imported_state(db):
    held = do_import(db, make_bundle(3))
    assert held.authority_revision == 5
    again = F.next_set(db, CORE_ROOT, OLD_MANAGERS, NOW + 1)  # the core goes on from the imported state
    assert again.authority_revision == 6 and again.authority_epoch == 4
    rotated = F.rotate_root(db, CORE_ROOT, str(_root_file_for_rotation(db)), NOW + 2)
    assert rotated.authority_epoch == 5 and len(F.statements_from(db, 1)) == 4


def _root_file_for_rotation(c) -> Path:
    base = Path(c.execute("PRAGMA database_list").fetchone()[2]).parent / "rootdir"
    base.mkdir(mode=0o700)
    path = base / "root_key"
    write_seed_file(str(path), CORE_SEED)
    return path


# ---- 4. the operator commands ------------------------------------------------------------------------------------------

def test_new_root_writes_a_private_key_file_and_prints_only_its_public_key(tmp_path, capsys):
    path = tmp_path / "keys" / "root_key"
    path.parent.mkdir(mode=0o700)
    assert cli.main(["deployment", "new-root", str(path)]) == 0
    out = capsys.readouterr()
    public = out.out.strip()
    assert out.out == public + "\n" and len(public) == 64 and public == public.lower()
    assert bytes.fromhex(public)
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    seed = path.read_text().strip()
    assert seed not in out.out and seed not in out.err and len(seed) == 64
    assert F.load_root_key(str(path)).public_key == public
    assert seed != "00" * 32
    again = tmp_path / "keys" / "second_key"
    assert cli.main(["deployment", "new-root", str(again)]) == 0
    assert capsys.readouterr().out.strip() != public and again.read_text() != path.read_text()
    assert list(tmp_path.glob("*.sqlite3")) == [] and not (tmp_path / "data").exists()


def test_new_root_refuses_an_existing_file_or_link_and_changes_nothing(tmp_path, capsys):
    path = tmp_path / "root_key"
    write_seed_file(str(path), CORE_SEED)
    before = path.read_bytes()
    assert cli.main(["deployment", "new-root", str(path)]) == 1
    out = capsys.readouterr()
    assert out.out == "" and "never replaced" in out.err and path.read_bytes() == before
    link = tmp_path / "link"
    link.symlink_to(tmp_path / "elsewhere")
    assert cli.main(["deployment", "new-root", str(link)]) == 1
    assert not (tmp_path / "elsewhere").exists()
    capsys.readouterr()
    assert cli.main(["deployment", "new-root", str(tmp_path / "no" / "such" / "dir" / "k")]) == 1
    assert "cannot be created" in capsys.readouterr().err


def cli_world(tmp: Path, capsys, *, deployment_id: str | None = None):
    keys = tmp / "keys"
    keys.mkdir(mode=0o700)
    root_file = keys / "root_key"
    assert cli.main(["deployment", "new-root", str(root_file)]) == 0
    public = capsys.readouterr().out.strip()
    manager = jobs_api.generate_key_file(str(keys / "manager_key"))
    fw = FW

    def config(revision: int = 1) -> str:
        extra = (f'[signer]\nmanager_key_file = "{keys / "manager_key"}"\ndeployment_id = "{(deployment_id or "dep_" + fw)[4:]}"\n'
                 f'authority_revision = {revision}\n[deployment]\nroot_key_file = "{root_file}"\n'
                 f'deployment_id = "{deployment_id or "dep_" + fw}"\n')
        return write_toml(tmp / "full.toml", str(tmp / "data"), extra=extra)

    return public, manager, config, root_file


def test_import_handover_stores_the_takeover_prints_public_values_and_the_core_starts_on_it(tmp_path, capsys):
    public, manager, config, root_file = cli_world(tmp_path, capsys)
    bundle = make_bundle(3, "mixed", core_key=public)
    path = tmp_path / "bundle.json"
    path.write_text(json.dumps(bundle))
    assert cli_import(config(), path, "--member", manager.public_key) == 0
    out = capsys.readouterr()
    shown = json.loads(out.out)
    assert shown["authority_epoch"] == 4 and shown["authority_revision"] == 5 and shown["dak"] == public
    assert shown["deployment_id"] == "dep_" + bundle["deployment_id"]
    seed = root_file.read_text().strip()
    for text in (out.out, out.err):
        assert seed not in text
    assert "authority_revision = 5" in out.err
    core = Core(load(config(revision=5))).open()
    try:
        held = build_authority(core)
        assert held.authority_epoch == 4 and held.dak == public
        assert [m["public_key"] for m in json.loads(held.authority_set)["members"]] == [manager.public_key]
    finally:
        core.close()
    # a second run is refused and stores nothing more
    assert cli_import(config(5), str(path)) == 1
    assert "already_imported" in capsys.readouterr().err


def test_import_handover_keeps_the_old_members_without_member_and_refuses_the_rest_storing_nothing(tmp_path, capsys):
    public, manager, config, root_file = cli_world(tmp_path, capsys)
    bundle = make_bundle(3, core_key=public)
    path = tmp_path / "bundle.json"
    path.write_text(json.dumps(bundle))
    fed = lambda: connect(Core(load(config())).path(F.MODULE.file), busy_timeout_ms=1000)  # noqa: E731
    # no [deployment] section
    bare = write_toml(tmp_path / "bare.toml", str(tmp_path / "data"))
    assert cli_import(bare, str(path)) == 1
    assert "no [deployment] section" in capsys.readouterr().err
    # a bundle that cannot be read, or is not a bundle
    assert cli_import(config(), str(tmp_path / "missing.json")) == 1
    assert "cannot be read" in capsys.readouterr().err
    junk = tmp_path / "junk.json"
    junk.write_text("{}")
    assert cli_import(config(), str(junk)) == 1
    assert "bad_bundle" in capsys.readouterr().err
    # a bundle whose handover is to another key
    other = tmp_path / "other.json"
    other.write_text(json.dumps(make_bundle(3, core_key=pub(0xEE))))
    assert cli_import(config(), str(other)) == 1
    assert "not_our_root" in capsys.readouterr().err
    assert cli_import(config(), str(path)) == 0
    capsys.readouterr()
    c = fed()
    try:
        assert counts(c)["federation_root_chain"] == 3  # the one good run, after all the refusals stored nothing
        held = F.held_set(c)
        assert [m["public_key"] for m in json.loads(held.authority_set)["members"]] == OLD_MANAGERS
    finally:
        c.close()


def test_import_handover_refuses_a_deployment_that_is_not_the_configured_one_and_stores_nothing(tmp_path, capsys):
    public, manager, config, root_file = cli_world(tmp_path, capsys, deployment_id="dep_" + "ab" * 16)
    path = tmp_path / "bundle.json"
    path.write_text(json.dumps(make_bundle(3, core_key=public)))
    assert cli_import(config(), str(path)) == 1
    assert "deployment_mismatch" in capsys.readouterr().err
    c = connect(Core(load(config())).path(F.MODULE.file), busy_timeout_ms=1000)
    try:
        assert counts(c) == dict.fromkeys(TABLES, 0)
    finally:
        c.close()


# ---- 5. the revocation register is carried -----------------------------------------------------------------------------

REVOKED_KEYS = [pub(0x31), pub(0x32)]


def test_two_revoked_ids_are_carried_in_order_and_the_next_set_signed_by_the_new_root_names_them(db):
    bundle = make_bundle(3, revoked_keys=REVOKED_KEYS)
    held = do_import(db, bundle)
    rows = db.execute("SELECT position, manager_id, public_key, revoked_at, revoked_revision FROM federation_revoked "
                      "ORDER BY position").fetchall()
    assert [(r["manager_id"], r["public_key"], r["revoked_at"], r["revoked_revision"]) for r in rows] == [
        (gid(k), k, T0 + 10 + i, 4) for i, k in enumerate(REVOKED_KEYS)]
    assert F.revocation_register(db) == [{"manager_id": gid(k), "public_key": k,
                                          "revoked_at": T0 + 10 + i, "revoked_revision": 4}
                                         for i, k in enumerate(REVOKED_KEYS)]
    old = json.loads(bundle["authority_set"])["revoked"]
    assert old == [gid(k) for k in REVOKED_KEYS]
    doc = json.loads(held.authority_set)
    assert doc["revoked"] == old  # the same ids, in the same order
    assert F.verify_set(CORE_ROOT.public_key, held.authority_set, held.authority_set_sig)
    # a revoked key is never admitted again
    with pytest.raises(F.AuthorityRefused) as e:
        F.next_set(db, CORE_ROOT, OLD_MANAGERS + [REVOKED_KEYS[0]], NOW + 1)
    assert e.value.code == "key_in_use"


def test_a_register_that_is_not_the_sets_revoked_list_one_to_one_is_a_bad_authority_set(db):
    a, b = revoked_entries(REVOKED_KEYS)
    for register in ([b, a], [a], [], [a, b, revoked_entries([pub(0x33)])[0]], [a, dict(b, manager_id="ab" * 16)]):
        bundle = make_bundle(3, revoked_keys=REVOKED_KEYS)
        bundle["revoked"] = register
        refused_empty(db, bundle, "bad_authority_set")
    bundle = make_bundle(3)  # the set lists none, the register one
    bundle["revoked"] = [a]
    refused_empty(db, bundle, "bad_authority_set")


def test_a_revoked_id_or_key_listed_twice_or_a_revoked_key_that_is_a_member_is_a_bad_authority_set(db):
    a, b = revoked_entries(REVOKED_KEYS)
    for second in (dict(b, manager_id=a["manager_id"]), dict(b, public_key=a["public_key"])):
        bundle = make_bundle(3)
        bundle["revoked"] = [a, second]
        doc = json.loads(old_set(FW, 3))
        doc["revoked"] = [a["manager_id"], second["manager_id"]] if second["manager_id"] != a["manager_id"] else [
            a["manager_id"], b["manager_id"]]
        text = json.dumps(doc, separators=(",", ":"))
        bundle["authority_set"], bundle["authority_set_sig"] = text, sign_set(sk(3), text)
        if second["manager_id"] == a["manager_id"]:
            bundle["revoked"] = [a, dict(b, manager_id=a["manager_id"])]
        refused_empty(db, bundle, "bad_authority_set")
    # a revoked entry whose key is a member's, under another id
    bundle = make_bundle(3, revoked_keys=[pub(0x35)])
    bundle["revoked"][0]["public_key"] = OLD_MANAGERS[1]
    refused_empty(db, bundle, "bad_authority_set")


def test_a_revoked_id_that_is_also_a_member_is_a_bad_authority_set(db):
    # the set lists the same manager as member and as revoked (written by hand: set_text will not make it)
    doc = json.loads(old_set(FW, 3))
    doc["revoked"] = [gid(OLD_MANAGERS[0])]
    text = json.dumps(doc, separators=(",", ":"))
    bundle = make_bundle(3)
    bundle["revoked"] = revoked_entries([OLD_MANAGERS[0]])
    bundle["authority_set"], bundle["authority_set_sig"] = text, sign_set(sk(3), text)
    refused_empty(db, bundle, "bad_authority_set")


def test_a_revoked_key_given_as_a_member_rolls_the_register_back(db):
    for members in ([REVOKED_KEYS[0]], [OLD_MANAGERS[0], REVOKED_KEYS[1]]):
        with pytest.raises(F.AuthorityRefused) as e:
            do_import(db, make_bundle(3, revoked_keys=REVOKED_KEYS), members=members)
        assert e.value.code == "key_in_use"
        assert counts(db) == dict.fromkeys(TABLES, 0)


def test_a_register_of_17_in_a_signed_set_is_refused_and_16_are_carried_with_the_newest_16_kept_later(db):
    keys = [pub(0x40 + i) for i in range(17)]
    # a 17-id set is written by hand and signed (set_text refuses to make one): the firmware's limit refuses it
    doc = json.loads(old_set(FW, 3))
    doc["revoked"] = [gid(k) for k in keys]
    text = json.dumps(doc, separators=(",", ":"))
    b = make_bundle(3)
    b["revoked"] = revoked_entries(keys)
    b["authority_set"], b["authority_set_sig"] = text, sign_set(sk(3), text)
    refused_empty(db, b, "bad_authority_set")
    held = do_import(db, make_bundle(3, revoked_keys=keys[:16]))
    assert json.loads(held.authority_set)["revoked"] == [gid(k) for k in keys[:16]]
    after = F.revoke_manager(db, CORE_ROOT, gid(OLD_MANAGERS[0]), NOW + 5)
    assert len(F.revocation_register(db)) == 17
    assert json.loads(after.authority_set)["revoked"] == [gid(k) for k in keys[1:16]] + [
        gid(OLD_MANAGERS[0])]  # the newest 16 of the register: the oldest imported one falls off


@pytest.mark.parametrize("edit", [
    lambda b: b.pop("revoked"),
    lambda b: b.update(revoked="x"),
    lambda b: b.update(revoked=[1]),
    lambda b: b["revoked"].append({"manager_id": "ab" * 16, "public_key": "cd" * 32}),
    lambda b: b["revoked"].append({"manager_id": "ab" * 16, "public_key": "cd" * 32, "revoked_at": 1, "x": 2}),
    lambda b: b["revoked"].append({"manager_id": "AB" * 16, "public_key": "cd" * 32, "revoked_at": 1}),
    lambda b: b["revoked"].append({"manager_id": "ab" * 16, "public_key": "cd" * 31, "revoked_at": 1}),
    lambda b: b["revoked"].append({"manager_id": "ab" * 16, "public_key": "cd" * 32, "revoked_at": "1"}),
    lambda b: b["revoked"].append({"manager_id": "ab" * 16, "public_key": "cd" * 32, "revoked_at": True}),
    lambda b: b["revoked"].append({"manager_id": "ab" * 16, "public_key": "cd" * 32, "revoked_at": -1}),
])
def test_a_revoked_entry_that_is_not_the_shape_is_a_bad_bundle(db, edit):
    b = make_bundle(3)
    edit(b)
    refused_empty(db, b, "bad_bundle")


# ---- 6. a given Deployment id: no hash rule, a marker, and a created Deployment keeps its rule ------------------------

def test_an_imported_deployment_is_marked_and_a_created_one_is_not(db, tmp_path):
    assert F.deployment_row(db) is None
    do_import(db, make_bundle(3))
    assert F.deployment_row(db)["id_given"] is True
    assert db.execute("SELECT count(*) FROM federation_deployment_given").fetchone()[0] == 1
    for sql in ("UPDATE federation_deployment_given SET imported_at = 1", "DELETE FROM federation_deployment_given"):
        with pytest.raises(sqlite3.DatabaseError):
            db.execute(sql)
    other = fresh_db(tmp_path, "created.db")
    F.record_deployment(other, "dep_" + F.deployment_id_of(bytes([5]) * 32)[4:], (bytes([5]) * 32).hex(), pub(1), T0)
    assert F.deployment_row(other)["id_given"] is False


def test_the_imported_deployments_root_is_not_sealed_and_says_why(db):
    do_import(db, make_bundle(3))
    with pytest.raises(F.AuthorityRefused) as e:
        F.sealed_root(db, CORE_ROOT)
    assert e.value.code == "genesis_not_held"
    assert "recovery" in str(e.value) and CORE_ROOT.public_key not in str(e.value)


def test_a_created_deployment_still_has_its_root_sealed_and_the_hash_rule_enforced(tmp_path):
    c = fresh_db(tmp_path, "created.db")
    genesis = bytes.fromhex(pub(5))
    F.record_deployment(c, F.deployment_id_of(genesis), genesis.hex(), CORE_ROOT.public_key, T0)
    assert json.loads(F.sealed_root(c, CORE_ROOT))["deployment_id"] == F.deployment_id_of(genesis)
    bad = fresh_db(tmp_path, "bad.db")
    F.record_deployment(bad, "dep_" + FW, genesis.hex(), CORE_ROOT.public_key, T0)  # an id that is not the hash
    with pytest.raises(F.AuthorityRefused) as e:
        F.sealed_root(bad, CORE_ROOT)
    assert e.value.code == "deployment_mismatch"


def test_discovery_of_an_imported_deployment_needs_the_stored_genesis_key_and_a_created_one_the_hash(tmp_path):
    from test_federation_discovery import Env, priv, pub as dpub, raw_pub

    env = Env(tmp_path)
    given = "dep_" + FW
    env.deployment_id = env.spec["deployment_id"] = given  # not the hash of the genesis key
    root = F.load_root_key(str(env.root_file))
    with pytest.raises(F.DiscoveryRefused, match="not derived from genesis_key"):
        F.load_discovery(env.cfg(), given, root)  # a created Deployment: the hash rule
    genesis = raw_pub(priv("t-genesis")).hex()
    disc = F.load_discovery(env.cfg(), given, root, given_genesis_hex=genesis)
    assert disc.deployment_id == given and disc.catalogue("full")["deployment_id"] == given
    with pytest.raises(F.DiscoveryRefused, match="imported with"):
        F.load_discovery(env.cfg(), given, root, given_genesis_hex=raw_pub(priv("t-root")).hex())
    assert dpub("t-genesis")  # the spec's genesis key is the one given


def test_the_app_builds_discovery_for_an_imported_deployment_and_a_backup_has_no_seal(tmp_path, capsys):
    import dataclasses
    from test_federation_discovery import D, INSTANCE_ID, T0 as DT0, seed

    public, manager, config, root_file = cli_world(tmp_path, capsys)
    bundle = make_bundle(3, core_key=public)
    path = tmp_path / "bundle.json"
    path.write_text(json.dumps(bundle))
    assert cli_import(config(), path, "--member", manager.public_key) == 0
    capsys.readouterr()
    assert cli.main(["--config", config(), "deployment", "show"]) == 0
    shown = json.loads(capsys.readouterr().out)
    assert shown["id_given"] is True and shown["deployment_id"] == "dep_" + FW
    link = {"from": D.b64u(bytes.fromhex(pub(1))), "to": D.b64u(bytes.fromhex(public))}  # epoch 1 root -> new root
    chain = [{**link, "signature": D.b64u(sk(1).sign(D.jcs(link)))}]
    inst_file = tmp_path / "keys" / "instance"
    write_seed_file(str(inst_file), seed("t-cloud"))
    from test_federation_discovery import priv as dpriv, raw_pub as draw
    spec = {"deployment_id": "dep_" + FW, "genesis_key": link["from"], "root_key": link["to"], "root_chain": chain,
            "version": 1, "issued_at": DT0, "expires_at": DT0 + 86400,
            "endpoints": [{"id": "cloud", "kind": "cloud", "instance_id": INSTANCE_ID,
                           "instance_key": D.b64u(draw(dpriv("t-cloud"))), "origin": "https://reader.example.test",
                           "tls": {"mode": "public_ca"}}], "revoked_instances": []}
    spec_file = tmp_path / "spec.json"
    spec_file.write_text(json.dumps(spec))
    from mecon_core.config import EndpointsConfig
    from mecon_core.app import build_discovery
    cfg = dataclasses.replace(load(config(revision=5)),
                              endpoints=EndpointsConfig(str(spec_file), str(inst_file), INSTANCE_ID))
    core = Core(cfg).open()
    try:
        assert build_discovery(core).deployment_id == "dep_" + FW
        out = core.backup(str(tmp_path / "backups"))
    finally:
        core.close()
    assert "root-seal.json" not in os.listdir(out) and "core.sqlite3" in os.listdir(out)
    bare = Core(dataclasses.replace(cfg, deployment=None, endpoints=None)).backup(str(tmp_path / "bare"))
    assert "core.sqlite3" in os.listdir(bare)  # no seal can be made for it, so none is asked for
    spec["genesis_key"] = D.b64u(bytes.fromhex(pub(7)))  # a genesis key this Deployment was not imported with
    spec_file.write_text(json.dumps(spec))
    core = Core(cfg).open()
    try:
        from mecon_core.errors import StartRefused
        with pytest.raises(StartRefused, match="imported with"):
            build_discovery(core)
    finally:
        core.close()


def test_a_backup_of_a_created_deployment_whose_root_cannot_be_sealed_fails_rather_than_going_without_a_seal(
        tmp_path, monkeypatch, capsys):
    from federation_helpers import World
    from mecon_core import backup as B

    w = World(tmp_path, monkeypatch, capsys)
    assert w.status == 0, w.err
    core = Core(w.cfg()).open()
    try:
        build_authority(core)
        os.unlink(w.root_file)
        write_seed_file(str(w.root_file), bytes([0x42]) * 32)  # a root that is not the Deployment's current one
        with pytest.raises(B.BackupFailed, match="cannot be sealed"):
            core.backup(str(tmp_path / "out"))
    finally:
        core.close()


# ---- 7. instance ids are given, not derived ------------------------------------------------------------------------------

def test_an_imported_set_with_random_ids_keeps_them_in_every_set_issued_after_the_import(db):
    assert all(gid(k) != AU.instance_id_of(k) for k in OLD_MANAGERS + REVOKED_KEYS)
    bundle = make_bundle(3, revoked_keys=REVOKED_KEYS)
    held = do_import(db, bundle)
    doc = json.loads(held.authority_set)
    assert [(m["instance_id"], m["public_key"]) for m in doc["members"]] == [(gid(k), k) for k in OLD_MANAGERS]
    assert doc["revoked"] == [gid(k) for k in REVOKED_KEYS]
    assert [r["manager_id"] for r in F.revocation_register(db)] == [gid(k) for k in REVOKED_KEYS]
    again = F.next_set(db, CORE_ROOT, OLD_MANAGERS, NOW + 1)
    assert [m["instance_id"] for m in json.loads(again.authority_set)["members"]] == [gid(k) for k in OLD_MANAGERS]
    assert json.loads(again.authority_set)["revoked"] == [gid(k) for k in REVOKED_KEYS]
    rotated = F.rotate_root(db, CORE_ROOT, str(_root_file_for_rotation(db)), NOW + 2)
    assert [m["instance_id"] for m in json.loads(rotated.authority_set)["members"]] == [gid(k) for k in OLD_MANAGERS]
    assert F.verify_set(F.current_root(db)[1], rotated.authority_set, rotated.authority_set_sig)


def test_a_new_member_gets_its_derived_id_and_the_old_ones_keep_theirs(db):
    new = pub(0x50)
    do_import(db, make_bundle(3))
    held = F.next_set(db, CORE_ROOT, OLD_MANAGERS[:2] + [new], NOW + 1)
    assert [(m["instance_id"], m["admitted_revision"]) for m in json.loads(held.authority_set)["members"]] == [
        (gid(OLD_MANAGERS[0]), 1), (gid(OLD_MANAGERS[1]), 3), (AU.instance_id_of(new), 6)]


def test_revoke_manager_finds_a_member_by_its_given_id_and_not_by_the_derived_one(db):
    do_import(db, make_bundle(3))
    with pytest.raises(F.AuthorityRefused) as e:
        F.revoke_manager(db, CORE_ROOT, AU.instance_id_of(OLD_MANAGERS[0]), NOW + 1)
    assert e.value.code == "not_a_member"
    held = F.revoke_manager(db, CORE_ROOT, gid(OLD_MANAGERS[0]), NOW + 2)
    doc = json.loads(held.authority_set)
    assert [m["instance_id"] for m in doc["members"]] == [gid(k) for k in OLD_MANAGERS[1:]]
    assert doc["revoked"] == [gid(OLD_MANAGERS[0])]
    assert F.revocation_register(db) == [{"manager_id": gid(OLD_MANAGERS[0]), "public_key": OLD_MANAGERS[0],
                                          "revoked_at": NOW + 2, "revoked_revision": 6}]
    with pytest.raises(F.AuthorityRefused) as e:
        F.next_set(db, CORE_ROOT, OLD_MANAGERS[1:] + [OLD_MANAGERS[0]], NOW + 3)
    assert e.value.code == "key_in_use"


def test_a_new_key_whose_derived_id_shares_6_bytes_with_a_given_id_is_a_manager_id_collision(db):
    new = pub(0x51)
    clash = AU.instance_id_of(new)[:12] + "00" * 10  # a given id that begins like the new key's derived id
    do_import(db, make_bundle(3, ids={OLD_MANAGERS[0]: clash}))
    before = counts(db)
    with pytest.raises(F.AuthorityRefused) as e:
        F.next_set(db, CORE_ROOT, OLD_MANAGERS + [new], NOW + 1)
    assert e.value.code == "manager_id_collision" and counts(db) == before
    assert F.next_set(db, CORE_ROOT, OLD_MANAGERS, NOW + 1).authority_revision == 6  # the old members alone are fine


def test_a_new_key_whose_derived_id_is_a_revoked_given_id_is_never_admitted(db):
    new = pub(0x52)
    do_import(db, make_bundle(3, revoked_keys=[pub(0x53)], ids={pub(0x53): AU.instance_id_of(new)}))
    with pytest.raises(F.AuthorityRefused) as e:
        F.next_set(db, CORE_ROOT, OLD_MANAGERS + [new], NOW + 1)
    assert e.value.code == "key_in_use"


def test_an_old_member_that_shares_6_bytes_with_a_revoked_id_stops_the_import_and_stores_nothing(db):
    bundle = make_bundle(3, revoked_keys=[pub(0x54)], ids={pub(0x54): gid(OLD_MANAGERS[0])[:12] + "ff" * 10})
    with pytest.raises(F.AuthorityRefused) as e:  # the next set could not be issued
        do_import(db, bundle)
    assert e.value.code == "manager_id_collision" and counts(db) == dict.fromkeys(TABLES, 0)


def test_revoke_manager_refuses_this_cores_own_manager_by_the_id_the_set_lists_for_its_key(tmp_path, capsys):
    public, manager, config, root_file = cli_world(tmp_path, capsys)
    others = OLD_MANAGERS[:2]
    bundle = make_bundle(3, core_key=public, member_keys=[manager.public_key] + others)
    path = tmp_path / "bundle.json"
    path.write_text(json.dumps(bundle))
    assert cli_import(config(), str(path)) == 0
    capsys.readouterr()
    assert gid(manager.public_key) != manager.instance_id  # the set lists this core's own key under a random id
    assert cli.main(["--config", config(5), "deployment", "revoke-manager", gid(manager.public_key)]) == 1
    assert "own_manager" in capsys.readouterr().err
    # the derived id is no member's, and another member can be revoked
    assert cli.main(["--config", config(5), "deployment", "revoke-manager", manager.instance_id]) == 1
    assert "own_manager" not in capsys.readouterr().err
    assert cli.main(["--config", config(5), "deployment", "revoke-manager", gid(others[0])]) == 0
    capsys.readouterr()


def test_the_derived_id_of_a_member_is_not_what_the_checks_compare(db):
    # a revoked entry has the id that member 0's key would derive (under another key): member 0's listed id is another
    # one, so it is no revoked id and the old members go on; and member 0's given id begins like member 1's derived
    # id, which is no collision either, as member 1 is listed under its own given id
    b = make_bundle(3, revoked_keys=[pub(0x55)], ids={pub(0x55): AU.instance_id_of(OLD_MANAGERS[0]),
                                                      OLD_MANAGERS[0]: AU.instance_id_of(OLD_MANAGERS[1])[:12] + "00" * 10})
    do_import(db, b)
    held = F.next_set(db, CORE_ROOT, OLD_MANAGERS, NOW + 1)
    assert [m["public_key"] for m in json.loads(held.authority_set)["members"]] == OLD_MANAGERS


def test_revoke_manager_refuses_this_cores_own_manager_by_its_derived_id_when_the_set_does_not_list_its_key(
        tmp_path, capsys):
    public, manager, config, root_file = cli_world(tmp_path, capsys)
    path = tmp_path / "bundle.json"
    path.write_text(json.dumps(make_bundle(3, core_key=public)))
    assert cli_import(config(), str(path)) == 0
    capsys.readouterr()
    assert cli.main(["--config", config(5), "deployment", "revoke-manager", manager.instance_id]) == 1
    assert "own_manager" in capsys.readouterr().err


# ---- 6. the bundle is bound by its digest (the revoked register is unsigned) -------------------------------------------

def test_a_wrong_expected_digest_is_refused_and_stores_nothing(db):
    data = raw(make_bundle(3))
    refused_empty(db, data, "digest_mismatch", expect_sha256=digest(data + b" "))
    refused_empty(db, data, "digest_mismatch", expect_sha256="0" * 64)
    # one digit off, at the end (a prefix-only comparison would pass this one only if the prefix were short)
    last = digest(data)[:-1] + ("0" if digest(data)[-1] != "0" else "1")
    refused_empty(db, data, "digest_mismatch", expect_sha256=last)
    first = ("0" if digest(data)[0] != "0" else "1") + digest(data)[1:]
    refused_empty(db, data, "digest_mismatch", expect_sha256=first)


def test_a_missing_expected_digest_is_refused_and_stores_nothing(db):
    refused_empty(db, make_bundle(3), "digest_required", expect_sha256=None)
    with pytest.raises(F.AuthorityRefused) as e:
        F.import_handover(db, raw(make_bundle(3)), CORE_ROOT, NOW)  # the keyword is not defaulted to a pass
    assert e.value.code == "digest_required"
    assert counts(db) == dict.fromkeys(TABLES, 0)


@pytest.mark.parametrize("bad", ["", "abc", "A" * 64, "g" * 64, "0" * 63, "0" * 65, " " + "0" * 63, "0" * 64 + "\n", 5, b"0" * 64])
def test_a_malformed_expected_digest_is_refused_and_stores_nothing(db, bad):
    data = raw(make_bundle(3))
    refused_empty(db, data, "bad_digest", expect_sha256=bad)
    assert digest(data).upper() != digest(data)  # the upper-case form of the right digest is malformed too
    refused_empty(db, data, "bad_digest", expect_sha256=digest(data).upper())


def test_the_digest_is_checked_before_the_bundle_is_read(db):
    # bytes that are not a bundle at all: the digest decides first, so a wrong one is named, not bad_bundle
    refused_empty(db, b"not json", "digest_mismatch", expect_sha256="0" * 64)
    refused_empty(db, b"x" * (HO.MAX_BUNDLE_BYTES + 1), "digest_mismatch", expect_sha256="0" * 64)
    refused_empty(db, b"not json", "bad_digest", expect_sha256="zz")
    # the right digest of a non-bundle gets past it, to the bundle's own refusal
    refused_empty(db, b"not json", "bad_bundle")


def test_the_correct_digest_is_accepted(db):
    data = raw(make_bundle(3))
    held = do_import(db, data, expect_sha256=digest(data))
    assert held.authority_epoch == 4
    assert counts(db)["federation_root_chain"] == 3
    assert F.bundle_sha256(data) == digest(data)


def test_a_bundle_altered_after_its_digest_was_taken_is_refused(db):
    bundle = make_bundle(3, revoked_keys=REVOKED_KEYS)
    original = raw(bundle)
    taken = digest(original)
    # drop one revoked key from the unsigned register, and the same id from nothing else: the set check alone would
    # refuse this too, so also try the edit the set check cannot see (the revoked_at of an entry)
    dropped = json.loads(original)
    dropped["revoked"] = dropped["revoked"][:-1]
    refused_empty(db, dropped, "digest_mismatch", expect_sha256=taken)
    retimed = json.loads(original)
    retimed["revoked"][0]["revoked_at"] += 1
    refused_empty(db, retimed, "digest_mismatch", expect_sha256=taken)
    # a re-serialisation with the same content is other bytes, so another digest
    refused_empty(db, json.dumps(json.loads(original), indent=1).encode(), "digest_mismatch", expect_sha256=taken)
    do_import(db, original, expect_sha256=taken)  # the unaltered bytes still import


def test_import_handover_needs_the_digest_and_prints_the_bundles_digest_only(tmp_path, capsys):
    public, manager, config, root_file = cli_world(tmp_path, capsys)
    bundle = make_bundle(3, core_key=public, revoked_keys=REVOKED_KEYS)
    path = tmp_path / "bundle.json"
    path.write_bytes(raw(bundle))
    good = digest(path.read_bytes())
    c = lambda: connect(Core(load(config())).path(F.MODULE.file), busy_timeout_ms=1000)  # noqa: E731

    def stored() -> dict:
        conn = c()
        try:
            return counts(conn)
        finally:
            conn.close()

    for sha, code in ((None, "digest_required"), ("abc", "bad_digest"), ("0" * 64, "digest_mismatch")):
        assert cli_import(config(), path, sha=sha) == 1
        err = capsys.readouterr().err
        assert code in err and "nothing was stored" in err
        assert good in err  # the operator sees the digest to compare
        for field in (bundle["authority_set_sig"], bundle["handover"]["rotation_sig"], REVOKED_KEYS[0]):
            assert field not in err
        assert stored() == dict.fromkeys(TABLES, 0)
    assert cli_import(config(), path) == 0
    out = capsys.readouterr()
    assert good in out.err and good not in out.out
    assert stored()["federation_root_chain"] == 3


def test_a_wrong_digest_is_named_before_any_database_state_is_read(db):
    data = raw(make_bundle(3))
    do_import(db, data)
    before = counts(db)
    # the Deployment is already held, but the digest is what is refused, and nothing changes
    refused(db, data, "digest_mismatch", expect_sha256="0" * 64)
    refused(db, data, "already_imported")
    assert counts(db) == before
