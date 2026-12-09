"""Integrity checks (core/README.md, "Integrity"). Each returns a list of problems; an empty list means it passed."""
from __future__ import annotations

import sqlite3


def _pragma_ok(conn: sqlite3.Connection, pragma: str) -> list[str]:
    rows = [r[0] for r in conn.execute(f"PRAGMA {pragma}").fetchall()]
    return [] if rows == ["ok"] else [str(r) for r in rows]


def quick_check(conn: sqlite3.Connection) -> list[str]:
    """``PRAGMA quick_check``: the fast structural check run at every start."""
    return _pragma_ok(conn, "quick_check")


def integrity_check(conn: sqlite3.Connection) -> list[str]:
    """``PRAGMA integrity_check``: the full check (``mecon-core check``, every backup copy, ``restore-check``)."""
    return _pragma_ok(conn, "integrity_check")


def foreign_key_check(conn: sqlite3.Connection) -> list[str]:
    """``PRAGMA foreign_key_check``: rows whose parent is missing."""
    return [f"table {t} rowid {rowid} has no parent in {parent} (constraint {fk})"
            for t, rowid, parent, fk in conn.execute("PRAGMA foreign_key_check").fetchall()]


def start_check(conn: sqlite3.Connection) -> list[str]:
    """What a start runs: ``quick_check`` then ``foreign_key_check``."""
    problems = quick_check(conn)
    if problems:
        return [f"quick_check: {p}" for p in problems]
    return [f"foreign_key_check: {p}" for p in foreign_key_check(conn)]


def full_check(conn: sqlite3.Connection) -> list[str]:
    problems = integrity_check(conn)
    if problems:
        return [f"integrity_check: {p}" for p in problems]
    return [f"foreign_key_check: {p}" for p in foreign_key_check(conn)]
