"""What a lease says and how it is signed (reader-core ``LeasePayload``, ``LeaseToken``). Internal to the module.

The core decides every field from its own records in one read: the devices are the caller's live assignments, and an
identity is named only when one of those devices carries it. ``send.direct`` and ``send.channel`` are granted only
while the directory says that sending is on and that the identity may send.
"""
from __future__ import annotations

import base64
import json
import secrets
import sqlite3
import time
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Protocol

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from ..devices import api as devices_api
from .store import LIFETIME_S, signs

CONTRACT_VERSION = "1.0"
SIGN_PREFIX = b"MECON-LEASE-1\x00"  # keeps a lease signature from being valid for anything else
TOKEN_MAX = 16384


class CannotSign(Exception):
    """This core offers leases but cannot sign one now: the key is missing, unusable or revoked."""


@dataclass(frozen=True)
class LeaseIdentity:
    """An identity the caller may use, the device that carries it and whether it may send."""
    identity_id: str
    device_id: str
    can_send: bool


class Directory(Protocol):
    """The port to identities, channels and the send switch, which this core does not hold yet (Issue #541). Each
    method runs in the read that builds the lease, on its connection."""

    def sending_enabled(self, conn: sqlite3.Connection) -> bool:
        """The operator's Reader sending switch."""
        ...

    def identities(self, conn: sqlite3.Connection, account_id: str) -> Iterable[LeaseIdentity]:
        ...

    def channels(self, conn: sqlite3.Connection, account_id: str) -> Iterable[str]:
        """The ids of the channels the account may use, as ``listChannels`` gives them."""
        ...


class NoDirectory:
    """No directory: a lease then names the caller's devices and permits nothing on them."""

    def sending_enabled(self, conn: sqlite3.Connection) -> bool:
        return False

    def identities(self, conn: sqlite3.Connection, account_id: str) -> Iterable[LeaseIdentity]:
        return ()

    def channels(self, conn: sqlite3.Connection, account_id: str) -> Iterable[str]:
        return ()


@dataclass(frozen=True)
class SigningKey:
    key_id: str
    public_key: str
    private: Ed25519PrivateKey = field(repr=False)


@dataclass
class Leases:
    """The leases this core issues. ``key`` is None while the signing key file is missing or unusable."""
    key: SigningKey | None
    directory: Directory = field(default_factory=NoDirectory)

    def issue(self, conn: sqlite3.Connection, account_id: str, now: int) -> dict:
        """A new ``LeaseIssued`` for the account, or ``CannotSign``. The key's state is read here, so a revocation
        stops the running core at once."""
        key = self.key
        if key is None or not signs(conn, key.key_id):
            raise CannotSign()
        devices = devices_api.usable_devices(conn, account_id)
        sending = self.directory.sending_enabled(conn)
        granted = {i.identity_id: ["receive", "send.direct", "send.channel"] if sending and i.can_send
                   else ["receive"]
                   for i in self.directory.identities(conn, account_id) if i.device_id in devices}
        expires_at = iso(now + LIFETIME_S)
        token = sign(key, {
            "lease_id": f"lse_{secrets.token_hex(16)}", "user_id": account_id, "issued_at": iso(now),
            "expires_at": expires_at, "key_id": key.key_id, "contract_version": CONTRACT_VERSION,
            "identities": [{"identity_id": i, "operations": ops} for i, ops in sorted(granted.items())],
            "devices": devices, "channels": sorted(set(self.directory.channels(conn, account_id)))})
        if len(token) > TOKEN_MAX:
            raise CannotSign()  # the contract's bound; a lease that silently left something out would mislead
        return {"lease": token, "expires_at": expires_at}


def iso(ts: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


def b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


def sign(key: SigningKey, payload: dict) -> str:
    """``payload.signature``: the canonical JSON (keys sorted by code point, no whitespace, UTF-8) and its signature."""
    body = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return f"{b64(body)}.{b64(key.private.sign(SIGN_PREFIX + body))}"
