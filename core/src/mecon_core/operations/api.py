"""The operations module's public interface: the only part of it another module, or the framework, may import."""
from __future__ import annotations

import sqlite3

from ..migrations import ModuleSpec
from . import store
from .http import routes
from .migrations import STEPS

MODULE = ModuleSpec("operations", STEPS)

__all__ = ["MODULE", "routes", "ensure_instance", "read_instance", "import_lookup", "import_record", "admin_rev",
           "admin_change", "new_action_id"]


def ensure_instance(conn: sqlite3.Connection, now: int) -> dict:
    """Run as a writer job: the instance record, created at the first start and never changed after."""
    return store.ensure(conn, now)


def read_instance(conn: sqlite3.Connection) -> dict | None:
    """The instance record (``instance_id``, ``created_at``), or None before the first start."""
    return store.read(conn)


def import_lookup(conn: sqlite3.Connection, source_key: str) -> tuple[str, str] | None:
    """The (kind, core id) a Backend export's ``source_key`` was imported as, or None (``mecon-core import-backend``)."""
    return store.import_lookup(conn, source_key)


def import_record(conn: sqlite3.Connection, source_key: str, kind: str, core_id: str, now: int) -> None:
    """Record an imported ``source_key`` with its core id, in the caller's write transaction."""
    store.import_record(conn, source_key, kind, core_id, now)


def admin_rev(conn: sqlite3.Connection) -> int:
    """The admin-api state's revision now (``ad-stale``)."""
    return conn.execute("SELECT admin_rev FROM operations_admin_state").fetchone()[0]


def admin_change(conn: sqlite3.Connection) -> int:
    """Record one change the Admin API made, in the caller's write transaction: the revision rises by one. Returns it."""
    conn.execute("UPDATE operations_admin_state SET admin_rev = admin_rev + 1")
    return admin_rev(conn)


def new_action_id(conn: sqlite3.Connection) -> str:
    """The id of an action run or applied now, in the caller's write transaction: ``act-<n>``, never given again
    (``ad-action-id``)."""
    conn.execute("UPDATE operations_admin_state SET last_action = last_action + 1")
    return f"act-{conn.execute('SELECT last_action FROM operations_admin_state').fetchone()[0]}"

