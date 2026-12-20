"""Taking over a running Deployment's root by rotation (Issue #17): a Backend that already runs a Deployment (the old
peer) hands its root to this core, and no private key moves. Internal to the federation module; ``api`` exposes it.
The contracts are the join-recovery contract (``jr-dak-rotate``, ``jr-dak-window``) and the firmware's management
authority contract (``docs/contract/AUTHORITY.md``, sections 3.1 and 3.2).

**The two steps.** ``new_root_file`` (the operator command ``deployment new-root``) draws a new root seed into a new key
file with the custody of the root key file (``keyfile.write_seed_file``: exclusive create, mode 0600, no link followed,
synced) and returns only its public key; it never touches the database. The old peer then signs a rotation of its
newest root to that public key, and ``import_handover`` (``deployment import-handover``) takes what it exported.

**The bundle** is one JSON object, at most 256 KiB, all public:

- ``deployment_id``: the firmware form, 32 lowercase hex digits.
- ``genesis_public_key``: the Deployment's genesis public key, 64 lowercase hex digits, which for this Deployment is
  its epoch 1 root key (the first chain row's). The id of a Deployment taken over is given, not derived: the old peer's
  is 16 random bytes that every device pinned at its first provisioning, so it is not the hash of the genesis key and
  the import never requires that. The store keeps the genesis key beside the id and marks the Deployment as imported
  (``federation_deployment_given``), so the checks that hold a created Deployment to the hash rule use the stored id
  here instead.
- ``chain``: a list of ``{"epoch", "public_key_hex", "rotation_text", "rotation_sig"}``, epochs 1, 2, 3 and so on with
  no gap, each key 64 lowercase hex digits. Epoch 1 has ``null`` for both statement fields; every later row holds the
  statement that its previous row's key signed to rotate to this row's key (text and standard base64 signature).
- ``authority_set`` and ``authority_set_sig``: the old peer's current authority set text and signature (epoch of the
  newest chain row).
- ``revoked``: the old peer's revocation register as the set carries it, ``[{"manager_id", "public_key",
  "revoked_at"}]`` (32 hex digits, 64 hex digits, an integer of seconds), exactly the set's ``revoked`` ids in the same
  order. The set text has only the ids, so each pair is taken from the bundle, as the genesis key is. Ids and keys
  are unique, and none is also a member's.

**Instance ids are given, not derived.** The old peer's manager ids are random and the devices accept them as they are:
a member's ``(instance_id, public_key)`` pair is as the set's signature binds it, and ``instance_id_of`` is never
applied to the old peer's members or to the revoked entries. Every set issued after the import keeps a member's listed
id (``rotation``) and derives an id only for a key new to the set.
- ``handover``: ``{"rotation_text", "rotation_sig"}``, the statement that rotates the newest chain key to this core's
  new root, at epoch newest + 1.

**The bundle is bound by its digest.** The revoked-keys register is not signed (the set text carries only the ids), so
an altered bundle could drop a revoked key. The operator therefore supplies the bundle's SHA-256 (``--expect-sha256``,
64 lowercase hex digits), taken from the old peer over a channel of its own, and the import compares it with the
SHA-256 of the exact bytes read. The comparison is the first step: before the bytes are parsed and before any database
access, a digest that is missing (``digest_required``), malformed (``bad_digest``) or different (``digest_mismatch``)
refuses the import. The operator command prints the bundle's SHA-256 and nothing else of its contents.

**What is verified before anything is stored**, in this order, each failure a named ``AuthorityRefused`` that stores
nothing: the digest (above); the bundle's shape (``bad_bundle``) and, when the config names the Deployment, that it is the bundle's
(``deployment_mismatch``); the chain's length, at most 16 epochs with the handover (``chain_full``); the genesis key
the first row's, epoch 1 without a statement and every later epoch the previous one plus 1, keys distinct
(``broken_chain``); for each later row, the
statement's text, as the exact bytes received behind ``MECON-DAKROT-v1`` and 0x00, verifies under the previous row's key
(``bad_statement``), and parses as the six fields ``v`` (1), ``deployment_id``, ``from_epoch``, ``to_epoch``,
``new_public_key`` and ``issued_at`` (an integer; ``bad_statement`` otherwise) with the bundle's deployment id
(``foreign_deployment``), ``from_epoch`` the previous epoch, ``to_epoch`` one more and ``new_public_key`` this row's key
(``broken_chain``); the handover statement the same under the newest chain key at the next epoch, and its
``new_public_key`` the public key of this core's root key file (``not_our_root``); the authority set verifies under
the newest chain key, is of the bundle's Deployment and the newest epoch, within the firmware's limits, and its revoked
ids are the bundle's ``revoked`` register one to one, unique, none also a member (``bad_authority_set``). Then, in
the write transaction, this core must hold no Deployment (``already_imported`` for the same one, ``deployment_mismatch``
for another).

**Never re-serialised.** A statement is verified and stored as the text received, byte for byte: peers write the same
fields in different key orders (one signs compact JSON with sorted keys, this core puts ``v`` first), and a signature
only holds for the bytes it was made over. ``statements_from`` therefore returns the imported statements exactly as
received.

**What is stored**, all in one transaction or nothing: the Deployment and its imported marker, every chain row
and the handover row in ``federation_roots`` and ``federation_root_chain`` (as ``rotate_root`` stores them), the
revocation register in ``federation_revoked`` (in order, at the old set's revision, as ``revoke_manager`` stores it), the old peer's set as held at its
epoch, and the next set, signed by the new root at the new epoch with the revision after the old one's, keeping the old
set's members unless ``members`` is given.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import sqlite3

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from ..db import transaction
from ..keyfile import write_seed_file
from .authority import (HEX32, HEX64, AuthorityRefused, HeldSet, Member, RootKey, deployment_row,
                        set_text, verify_rotation, verify_set)
from .rotation import MAX_CHAIN_EPOCH, _issue

MAX_BUNDLE_BYTES = 256 * 1024
MAX_STATEMENT_BYTES = 1024  # the federation_root_chain column's bound
STATEMENT_FIELDS = frozenset({"v", "deployment_id", "from_epoch", "to_epoch", "new_public_key", "issued_at"})
BUNDLE_FIELDS = frozenset({"deployment_id", "genesis_public_key", "chain", "authority_set", "authority_set_sig",
                           "revoked", "handover"})
REVOKED_FIELDS = frozenset({"manager_id", "public_key", "revoked_at"})
CHAIN_FIELDS = frozenset({"epoch", "public_key_hex", "rotation_text", "rotation_sig"})
HANDOVER_FIELDS = frozenset({"rotation_text", "rotation_sig"})


def new_root_file(path: str) -> str:
    """A new root seed in the new file ``path`` (mode 0600, exclusive create, no link followed, synced, its directory
    synced); returns its public key, 64 lowercase hex digits. Never touches a database and never shows the seed.
    ``FileExistsError`` when anything is at ``path``."""
    if os.path.lexists(path):
        raise FileExistsError(path)
    seed = Ed25519PrivateKey.generate().private_bytes_raw()
    write_seed_file(path, seed)
    public_key = RootKey(seed).public_key
    del seed
    fd = os.open(os.path.dirname(os.path.abspath(path)), os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return public_key


def _int(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _bundle_shape(bundle: object) -> None:
    def bad(why: str):
        raise AuthorityRefused("bad_bundle", why)

    if not isinstance(bundle, dict) or set(bundle) != BUNDLE_FIELDS:
        bad("the bundle is an object of deployment_id, genesis_public_key, chain, authority_set, authority_set_sig, "
            "revoked and handover")
    if not isinstance(bundle["deployment_id"], str) or not HEX32.fullmatch(bundle["deployment_id"]):
        bad("deployment_id is 32 lowercase hex digits")
    if not isinstance(bundle["genesis_public_key"], str) or not HEX64.fullmatch(bundle["genesis_public_key"]):
        bad("genesis_public_key is 64 lowercase hex digits")
    if not isinstance(bundle["authority_set"], str) or not isinstance(bundle["authority_set_sig"], str):
        bad("the authority set and its signature are strings")
    revoked = bundle["revoked"]
    if not isinstance(revoked, list):
        bad("revoked is a list")
    for r in revoked:
        if not isinstance(r, dict) or set(r) != REVOKED_FIELDS or not isinstance(r["manager_id"], str) \
                or not HEX32.fullmatch(r["manager_id"]) or not isinstance(r["public_key"], str) \
                or not HEX64.fullmatch(r["public_key"]) or not _int(r["revoked_at"]) \
                or not 0 <= r["revoked_at"] <= 2 ** 63 - 1:
            bad("a revoked entry is a 32-digit manager_id, a 64-digit public_key and an integer revoked_at")
    chain = bundle["chain"]
    if not isinstance(chain, list) or not chain:
        bad("the chain is a list of at least one epoch")
    for row in chain[:MAX_CHAIN_EPOCH]:  # a longer chain is chain_full, named before the rows are read
        if not isinstance(row, dict) or set(row) != CHAIN_FIELDS or not _int(row["epoch"]) \
                or not isinstance(row["public_key_hex"], str) or not HEX64.fullmatch(row["public_key_hex"]):
            bad("a chain row is an epoch, a 64-digit public_key_hex, a rotation_text and a rotation_sig")
        for field in ("rotation_text", "rotation_sig"):
            if row[field] is not None and not isinstance(row[field], str):
                bad("a statement field is a string or null")
    h = bundle["handover"]
    if not isinstance(h, dict) or set(h) != HANDOVER_FIELDS or not all(isinstance(h[k], str) for k in h):
        bad("the handover is a rotation_text and a rotation_sig")


def bundle_sha256(data: bytes) -> str:
    """The SHA-256 of the bundle's exact bytes, 64 lowercase hex digits."""
    return hashlib.sha256(data).hexdigest()


