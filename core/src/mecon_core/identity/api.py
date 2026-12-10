"""The identity module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps.
- ``Identity`` and ``routes``: the service and its HTTP routes (session lookup, the revocation feed, and the
  reader-core session operations), built by the app when ``[identity]`` is configured.
- ``commands``: the operator commands ``bootstrap-admin``, ``invite``, ``recover`` and ``disable``.
- ``IdentityRefused``: what a command raises when it cannot do what it was asked.
- ``find_account``: an account id from an id or an address, for another module's operator commands.
- ``live_caller`` and ``active_account``: who a caller reference or an account id is now (``Standing``), read from the
  tables on every call, for the capability resolver (``mecon_core.access``).
"""
from __future__ import annotations

import sqlite3

from ..migrations import ModuleSpec
from . import commands
from .http import routes
from .limits import RateLimit
from .migrations import STEPS
from .service import Identity, Limits
from .store import IdentityRefused, Standing, resolve_account
from .store import active_account as _active_account
from .store import live_caller as _live_caller

MODULE = ModuleSpec("identity", STEPS)


def find_account(conn: sqlite3.Connection, ref: str) -> str:
    """The id of the account ``ref`` names (its id or its current address). Raises ``IdentityRefused``."""
    return resolve_account(conn, ref).account_id


def live_caller(conn: sqlite3.Connection, user_id: str, session_ref: str, now: int) -> Standing | None:
    """The live caller a reader-core ``caller`` reference names, or None when its session does not exist, belongs to
    another account, has ended or expired, or its account is not ``active``."""
    return _live_caller(conn, user_id, session_ref, now)


def active_account(conn: sqlite3.Connection, account_id: str) -> Standing | None:
    """The account if it is ``active`` (with its Instance Admin flag, read now), else None."""
    return _active_account(conn, account_id)


__all__ = ["MODULE", "Identity", "Limits", "RateLimit", "routes", "commands", "IdentityRefused", "find_account",
           "Standing", "live_caller", "active_account"]
