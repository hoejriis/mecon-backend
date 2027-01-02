"""The public keys that verify leases (``leases_keys``). Internal to the module."""
from __future__ import annotations

import sqlite3

LIFETIME_S = 7 * 24 * 3600  # the contract's maximum: a verifier refuses a longer lease


def activate(conn: sqlite3.Connection, key_id: str, public_key: str, now: int) -> bool:
    """Make this key the one that signs, in the caller's write transaction: the key that signed before it is retired
    now. False, and nothing changes, for a revoked key."""
    row = conn.execute("SELECT state FROM leases_keys WHERE key_id = ?", (key_id,)).fetchone()
    if row is not None and row[0] != "retired":
        return row[0] == "active"
    conn.execute("UPDATE leases_keys SET state = 'retired', not_after = max(?, not_before) WHERE state = 'active'",
                 (now,))
    if row is None:
        conn.execute("INSERT INTO leases_keys (key_id, public_key, state, not_before) VALUES (?, ?, 'active', ?)",
                     (key_id, public_key, now))
    else:
        conn.execute("UPDATE leases_keys SET state = 'active', not_after = NULL WHERE key_id = ?", (key_id,))
    return True


def signs(conn: sqlite3.Connection, key_id: str) -> bool:
    return conn.execute("SELECT 1 FROM leases_keys WHERE key_id = ? AND state = 'active'",
                        (key_id,)).fetchone() is not None


def keys(conn: sqlite3.Connection) -> list[tuple[str, str, str, int, int | None]]:
    """Every key on record, the newest first: (key_id, public_key, state, not_before, not_after)."""
    return conn.execute("SELECT key_id, public_key, state, not_before, not_after FROM leases_keys "
                        "ORDER BY not_before DESC, key_id").fetchall()


def served(conn: sqlite3.Connection, now: int) -> list[tuple[str, str, str, int, int | None]]:
    """The keys that verify a lease that can still be valid: the active one, and a retired one until the last lease
    it can have signed has expired. Never a revoked one."""
    return [k for k in keys(conn) if k[2] == "active" or (k[2] == "retired" and k[4] + LIFETIME_S > now)]


def revoke(conn: sqlite3.Connection, key_id: str, now: int) -> bool:
    """Revoke a key for good: it is no longer served, so every lease it signed is void at each Reader's next refresh
    of the keys, and it signs no more. False when no such key is on record; a revoked one stays as it is."""
    row = conn.execute("SELECT state FROM leases_keys WHERE key_id = ?", (key_id,)).fetchone()
    if row is None:
        return False
    if row[0] != "revoked":
        conn.execute("UPDATE leases_keys SET state = 'revoked', not_after = coalesce(not_after, max(?, not_before)) "
                     "WHERE key_id = ?", (now, key_id))
    return True
