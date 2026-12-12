"""The recovery file: the Deployment's genesis seed (its recovery key, ``jr-recovery-key``) wrapped by the operator's
passphrase. Internal to the federation module.

The file is one JSON object, every value public but the ciphertext, which only the passphrase opens:

    {"scheme":"mecon-jr-recovery-v1","deployment_id":"dep_<32 hex>","genesis_public_key":"<64 hex>",
     "kdf":{"name":"argon2id","memory_cost_kib":65536,"iterations":3,"lanes":4,"salt":"<base64url>"},
     "aead":"chacha20-poly1305","nonce":"<base64url, 12 bytes>","ciphertext":"<base64url, 32 + 16 bytes>"}

The key is Argon2id (RFC 9106) of the passphrase with the file's own random 16-byte salt and parameters, 32 bytes. The
seed is sealed with ChaCha20-Poly1305 under a random nonce, with ``MECON-JR-RECOVERY-v1``, 0x00, the 16-byte Deployment
id and the 32-byte genesis public key as associated data, so a file's header cannot be moved onto another's
ciphertext. Nothing stores the passphrase or a check value derived from it: a wrong passphrase is found only by the
seal not opening. ``write_recovery_file`` creates the file mode 0600 and never replaces anything at its path.

``open_recovery_file`` gives back the genesis seed only when the seal opens and the seed's public key is the file's
genesis key and hashes to its Deployment id; every other outcome is ``RecoveryRefused`` with a code only
(``recovery_file_invalid``, ``recovery_passphrase_wrong``, ``recovery_key_wrong``), never a value.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id

SCHEME = "mecon-jr-recovery-v1"
DOMAIN = b"MECON-JR-RECOVERY-v1"
# RFC 9106, section 4, the second recommended option (64 MiB, 3 passes, 4 lanes)
KDF_DEFAULTS = {"memory_cost_kib": 65536, "iterations": 3, "lanes": 4}
# what a file read may ask for: enough for any sane choice, not enough to exhaust the host
KDF_BOUNDS = {"memory_cost_kib": (8, 1 << 20), "iterations": (1, 16), "lanes": (1, 16)}
PASSPHRASE_MIN = 12
MAX_FILE = 4096
DEP_ID = re.compile(r"dep_[0-9a-f]{32}")
HEX64 = re.compile(r"[0-9a-f]{64}")


class RecoveryRefused(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


def unb64u(s: object) -> bytes:
    if not isinstance(s, str) or not re.fullmatch(r"[A-Za-z0-9_-]*", s):
        raise ValueError("not base64url")
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def deployment_id_of(genesis_public: bytes) -> str:
    """``jr-dak-mapping``: ``dep_`` and the first 16 bytes of the SHA-256 of the genesis public key's 32 raw bytes."""
    return "dep_" + hashlib.sha256(genesis_public).digest()[:16].hex()


def _aad(deployment_id: str, genesis_public: bytes) -> bytes:
    return DOMAIN + b"\x00" + bytes.fromhex(deployment_id[4:]) + genesis_public


def _key(passphrase: str, salt: bytes, p: dict) -> bytes:
    return Argon2id(salt=salt, length=32, iterations=p["iterations"], lanes=p["lanes"],
                    memory_cost=p["memory_cost_kib"]).derive(passphrase.encode("utf-8"))


def check_passphrase(passphrase: object) -> None:
    if not isinstance(passphrase, str) or len(passphrase) < PASSPHRASE_MIN:
        raise RecoveryRefused("recovery_passphrase_too_short")


def wrap(genesis_seed: bytes, passphrase: str, *, kdf: dict | None = None) -> bytes:
    """The recovery file's bytes for ``genesis_seed`` under ``passphrase``."""
    check_passphrase(passphrase)
    p = dict(KDF_DEFAULTS if kdf is None else kdf)
    public = Ed25519PrivateKey.from_private_bytes(genesis_seed).public_key().public_bytes_raw()
    dep = deployment_id_of(public)
    salt, nonce = os.urandom(16), os.urandom(12)
    ct = ChaCha20Poly1305(_key(passphrase, salt, p)).encrypt(nonce, genesis_seed, _aad(dep, public))
    doc = {"scheme": SCHEME, "deployment_id": dep, "genesis_public_key": public.hex(),
           "kdf": {"name": "argon2id", **{k: p[k] for k in KDF_DEFAULTS}, "salt": b64u(salt)},
           "aead": "chacha20-poly1305", "nonce": b64u(nonce), "ciphertext": b64u(ct)}
    return (json.dumps(doc, separators=(",", ":")) + "\n").encode("ascii")


def write_recovery_file(path: str, data: bytes) -> None:
    """A new file at ``path`` (mode 0600, synced); ``FileExistsError`` when anything is there already."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0), 0o600)
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)


def read_header(data: bytes) -> dict:
    """The file's public fields, checked; ``RecoveryRefused('recovery_file_invalid')`` for anything else."""
    try:
        doc = json.loads(data)
        kdf = doc["kdf"]
        ok = (isinstance(doc, dict) and doc.get("scheme") == SCHEME and doc.get("aead") == "chacha20-poly1305"
              and isinstance(doc.get("deployment_id"), str) and DEP_ID.fullmatch(doc["deployment_id"])
              and isinstance(doc.get("genesis_public_key"), str) and HEX64.fullmatch(doc["genesis_public_key"])
              and isinstance(kdf, dict) and kdf.get("name") == "argon2id"
              and all(isinstance(kdf.get(k), int) and not isinstance(kdf.get(k), bool)
                      and lo <= kdf[k] <= hi for k, (lo, hi) in KDF_BOUNDS.items())
              and len(unb64u(kdf.get("salt"))) >= 16 and len(unb64u(doc.get("nonce"))) == 12
              and len(unb64u(doc.get("ciphertext"))) == 48)
    except (ValueError, KeyError, TypeError):
        ok = False
    if not ok:
        raise RecoveryRefused("recovery_file_invalid")
    return doc


def open_recovery(data: bytes, passphrase: str) -> bytes:
    """The genesis seed a recovery file holds, or ``RecoveryRefused``."""
    if len(data) > MAX_FILE:
        raise RecoveryRefused("recovery_file_invalid")
    doc = read_header(data)
    public = bytes.fromhex(doc["genesis_public_key"])
    if deployment_id_of(public) != doc["deployment_id"]:
        raise RecoveryRefused("recovery_key_wrong")
    kdf = doc["kdf"]
    try:
        key = _key(passphrase, unb64u(kdf["salt"]), kdf)
        seed = ChaCha20Poly1305(key).decrypt(unb64u(doc["nonce"]), unb64u(doc["ciphertext"]),
                                            _aad(doc["deployment_id"], public))
    except InvalidTag:
        raise RecoveryRefused("recovery_passphrase_wrong") from None
    if Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw() != public:
        raise RecoveryRefused("recovery_key_wrong")
    return seed


def open_recovery_file(path: str, passphrase: str) -> bytes:
    try:
        with open(path, "rb") as f:
            data = f.read(MAX_FILE + 1)
    except OSError:
        raise RecoveryRefused("recovery_file_invalid") from None
    return open_recovery(data, passphrase)
