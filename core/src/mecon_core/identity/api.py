"""The identity module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps.
- ``Identity`` and ``routes``: the service and its HTTP routes (session lookup, the revocation feed, and the
  reader-core session operations), built by the app when ``[identity]`` is configured.
- ``native_push_routes``: the two native push token operations (Reader API draft 28), built with the service.
- ``queue_native_push``: a content-free push of a conversation to an account's registered apps, in the write transaction
  that records its new inbound message (nothing while ``[native_push]`` is off).
- ``PushSender``, ``ApnsClient``, ``load_apns_key`` and ``set_native_push_switch``: the sender, built by the app.
- ``commands``: the operator commands ``bootstrap-admin``, ``invite``, ``recover`` and ``disable``.
- ``IdentityRefused``: what a command raises when it cannot do what it was asked.
- ``Identity.invite_to_offer`` (with ``MailCapped``): the invitation of a person a device is
  offered to by address, in the jobs module's write transaction.
- ``find_account``: an account id from an id or an address, for another module's operator commands.
- ``live_caller`` and ``active_account``: who a caller reference or an account id is now (``Standing``), read from the
  tables on every call, for the capability resolver (``mecon_core.access``).
- ``announce_revocation``: a row on the revocation feed for a credential another module holds (an agent token).
- ``display_name``: an account's display name, for a lookup answered for another kind of credential.
"""
from __future__ import annotations

import sqlite3

from ..migrations import ModuleSpec
from . import commands
from .http import routes
from .apns import ApnsClient
from .apns import load_key as load_apns_key
from .nativepush import routes as native_push_routes
from .pushsender import PushSender
from .pushsender import queue as queue_native_push
from .pushsender import set_switch as set_native_push_switch
from .limits import RateLimit
from .migrations import STEPS
from .service import Identity, Limits, MailCapped
from . import store as _store
from .store import IdentityRefused, Standing, normalize_address, resolve_account
from .store import active_account as _active_account
from .store import live_caller as _live_caller

MODULE = ModuleSpec("identity", STEPS)


def find_account(conn: sqlite3.Connection, ref: str) -> str:
    """The id of the account ``ref`` names (its id or its current address). Raises ``IdentityRefused``."""
    return resolve_account(conn, ref).account_id


def import_account(conn: sqlite3.Connection, address: str, admin: bool, created_at: int, now: int,
                   source_key: str) -> tuple[str, bool]:
    """An ``active`` account for a user of a Backend export (``mecon-core import-backend``): it signs in by magic link
    to its address, and no mail is sent. An account with that address already is kept as it is. Returns (account id,
    created). The caller's write transaction holds it and its audit entry."""
    return _store.import_account(conn, normalize_address(address), admin, created_at, now, source_key)


def audit_note(conn: sqlite3.Connection, now: int, action: str, target: str, detail: str) -> None:
    """One audit entry of the Backend import (actor ``backend import``), in the caller's write transaction."""
    _store.audit(conn, now, action, target, detail, actor=_store.IMPORT_ACTOR)


def live_caller(conn: sqlite3.Connection, user_id: str, session_ref: str, now: int) -> Standing | None:
    """The live caller a reader-core ``caller`` reference names, or None when its session does not exist, belongs to
    another account, has ended or expired, or its account is not ``active``."""
    return _live_caller(conn, user_id, session_ref, now)


def active_account(conn: sqlite3.Connection, account_id: str) -> Standing | None:
    """The account if it is ``active`` (with its Instance Admin flag, read now), else None."""
    return _active_account(conn, account_id)


def announce_revocation(conn: sqlite3.Connection, session_ref: str, reason: str, now: int) -> None:
    """Put ``session_ref`` on the revocation feed with ``reason`` (``revoked`` or ``expired``), in the caller's write
    transaction."""
    _store.announce(conn, session_ref, reason, now)


def display_name(conn: sqlite3.Connection, account_id: str) -> str | None:
    acct = _store.account_by_id(conn, account_id)
    return None if acct is None else acct.display_name


def address(conn: sqlite3.Connection, account_id: str) -> str | None:
    """An account's login address, for a caller that must keep it out of what it shows (``None``: no such account)."""
    acct = _store.account_by_id(conn, account_id)
    return None if acct is None else acct.address


__all__ = ["MODULE", "Identity", "Limits", "RateLimit", "routes", "native_push_routes", "commands", "IdentityRefused", "find_account",
           "MailCapped",
           "Standing", "normalize_address", "import_account", "audit_note", "live_caller", "active_account",
           "announce_revocation", "display_name", "address", "queue_native_push", "PushSender", "ApnsClient",
           "load_apns_key", "set_native_push_switch"]
