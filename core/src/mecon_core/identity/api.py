"""The identity module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps.
- ``Identity`` and ``routes``: the service and its HTTP routes (session lookup, the revocation feed, and the
  reader-core session operations), built by the app when ``[identity]`` is configured.
- ``commands``: the operator commands ``bootstrap-admin``, ``invite``, ``recover`` and ``disable``.
- ``IdentityRefused``: what a command raises when it cannot do what it was asked.
- ``find_account``: an account id from an id or an address, for another module's operator commands.
"""
from __future__ import annotations

import sqlite3

from ..migrations import ModuleSpec
from . import commands
from .http import routes
from .limits import RateLimit
from .migrations import STEPS
from .service import Identity, Limits
from .store import IdentityRefused, resolve_account

MODULE = ModuleSpec("identity", STEPS)


def find_account(conn: sqlite3.Connection, ref: str) -> str:
    """The id of the account ``ref`` names (its id or its current address). Raises ``IdentityRefused``."""
    return resolve_account(conn, ref).account_id


__all__ = ["MODULE", "Identity", "Limits", "RateLimit", "routes", "commands", "IdentityRefused", "find_account"]
