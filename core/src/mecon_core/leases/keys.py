"""The lease signing key: its file (``[leases] signing_key_file``, in the key-file format of ``keyfile``) and the
record of its public half. Internal to the module; the key is in no log line, exception or row."""
from __future__ import annotations

import hashlib
import logging
import os
import sqlite3

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from ..config import ConfigError
from ..keyfile import read_seed_file, write_seed_file
from .issue import Leases, SigningKey, b64
from .store import activate

LOG = logging.getLogger("mecon_core.leases")


def signing_key(seed: bytes) -> SigningKey:
    private = Ed25519PrivateKey.from_private_bytes(seed)
    public = private.public_key().public_bytes_raw()
    return SigningKey(f"lsk_{hashlib.sha256(public).hexdigest()[:32]}", b64(public), private)


def load(conn: sqlite3.Connection, key_file: str, now: int) -> Leases:
    """The leases of ``[leases]``, in the caller's write transaction: the key in ``key_file`` becomes the one that
    signs. A file that cannot be used, or a revoked key, does not stop the core: no lease is issued until the file is
    replaced and the core restarted, and the keys on record are still served."""
    try:
        key = signing_key(read_seed_file(key_file, what="leases.signing_key_file"))
    except ConfigError as e:
        LOG.error("offline leases cannot be signed: %s", e)
        return Leases(None)
    if not activate(conn, key.key_id, key.public_key, now):
        LOG.error("offline leases cannot be signed: leases.signing_key_file holds the revoked key %s", key.key_id)
    return Leases(key)


def generate_key_file(path: str) -> SigningKey:
    """A new key file (mode 0600; ``FileExistsError`` when anything is there) and its key."""
    seed = os.urandom(32)
    write_seed_file(path, seed)
    return signing_key(seed)
