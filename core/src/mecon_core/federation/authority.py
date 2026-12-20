"""This peer as its Deployment's authority (Issue #520): the root key, the device authority set it signs, and what is
delivered to devices. Internal to the federation module; ``api`` exposes it. The contracts are the join-recovery
contract, draft.2 (``jr-dak-is-root``, ``jr-dak-mapping``, ``jr-dak-domains``, ``jr-authset-sign``,
``jr-device-provision``, ``jr-device-update``), and the firmware's management authority contract
(``docs/contract/AUTHORITY.md`` in hoejriis/mecon-firmware, sections 2, 3.1, 5 and 6).

**The root key** is the Deployment authority key (DAK) the devices hold. ``RootKey`` keeps the Ed25519 private key
inside the object: no accessor, no ``repr`` of it, no pickling, and it signs nothing but an authority set (over
``MECON-AUTHSET-v1``, 0x00 and the set text), a rotation statement (``MECON-DAKROT-v1``) and a seal of itself for a backup (``rootseal``). Its file has the
custody checks of the manager key (``keyfile``), named ``deployment.root_key_file``.

**The authority set** is the firmware's set text, compact JSON in the field order of AUTHORITY.md section 3.1:
``v``, ``deployment_id`` (the firmware form: 32 hex digits, the Deployment id without ``dep_``), ``authority_epoch``,
``authority_revision``, ``issued_at``, ``members`` (each ``instance_id``, ``public_key``, ``admitted_revision``) and
``revoked``. Limits: 8 members with distinct ids, id prefixes (6 bytes) and keys; 16 revoked ids, none a member; an
epoch of 1 to 2^31; ``admitted_revision`` never above the set's revision; at most 2,048 bytes of text. The signature
is standard base64 (88 characters). The firmware's public vectors ``authority_set_rev1`` and ``authority_set_rev2``
are reproduced byte for byte (``tests/test_federation_authority.py``).

**Held, not rebuilt.** A signed set is stored once (``federation_authority_sets``) and every later read gives the
same bytes: the firmware refuses a different text at a revision it holds (section 5, ``bad_authority_set``). The first
set is signed at the first start with ``[deployment]``: epoch 1, revision 1, this peer's manager (``[signer]``) its
only member, admitted at 1. A start whose held set does not list this manager at the revision ``[signer]`` signs
under is refused: changing the members is a new revision, which comes with the multi-peer work (Issue #23).
"""
from __future__ import annotations

import base64
import hashlib
import json
import re
import sqlite3
from dataclasses import dataclass

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from ..keyfile import read_seed_file
from . import rootseal

AUTHSET_DOMAIN = b"MECON-AUTHSET-v1"
DAKROT_DOMAIN = b"MECON-DAKROT-v1"
MAX_STATEMENTS = 8  # a device applies at most 8 rotation statements in one delivery (jr-dak-window)
MAX_MEMBERS, MAX_REVOKED, MAX_SET_BYTES = 8, 16, 2048
EPOCH_MAX = 2 ** 31
REVISION_MAX = 4294967295
FIRST_EPOCH = 1
FIRST_REVISION = 1
HEX32 = re.compile(r"[0-9a-f]{32}")
HEX64 = re.compile(r"[0-9a-f]{64}")
DEP_ID = re.compile(r"dep_[0-9a-f]{32}")
UPDATE_OP = "deployment.authority_update"
BROKER_REQUEST_BOUND = 1551  # bytes of one request over a broker (the firmware's docs/MQTT.md)


class AuthorityRefused(Exception):
    """An authority step refused: ``code`` names it; the text never carries a key."""

    def __init__(self, code: str, detail: str = "") -> None:
        self.code = code
        super().__init__(code + (f": {detail}" if detail else ""))


def firmware_id(deployment_id: str) -> str:
    """``jr-dak-mapping``: the firmware's ``deployment_id`` is the Deployment id's 32 hex digits without ``dep_``."""
    if not isinstance(deployment_id, str) or not DEP_ID.fullmatch(deployment_id):
        raise ValueError("a Deployment id is dep_ and 32 lowercase hex digits")
    return deployment_id[4:]


def instance_id_of(public_key_hex: str) -> str:
    """``jr-dak-mapping``: the first 16 bytes of the SHA-256 of the instance key's 32 raw bytes, as 32 hex digits."""
    return hashlib.sha256(bytes.fromhex(public_key_hex)).digest()[:16].hex()


def authset_message(text: str) -> bytes:
    """The bytes the root signs for an authority set: the domain, 0x00, then the set text (no suffix)."""
    return AUTHSET_DOMAIN + b"\x00" + text.encode("utf-8")