def _check_digest(data: object, expect_sha256: object) -> None:
    """Refuse unless ``expect_sha256`` is the SHA-256 of ``data`` as read. Touches nothing else."""
    if not isinstance(data, bytes):
        raise AuthorityRefused("bad_bundle", "the bundle is bytes")
    if expect_sha256 is None:
        raise AuthorityRefused("digest_required", "the bundle's expected SHA-256 is required (--expect-sha256)")
    if not isinstance(expect_sha256, str) or not HEX64.fullmatch(expect_sha256):
        raise AuthorityRefused("bad_digest", "the expected SHA-256 is 64 lowercase hex digits")
    if not hmac.compare_digest(bundle_sha256(data).encode("ascii"), expect_sha256.encode("ascii")):
        raise AuthorityRefused("digest_mismatch", "the bundle's SHA-256 is not the expected one")


def parse_bundle(data: bytes) -> dict:
    """The bundle's JSON object from its bytes, shape-checked (``bad_bundle``)."""
    if not isinstance(data, bytes) or len(data) > MAX_BUNDLE_BYTES:
        raise AuthorityRefused("bad_bundle", f"the bundle is at most {MAX_BUNDLE_BYTES} bytes")
    try:
        bundle = json.loads(data.decode("utf-8"))
    except ValueError:
        raise AuthorityRefused("bad_bundle", "the bundle is not UTF-8 JSON") from None
    _bundle_shape(bundle)
    return bundle


