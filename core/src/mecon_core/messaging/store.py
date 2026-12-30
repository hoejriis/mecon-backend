"""The messaging module's storage: the core's event log, ``messaging_events``. Internal to the module.

A row has an audience: an account (``authorization_changed``) or a device (``device_status``, and ``message`` and
``conversation``, which name a conversation). A device's row also
records its holder when it was written (``holder_id``) and reaches an account that held the device then and still
holds it when the row is read, by the caller's scope at that moment: a cursor from before a reassignment replays
nothing about a device the caller no longer holds, and a new holder gets nothing of the former holder's period.

Event cursors are global positions, ``evc_<seq>``, as reader-core allows: a cursor reveals only a position, and every
envelope's ``event_id`` is a cursor too. A cursor is valid when it names a position this core has reached and no row
after it has been pruned; anything else is ``cursor_expired``.
"""
from __future__ import annotations

import re
import sqlite3
from dataclasses import dataclass

RETENTION_S = 7 * 24 * 3600
BATCH_MAX = 500  # rows read per round; the cursor then stops at the last row read
_CURSOR = re.compile(r"evc_(0|[1-9][0-9]{0,18})")


def cursor_of(seq: int) -> str:
    return f"evc_{seq}"


def newest(conn: sqlite3.Connection) -> int:
    """The newest position of the log (0 while it is empty)."""
    return conn.execute("SELECT coalesce(max(seq), 0) FROM messaging_events").fetchone()[0]


def position(conn: sqlite3.Connection, cursor: str) -> int | None:
    """The position ``cursor`` names, or None when this core never issued it or rows after it were pruned. The newest
    row is never pruned, so the log never restarts its numbering, and a position one below the oldest kept row has
    lost nothing."""
    m = _CURSOR.fullmatch(cursor)
    if m is None:
        return None
    seq = int(m.group(1))
    lo, hi = conn.execute("SELECT min(seq), max(seq) FROM messaging_events").fetchone()
    if hi is None:
        return seq if seq == 0 else None
    if seq > hi or seq < lo - 1:
        return None
    return seq


@dataclass(frozen=True)
class Event:
    seq: int
    kind: str
    resource_id: str | None
    occurred_at: int
    version: int


def read_after(conn: sqlite3.Connection, after: int, upto: int, account_id: str, device_scope_sql: str,
               device_scope_params: tuple) -> list[Event]:
    """The rows after ``after`` (up to ``upto``) whose audience is ``account_id``, or a device in the device scope
    subquery (the devices the caller may read ``device_status`` of, now) whose row was recorded while ``account_id``
    held it (``holder_id``). Filtered in this query, oldest first."""
    rows = conn.execute(
        "SELECT seq, kind, resource_id, occurred_at, version FROM messaging_events "
        "WHERE seq > ? AND seq <= ? AND ((audience_kind = 'account' AND audience_id = ?) "
        f"OR (audience_kind = 'device' AND kind IN ('device_status', 'message', 'conversation') AND audience_id IN ({device_scope_sql}) "
        "AND holder_id = ?)) "
        "ORDER BY seq LIMIT ?",
        (after, upto, account_id, *device_scope_params, account_id, BATCH_MAX)).fetchall()
    return [Event(*r) for r in rows]


def coalesce(events: list[Event]) -> list[Event]:
    """At most one event per (kind, resource), the newest, at its own place in the oldest-first order."""
    last = {}
    for e in events:
        last[(e.kind, e.resource_id)] = e.seq
    return [e for e in events if last[(e.kind, e.resource_id)] == e.seq]


def append(conn: sqlite3.Connection, kind: str, resource_id: str | None, audience_kind: str, audience_id: str,
           now: int, holder_id: str | None = None) -> int:
    """One row, in the caller's write transaction. ``holder_id``: for a device's row, the account that holds
    the device now (None for no one). Returns its position."""
    return conn.execute("INSERT INTO messaging_events (kind, resource_id, audience_kind, audience_id, occurred_at, "
                        "holder_id) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq",
                        (kind, resource_id, audience_kind, audience_id, now, holder_id)).fetchone()[0]


def prune(conn: sqlite3.Connection, now: int, retention_s: int = RETENTION_S) -> int:
    """Delete the rows older than the retention, never the newest row. Returns how many went."""
    return conn.execute("DELETE FROM messaging_events WHERE occurred_at < ? "
                        "AND seq < (SELECT max(seq) FROM messaging_events)", (now - retention_s,)).rowcount