def rotation_message(text: str) -> bytes:
    """The bytes the old root signs for a rotation statement: the domain, 0x00, then the statement text (no suffix)."""
    return DAKROT_DOMAIN + b"\x00" + text.encode("utf-8")


class RootKey:
    """The Deployment's root key (its DAK). The private half never leaves the object: no accessor, no ``repr``, no
    pickling; it signs an authority set and seals itself for a backup, and nothing else."""

    __slots__ = ("_key", "public_key")

    def __init__(self, seed: bytes) -> None:
        if not isinstance(seed, bytes) or len(seed) != 32:
            raise ValueError("an Ed25519 seed is 32 bytes")
        self._key = Ed25519PrivateKey.from_private_bytes(seed)
        self.public_key = self._key.public_key().public_bytes_raw().hex()

    def sign_set(self, text: str) -> str:
        """The set's signature, standard base64 with padding (88 characters)."""
        return base64.b64encode(self._key.sign(authset_message(text))).decode("ascii")

    def sign_rotation(self, text: str) -> str:
        """The signature of a rotation statement (``MECON-DAKROT-v1``, 0x00 and the text), standard base64. Only the
        root being replaced signs one (``jr-dak-rotate``)."""
        return base64.b64encode(self._key.sign(rotation_message(text))).decode("ascii")

    def sign_catalogue(self, message: bytes) -> bytes:
        """The raw signature over a signed document of ``contracts/endpoint-discovery/v1``: its RFC 8785 text, which is a
        JSON object (the contract fixes no domain prefix). Anything that does not start with ``{`` is refused, so this
        cannot sign an authority set (which has its domain) or a seal."""
        if not isinstance(message, bytes) or not message.startswith(b"{"):
            raise ValueError("only the canonical text of a JSON object is signed here")
        return self._key.sign(message)

    def seal(self, genesis_public_key: bytes, deployment_id: str, epoch: int) -> dict:
        """This root sealed to the recovery key (``rootseal.seal``, ``jr-backup-root-seal``)."""
        return rootseal.seal(self._key.private_bytes_raw(), genesis_public_key, deployment_id, epoch)

    def __repr__(self) -> str:
        return f"RootKey(public_key={self.public_key})"

    __str__ = __repr__

    def __reduce__(self):
        raise TypeError("a root key is not copied or pickled")


def load_root_key(path: str, *, what: str = "deployment.root_key_file", uid: int | None = None) -> RootKey:
    """The root key from its file, with the manager key's custody checks (``keyfile.read_seed_file``)."""
    return RootKey(read_seed_file(path, what=what, uid=uid))


# ---- the set text ------------------------------------------------------------------------------------------------------

@dataclass(frozen=True)
class Member:
    instance_id: str
    public_key: str
    admitted_revision: int


def _int_in(v: object, lo: int, hi: int) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and lo <= v <= hi


def set_text(fw_deployment_id: str, epoch: int, revision: int, issued_at: int, members: list[Member],
             revoked: list[str] = ()) -> str:
    """The firmware's authority set text, checked against its limits (section 3.1); ``AuthorityRefused`` with
    ``bad_authority_set`` when it would be one the firmware refuses."""
    def bad(why: str):
        raise AuthorityRefused("bad_authority_set", why)

    if not isinstance(fw_deployment_id, str) or not HEX32.fullmatch(fw_deployment_id):
        bad("the deployment id is 32 lowercase hex digits")
    if not _int_in(epoch, 1, EPOCH_MAX):
        bad("the epoch is 1 to 2^31")
    if not _int_in(revision, 1, REVISION_MAX):
        bad("the revision is 1 to 4294967295")
    if not _int_in(issued_at, 0, 2 ** 63 - 1):
        bad("issued_at is a time in seconds")
    if not 1 <= len(members) <= MAX_MEMBERS or len(revoked) > MAX_REVOKED:
        bad(f"1 to {MAX_MEMBERS} members and at most {MAX_REVOKED} revoked ids")
    for m in members:
        if not HEX32.fullmatch(m.instance_id) or not HEX64.fullmatch(m.public_key) \
                or not _int_in(m.admitted_revision, 1, revision):
            bad("a member is an instance id, a public key and an admitted revision not above the set's")
    if len({m.instance_id for m in members}) != len(members) \
            or len({m.instance_id[:12] for m in members}) != len(members) \
            or len({m.public_key for m in members}) != len(members):
        bad("two members share an instance id, its first 6 bytes or a public key")
    if any(not isinstance(r, str) or not HEX32.fullmatch(r) for r in revoked) or len(set(revoked)) != len(revoked) \
            or set(revoked) & {m.instance_id for m in members}:
        bad("a revoked id is 32 hex digits, listed once, and not a member")
    text = json.dumps({"v": 1, "deployment_id": fw_deployment_id, "authority_epoch": epoch,
                       "authority_revision": revision, "issued_at": issued_at,
                       "members": [{"instance_id": m.instance_id, "public_key": m.public_key,
                                    "admitted_revision": m.admitted_revision} for m in members],
                       "revoked": list(revoked)}, separators=(",", ":"), ensure_ascii=False)
    if len(text.encode("utf-8")) > MAX_SET_BYTES:
        bad(f"the set text is over {MAX_SET_BYTES} bytes")
    return text


