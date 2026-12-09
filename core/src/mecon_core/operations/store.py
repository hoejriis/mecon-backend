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
