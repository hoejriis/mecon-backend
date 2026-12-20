"""The instance record's storage. Internal to the operations module."""
from __future__ import annotations

import secrets
import sqlite3


def new_instance_id() -> str:
    return "ins_" + secrets.token_hex(16)


def read(conn: sqlite3.Connection) -> dict | None:
    row = conn.execute("SELECT instance_id, created_at FROM operations_instance WHERE singleton = 1").fetchone()
    return None if row is None else {"instance_id": row[0], "created_at": row[1]}


def ensure(conn: sqlite3.Connection, now: int) -> dict:
    """Create the record if there is none (inside the caller's write transaction); return the record."""
    conn.execute("INSERT OR IGNORE INTO operations_instance (singleton, instance_id, created_at) VALUES (1, ?, ?)",
                  (new_instance_id(), now))
    rec = read(conn)
    assert rec is not None
    return rec


def import_lookup(conn: sqlite3.Connection, source_key: str) -> tuple[str, str] | None:
    """The (kind, core id) a source key was imported as, or None."""
    row = conn.execute("SELECT kind, core_id FROM operations_import_map WHERE source_key = ?", (source_key,)).fetchone()
    return None if row is None else (row[0], row[1])


def import_record(conn: sqlite3.Connection, source_key: str, kind: str, core_id: str, now: int) -> None:
    """Record that ``source_key`` was imported as ``core_id`` (in the caller's write transaction)."""
    conn.execute("INSERT INTO operations_import_map (source_key, kind, core_id, imported_at) VALUES (?, ?, ?, ?)",
                 (source_key, kind, core_id, now))