def _statement(text: str, sig: str, signer_key: str, fw_id: str, from_epoch: int) -> dict:
    """The statement's fields once ``text`` (the received string, never re-serialised) verifies under ``signer_key``
    and names the bundle's Deployment and the step from ``from_epoch``. The caller checks ``new_public_key``."""
    if len(text.encode("utf-8", "replace")) > MAX_STATEMENT_BYTES:
        raise AuthorityRefused("bad_statement", "a statement is at most 1,024 bytes")
    if not verify_rotation(signer_key, text, sig):
        raise AuthorityRefused("bad_statement", "a statement does not verify under the previous root")
    try:
        doc = json.loads(text)
    except ValueError:
        raise AuthorityRefused("bad_statement", "a statement is not JSON") from None
    if not isinstance(doc, dict) or set(doc) != STATEMENT_FIELDS or doc["v"] != 1 or not _int(doc["v"]) \
            or not _int(doc["issued_at"]) or not 0 <= doc["issued_at"] <= 2 ** 63 - 1 \
            or not isinstance(doc["new_public_key"], str):
        raise AuthorityRefused("bad_statement", "a statement is the six fields of AUTHORITY.md section 3.2, v 1")
    if doc["deployment_id"] != fw_id:
        raise AuthorityRefused("foreign_deployment", "a statement names another Deployment")
    if not _int(doc["from_epoch"]) or not _int(doc["to_epoch"]) or doc["from_epoch"] != from_epoch \
            or doc["to_epoch"] != from_epoch + 1:
        raise AuthorityRefused("broken_chain", "a statement does not step from the previous epoch to the next")
    return doc


