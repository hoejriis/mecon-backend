"""The use of a custody copy (``ic-use``): the port the messaging module is given. It performs an operation with the
identity's key and answers the operation's result, never the key or anything that could stand for it.

Only the two uses of the contract: ``decrypt`` (a packet addressed to the identity) and ``send`` (building and signing a
packet of the assigned user's own send attempt: ``encrypt`` and ``sign``). A use is refused, with nothing decrypted and
nothing built, by the first of ``USE_REFUSALS`` that holds, in that order (the order of the contract's profile):

- ``identity_ended``: no such identity, custody has ended, or its assignment is no longer the device's;
- ``custody_suspended``: a restored copy its device has not confirmed;
- ``send_not_allowed``: a send for an identity whose record does not say ``may_send`` (``ic-send-as``);
- ``not_assigned_user``: the user is not the identity's assigned user;
- ``custody_unavailable``: no copy this peer can open (pending, or no usable KEK).

Every operation that succeeds is counted per identity, day (UTC) and use, with no content (``ic-use-count``), so it runs
in the caller's write transaction. A private channel's key is not held by custody, so channel messages are not here.
"""
from __future__ import annotations

import sqlite3
import time
from dataclasses import dataclass

from ..devices import api as devices
from . import keys, meshcrypto
from .service import Custody

USE_REFUSALS = ("identity_ended", "custody_suspended", "send_not_allowed", "not_assigned_user", "custody_unavailable")


@dataclass(frozen=True)
class UseRefused:
    code: str


@dataclass(frozen=True)
class Plaintext:
    """A decrypted payload, still zero-padded to whole blocks, as the firmware leaves it."""
    data: bytes


@dataclass(frozen=True)
class Sealed:
    """``MAC || ciphertext`` of a payload for one peer."""
    data: bytes


@dataclass(frozen=True)
class Signature:
    data: bytes


class UsePort:
    __slots__ = ("_custody",)

    def __init__(self, custody: Custody) -> None:
        self._custody = custody

    def identity_of(self, conn: sqlite3.Connection, device_id: str) -> str | None:
        """The identity of the device's live assignment, or None: not assigned, or no identity job yet. A send attempt
        keeps this id, so that a reassignment in between refuses it."""
        live = devices.live_assignment(conn, device_id)
        if live is None:
            return None
        row = conn.execute("SELECT identity_id FROM custody_records WHERE device_id = ? AND assignment_lamport = ?",
                           (device_id, live["seq"])).fetchone()
        return None if row is None else row[0]

    def decrypt(self, conn: sqlite3.Connection, identity_id: str, user_id: str, peer_public_key: bytes, sealed: bytes,
                now: int) -> Plaintext | UseRefused | None:
        """What the peer sent this identity, or None when it does not open (it is not counted)."""
        refused = self._refusal(conn, identity_id, user_id, "decrypt")
        if refused is not None:
            return refused
        secret = self._custody._open(conn, identity_id)
        if secret is None:
            return UseRefused("custody_unavailable")
        data = meshcrypto.mac_then_decrypt(secret, peer_public_key, sealed)
        if data is None:
            return None
        self._count(conn, identity_id, "decrypt", now)
        return Plaintext(data)

    def encrypt(self, conn: sqlite3.Connection, identity_id: str, user_id: str, peer_public_key: bytes, data: bytes,
                now: int) -> Sealed | UseRefused:
        """A payload of the user's send for the peer. ``ValueError`` for empty data or an unusable peer key."""
        refused = self._refusal(conn, identity_id, user_id, "send")
        if refused is not None:
            return refused
        secret = self._custody._open(conn, identity_id)
        if secret is None:
            return UseRefused("custody_unavailable")
        out = meshcrypto.encrypt_then_mac(secret, peer_public_key, data)
        self._count(conn, identity_id, "send", now)
        return Sealed(out)

    def sign(self, conn: sqlite3.Connection, identity_id: str, user_id: str, message: bytes,
             now: int) -> Signature | UseRefused:
        """The identity's signature over a packet of the user's send."""
        refused = self._refusal(conn, identity_id, user_id, "send")
        if refused is not None:
            return refused
        secret = self._custody._open(conn, identity_id)
        if secret is None:
            return UseRefused("custody_unavailable")
        out = keys.sign(secret, message)
        self._count(conn, identity_id, "send", now)
        return Signature(out)

    def _refusal(self, conn: sqlite3.Connection, identity_id: str, user_id: str, use: str) -> UseRefused | None:
        row = conn.execute("SELECT device_id, user_id, assignment_lamport, may_send, state FROM custody_records "
                           "WHERE identity_id = ?", (identity_id,)).fetchone()
        if row is None:
            return UseRefused("identity_ended")
        device_id, assigned, lamport, may_send, state = row
        live = devices.live_assignment(conn, device_id)
        if state == "ended" or live is None or live["seq"] != lamport:
            return UseRefused("identity_ended")
        if state == "suspended":
            return UseRefused("custody_suspended")
        if use == "send" and not may_send:
            return UseRefused("send_not_allowed")
        if user_id != assigned:
            return UseRefused("not_assigned_user")
        if state != "held":
            return UseRefused("custody_unavailable")
        return None

    def _count(self, conn: sqlite3.Connection, identity_id: str, use: str, now: int) -> None:
        conn.execute("INSERT INTO custody_use_counts (identity_id, use, day, count, last_at) VALUES (?, ?, ?, 1, ?) "
                     "ON CONFLICT (identity_id, use, day) DO UPDATE SET count = count + 1, last_at = excluded.last_at",
                     (identity_id, use, time.strftime("%Y-%m-%d", time.gmtime(now)), now))
