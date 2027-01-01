"""Test helpers for the use of a custody copy and its end (Issue #135): the other side of a MeshCore exchange, written
out here and not taken from the core, and the ends of an assignment as the core makes them: the operator's ``unassign``,
a Fleet Owner's preview and apply of a removal, a revocation or a report of loss, and an account's disable."""
from __future__ import annotations

import hashlib
import hmac
import os
import secrets

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from custody_helpers import T0, session_for
from devices_helpers import tx
from mecon_core import access
from mecon_core.devices import api as devices_api
from mecon_core.devices import commands as device_commands
from mecon_core.identity import commands as identity_commands
from mecon_core.jobs import dm

OPERATIONS = {"remove": "device.remove", "revoke": "device.revoke", "report_lost": "device.report_lost"}
HOWS = ("unassign", "remove", "revoke", "report_lost", "system_unassign")


def scalar_of(seed: bytes) -> bytes:
    """The clamped scalar Ed25519 derives from a seed."""
    h = bytearray(hashlib.sha512(seed).digest()[:32])
    h[0] &= 248
    h[31] &= 127
    h[31] |= 64
    return bytes(h)


class Peer:
    """Someone on the mesh the identity exchanges packets with."""

    def __init__(self) -> None:
        seed = os.urandom(32)
        self.public = Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw()
        self._x = X25519PrivateKey.from_private_bytes(scalar_of(seed))

    def secret(self, identity_public: bytes) -> bytes:
        p = 2 ** 255 - 19
        y = int.from_bytes(identity_public, "little") & ((1 << 255) - 1)
        u = (1 + y) * pow(1 - y, -1, p) % p
        return self._x.exchange(X25519PublicKey.from_public_bytes(u.to_bytes(32, "little")))

    def seal(self, identity_public: bytes, data: bytes) -> bytes:
        secret = self.secret(identity_public)
        enc = Cipher(algorithms.AES(secret[:16]), modes.ECB()).encryptor()
        ct = enc.update(data + bytes(-len(data) % 16)) + enc.finalize()
        return hmac.new(secret, ct, hashlib.sha256).digest()[:2] + ct

    def open(self, identity_public: bytes, sealed: bytes) -> bytes:
        secret = self.secret(identity_public)
        mac, ct = sealed[:2], sealed[2:]
        assert hmac.new(secret, ct, hashlib.sha256).digest()[:2] == mac
        dec = Cipher(algorithms.AES(secret[:16]), modes.ECB()).decryptor()
        return dec.update(ct) + dec.finalize()


def address_of(conn, account_id: str) -> str:
    return conn.execute("SELECT address FROM identity_accounts WHERE account_id = ?", (account_id,)).fetchone()[0]


def lifecycle(conn, how: str, device_id: str, actor: str, now: int = T0) -> None:
    """A Fleet Owner's preview and apply of the removal, revocation or report of loss, as ``jobs.dm`` serves it."""
    jobs = dm.DeviceJobs("peer-a", clock=lambda: now)
    s = session_for(conn, actor)
    ref = access.CallerRef(s["user_id"], s["session_ref"])
    _, preview = tx(conn, lambda c: jobs.preview(c, ref, actor, device_id, {"operation": OPERATIONS[how]}))
    status, _ = tx(conn, lambda c: jobs.apply(c, ref, actor, preview["preview_id"], secrets.token_hex(8),
                                              preview["confirm_token"]))
    assert status == 202


def end(conn, how: str, device_id: str, owner: str, now: int = T0) -> None:
    """The assignment of ``device_id`` ends by ``how``, through the code that ends it."""
    if how == "unassign":
        device_commands.unassign(conn, device_id, now)
    elif how == "system_unassign":
        holder = devices_api.live_assignment(conn, device_id)["account_id"]
        identity_commands.disable(conn, address_of(conn, holder), now)
    else:
        lifecycle(conn, how, device_id, owner, now)