def verify_rotation(old_dak_hex: str, text: str, sig: str) -> bool:
    try:
        raw = base64.b64decode(sig, validate=True)
        Ed25519PublicKey.from_public_bytes(bytes.fromhex(old_dak_hex)).verify(raw, rotation_message(text))
        return True
    except Exception:  # noqa: BLE001 - any malformed input is simply not a valid signature
        return False


def verify_set(dak_hex: str, text: str, sig: str) -> bool:
    try:
        raw = base64.b64decode(sig, validate=True)
        Ed25519PublicKey.from_public_bytes(bytes.fromhex(dak_hex)).verify(raw, authset_message(text))
        return True
    except Exception:  # noqa: BLE001 - any malformed input is simply not a valid signature
        return False


# ---- what the peer holds -------------------------------------------------------------------------------------------------

@dataclass(frozen=True)
class HeldSet:
    """The Deployment's current authority as this peer holds it, all public: what a provisioning and an update carry."""
    deployment_id: str          # dep_ and 32 hex digits
    genesis_public_key: str     # 64 hex
    dak: str                    # the root public key of the set's epoch, 64 hex
    authority_epoch: int
    authority_revision: int
    authority_set: str          # the exact text the root signed
    authority_set_sig: str      # base64, 88 characters

    @property
    def firmware_deployment_id(self) -> str:
        return firmware_id(self.deployment_id)


def deployment_row(c: sqlite3.Connection) -> dict | None:
    """The Deployment record, or None. ``id_given`` is True for a Deployment taken over from another peer (Issue #17):
    its id was given, not derived from the genesis key, which is its epoch 1 root."""
    r = c.execute("SELECT deployment_id, genesis_public_key, created_at, "
                  "EXISTS (SELECT 1 FROM federation_deployment_given) FROM federation_deployment").fetchone()
    return None if r is None else {"deployment_id": r[0], "genesis_public_key": r[1], "created_at": r[2],
                                   "id_given": bool(r[3])}


def current_root(c: sqlite3.Connection) -> tuple[int, str] | None:
    r = c.execute("SELECT epoch, public_key FROM federation_roots ORDER BY epoch DESC LIMIT 1").fetchone()
    return None if r is None else (r[0], r[1])


def record_deployment(c: sqlite3.Connection, deployment_id: str, genesis_public_key: str, root_public_key: str,
                      now: int) -> None:
    """In the caller's transaction: the new Deployment and its first root. ``deployment_exists`` when this data
    directory already has one."""
    if deployment_row(c) is not None:
        raise AuthorityRefused("deployment_exists")
    c.execute("INSERT INTO federation_deployment (singleton, deployment_id, genesis_public_key, created_at) "
              "VALUES (1, ?, ?, ?)", (deployment_id, genesis_public_key, now))
    c.execute("INSERT INTO federation_roots (epoch, public_key, created_at) VALUES (?, ?, ?)",
              (FIRST_EPOCH, root_public_key, now))


def held_set(c: sqlite3.Connection) -> HeldSet | None:
    """The newest set this peer holds, read back exactly as stored, or None before the first."""
    dep = deployment_row(c)
    r = c.execute("SELECT s.epoch, s.revision, s.set_text, s.set_sig, r.public_key FROM federation_authority_sets s "
                  "JOIN federation_roots r ON r.epoch = s.epoch ORDER BY s.revision DESC LIMIT 1").fetchone()
    if dep is None or r is None:
        return None
    return HeldSet(deployment_id=dep["deployment_id"], genesis_public_key=dep["genesis_public_key"], dak=r[4],
                   authority_epoch=r[0], authority_revision=r[1], authority_set=bytes(r[2]).decode("utf-8"),
                   authority_set_sig=r[3])