def _verify_chain(bundle: dict, new_root: RootKey) -> list[dict]:
    """The chain rows as ``{epoch, key, text, sig}``, or the named refusal."""
    fw_id, chain = bundle["deployment_id"], bundle["chain"]
    if len(chain) + 1 > MAX_CHAIN_EPOCH:
        raise AuthorityRefused("chain_full", "a chain holds 16 links, the handover's included")
    if bundle["genesis_public_key"] != chain[0]["public_key_hex"]:
        raise AuthorityRefused("broken_chain", "the genesis key is the epoch 1 root key")
    rows: list[dict] = []
    for index, row in enumerate(chain):
        epoch, key, text, sig = row["epoch"], row["public_key_hex"], row["rotation_text"], row["rotation_sig"]
        if epoch != index + 1:
            raise AuthorityRefused("broken_chain", "the epochs are 1, 2, 3 and so on with no gap")
        if key in {r["key"] for r in rows}:
            raise AuthorityRefused("broken_chain", "a root key appears twice in the chain")
        if epoch == 1:
            if text is not None or sig is not None:
                raise AuthorityRefused("broken_chain", "epoch 1 has no statement")
            rows.append({"epoch": 1, "key": key, "text": None, "sig": None})
            continue
        if text is None or sig is None:
            raise AuthorityRefused("broken_chain", "every epoch after the first has its statement")
        doc = _statement(text, sig, rows[-1]["key"], fw_id, epoch - 1)
        if doc["new_public_key"] != key:
            raise AuthorityRefused("broken_chain", "a statement rotates to another key than its row's")
        rows.append({"epoch": epoch, "key": key, "text": text, "sig": sig})
    newest = rows[-1]
    h = bundle["handover"]
    # The statements' issued_at is checked only as an integer and is never compared with a clock or a window: devices
    # order authority sets by revision only, never by time, so the time of a statement decides nothing. (The firmware
    # contract that says so is not in this repository; no citation here.)
    doc = _statement(h["rotation_text"], h["rotation_sig"], newest["key"], fw_id, newest["epoch"])
    if doc["new_public_key"] != new_root.public_key:
        raise AuthorityRefused("not_our_root", "the handover rotates to a key this core's root key file does not hold")
    if new_root.public_key in {r["key"] for r in rows}:
        raise AuthorityRefused("broken_chain", "the new root was already a root of the chain")
    return rows


def _verify_set(bundle: dict, newest_epoch: int, newest_key: str) -> tuple[dict, list[Member]]:
    """The old peer's set, verified under the newest chain key and checked against the firmware's limits."""
    text, sig = bundle["authority_set"], bundle["authority_set_sig"]
    if not verify_set(newest_key, text, sig):
        raise AuthorityRefused("bad_authority_set", "the authority set does not verify under the newest chain key")
    try:
        doc = json.loads(text)
        members = [Member(m["instance_id"], m["public_key"], m["admitted_revision"]) for m in doc["members"]]
        if doc["deployment_id"] != bundle["deployment_id"] or doc["authority_epoch"] != newest_epoch:
            raise AuthorityRefused("bad_authority_set", "the set is of another Deployment or another epoch")
        register = bundle["revoked"]
        if doc["revoked"] != [r["manager_id"] for r in register]:
            raise AuthorityRefused("bad_authority_set", "the revoked register is not the set's revoked ids, in order")
        if len({r["public_key"] for r in register}) != len(register):  # the set text itself lists an id once
            raise AuthorityRefused("bad_authority_set", "a revoked key is listed twice")
        if {r["public_key"] for r in register} & {m.public_key for m in members}:
            raise AuthorityRefused("bad_authority_set", "a revoked key is also a member")
        set_text(doc["deployment_id"], doc["authority_epoch"], doc["authority_revision"], doc["issued_at"], members,
                 doc["revoked"])
    except (KeyError, TypeError, ValueError, AttributeError):
        raise AuthorityRefused("bad_authority_set", "the authority set is not the firmware's set text") from None
    return doc, members