def ensure_first_set(c: sqlite3.Connection, root: RootKey, deployment_id: str, manager_public_key: str,
                     signer_revision: int, now: int) -> HeldSet:
    """Run in the caller's write transaction at start. The Deployment, its root and its held set, checked against
    this peer's ``[deployment]`` and ``[signer]``; the first set (epoch 1, revision 1, this manager admitted at 1)
    signed and stored when none is held. ``AuthorityRefused`` with a code that names what does not agree."""
    dep = deployment_row(c)
    if dep is None:
        raise AuthorityRefused("no_deployment", "this data directory has no Deployment; run mecon-core deployment "
                                                "create first")
    if dep["deployment_id"] != deployment_id:
        raise AuthorityRefused("deployment_mismatch", "deployment.deployment_id is not the Deployment of this data "
                                                      "directory")
    root_row = current_root(c)
    if root_row is None or root_row[1] != root.public_key:
        raise AuthorityRefused("root_not_held", "deployment.root_key_file is not the Deployment's current root key")
    held = held_set(c)
    manager = Member(instance_id_of(manager_public_key), manager_public_key, FIRST_REVISION)
    if held is None:
        if signer_revision != FIRST_REVISION:
            raise AuthorityRefused("revision_mismatch", "signer.authority_revision must be 1 for the first set")
        if root_row[0] != FIRST_EPOCH:
            raise AuthorityRefused("root_not_held", "the first set is signed at epoch 1")
        text = set_text(firmware_id(deployment_id), FIRST_EPOCH, FIRST_REVISION, now, [manager])
        c.execute("INSERT INTO federation_authority_sets (epoch, revision, set_text, set_sig, signed_at) "
                  "VALUES (?, ?, ?, ?, ?)", (FIRST_EPOCH, FIRST_REVISION, text.encode("utf-8"),
                                             root.sign_set(text), now))
        held = held_set(c)
        assert held is not None
    if not verify_set(held.dak, held.authority_set, held.authority_set_sig):
        raise AuthorityRefused("bad_authority_signature", "the held set does not verify against its root")
    doc = json.loads(held.authority_set)
    if held.authority_revision != signer_revision:
        raise AuthorityRefused("revision_mismatch", "signer.authority_revision is not the held set's revision")
    if not any(m["instance_id"] == manager.instance_id and m["public_key"] == manager_public_key
               for m in doc["members"]):
        raise AuthorityRefused("manager_not_member", "the held set does not list the manager key of [signer]")
    return held


# ---- what goes to a device ---------------------------------------------------------------------------------------------

def provisioning_record(held: HeldSet, *, deployment_name: str, broker: dict) -> dict:
    """``devices.api.Enrolments``' Deployment record (``jr-device-provision``), built from the held set: the firmware
    id, the name, ``dak``, ``authority_epoch``, ``authority_set`` and ``authority_set_sig`` exactly as held, and the
    broker part as given (``profile``, ``role``, ``keys`` and one of ``ca`` and ``fingerprint``)."""
    if not isinstance(deployment_name, str) or not 1 <= len(deployment_name.encode("utf-8")) <= 64:
        raise ValueError("the deployment name is 1 to 64 bytes")
    return {"deployment_id": held.firmware_deployment_id, "deployment_name": deployment_name, "dak": held.dak,
            "authority_epoch": held.authority_epoch, "authority_set": held.authority_set,
            "authority_set_sig": held.authority_set_sig, "broker": dict(broker)}


def authority_update_request(held: HeldSet, request_id: str, *, statements: list[dict] | tuple = (),
                             bound: int = BROKER_REQUEST_BOUND) -> str:
    """The plain (unsigned) device-interface request ``deployment.authority_update`` carrying the statements from the
    device's epoch (``rotation.statements_from``, oldest first) and then the held set (``jr-device-update``;
    AUTHORITY.md section 6.2; the firmware's ``rotations`` argument, each ``{"rotation": text, "sig": base64}``). It is
    DAK-signed itself, so it has no manager wrapper, no ``job_id`` and no manager signature. With no statements the
    argument is left out. ``AuthorityRefused``: ``device_needs_cable`` for more than 8 statements, and ``too_large``
    when the request is over ``bound`` bytes (the request over a broker by default); never truncated."""
    if not isinstance(request_id, str) or not request_id:
        raise ValueError("a request id is a non-empty string")
    if len(statements) > MAX_STATEMENTS:
        raise AuthorityRefused("device_needs_cable", f"{len(statements)} statements, over {MAX_STATEMENTS}")
    args: dict = {}
    if statements:
        args["rotations"] = [{"rotation": st["rotation"], "sig": st["sig"]} for st in statements]
    args.update(authority_set=held.authority_set, authority_set_sig=held.authority_set_sig)
    text = json.dumps({"v": 1, "id": request_id, "op": UPDATE_OP, "args": args},
                      separators=(",", ":"), ensure_ascii=False)
    if len(text.encode("utf-8")) > bound:
        raise AuthorityRefused("too_large", f"{len(text.encode('utf-8'))} bytes, over {bound}")
    return text