def import_handover(c: sqlite3.Connection, data: bytes, new_root: RootKey, now: int, *,
                    expect_sha256: str | None = None, members: list[str] | None = None,
                    expected_deployment_id: str | None = None) -> HeldSet:
    """Take over the Deployment of the bundle ``data`` (its exact bytes; see the module docstring). ``expect_sha256``
    is the operator's digest of those bytes and is compared first, before ``data`` is parsed. Everything is verified, then stored in one
    write transaction, and the next set is signed by ``new_root`` (the key of this core's root key file) at the new
    epoch, with ``members`` (manager public keys) or else the old set's. ``expected_deployment_id`` (``dep_`` form) is
    the configured one, when there is one. Returns the new held set. ``AuthorityRefused``: ``digest_required``, ``bad_digest``, ``digest_mismatch``, ``bad_bundle``,
    ``deployment_mismatch``, ``foreign_deployment``, ``chain_full``, ``broken_chain``, ``bad_statement``,
    ``not_our_root``, ``bad_authority_set``, ``already_imported``, and the refusals of ``next_set`` for ``members``.
    Nothing is stored when any is raised."""
    _check_digest(data, expect_sha256)
    bundle = parse_bundle(data)
    dep_id = "dep_" + bundle["deployment_id"]
    if expected_deployment_id is not None and expected_deployment_id != dep_id:
        raise AuthorityRefused("deployment_mismatch", "the bundle's Deployment is not the configured one")
    rows = _verify_chain(bundle, new_root)
    newest = rows[-1]
    old_doc, old_members = _verify_set(bundle, newest["epoch"], newest["key"])
    new_epoch = newest["epoch"] + 1
    with transaction(c):
        held = deployment_row(c)
        if held is not None:
            if held["deployment_id"] == dep_id:
                raise AuthorityRefused("already_imported", "this data directory already holds that Deployment")
            raise AuthorityRefused("deployment_mismatch", "this data directory already has another Deployment")
        c.execute("INSERT INTO federation_deployment (singleton, deployment_id, genesis_public_key, created_at) "
                  "VALUES (1, ?, ?, ?)", (dep_id, bundle["genesis_public_key"], now))
        c.execute("INSERT INTO federation_deployment_given (singleton, imported_at) VALUES (1, ?)", (now,))
        previous = None
        for row in rows + [{"epoch": new_epoch, "key": new_root.public_key,
                            "text": bundle["handover"]["rotation_text"], "sig": bundle["handover"]["rotation_sig"]}]:
            c.execute("INSERT INTO federation_roots (epoch, public_key, created_at) VALUES (?, ?, ?)",
                      (row["epoch"], row["key"], now))
            if row["text"] is not None:
                c.execute("INSERT INTO federation_root_chain (epoch, old_public_key, new_public_key, statement, "
                          "signature, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                          (row["epoch"], previous, row["key"], row["text"].encode("utf-8"), row["sig"], now))
            previous = row["key"]
        c.execute("INSERT INTO federation_authority_sets (epoch, revision, set_text, set_sig, signed_at) "
                  "VALUES (?, ?, ?, ?, ?)", (newest["epoch"], old_doc["authority_revision"],
                                             bundle["authority_set"].encode("utf-8"), bundle["authority_set_sig"],
                                             old_doc["issued_at"]))
        for r in bundle["revoked"]:
            c.execute("INSERT INTO federation_revoked (manager_id, public_key, revoked_at, revoked_revision) "
                      "VALUES (?, ?, ?, ?)", (r["manager_id"], r["public_key"], r["revoked_at"],
                                              old_doc["authority_revision"]))
        keys = [m.public_key for m in old_members] if members is None else list(members)
        return _issue(c, new_root, new_epoch, keys, now)
