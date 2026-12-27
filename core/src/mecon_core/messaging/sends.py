"""Send attempts: the rows of ``messaging_send_attempts`` and their state machine. Internal to the module.

An attempt belongs to the account that made it (``holder_id``) and is read only while that account still holds the
device it was accepted for, as the message history is (``history``).
"""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass

# reader-core ``SendStatus``: where each status may go. The schema's trigger holds the same table. ``timed_out`` does
# not prove non-transmission, so a late acknowledgement may still arrive; ``acked``, ``failed`` and ``unknown`` are
# final. ``acked`` is for a contact only.
TRANSITIONS = {
    "queued": ("duty_held", "transmitted", "acked", "timed_out", "failed", "unknown"),
    "duty_held": ("transmitted", "acked", "timed_out", "failed", "unknown"),
    "transmitted": ("acked", "timed_out", "unknown"),
    "timed_out": ("acked", "unknown"),
    "acked": (),
    "failed": (),
    "unknown": (),
}
_COLUMNS = ("seq, attempt_id, client_attempt_id, request, identity_id, target_kind, status, transmissions, "
            "first_transmitted_at, acked_at, detail, created_at, updated_at FROM messaging_send_attempts")


@dataclass(frozen=True)
class Attempt:
    seq: int
    attempt_id: str
    client_attempt_id: str
    request: str
    identity_id: str
    target_kind: str
    status: str
    transmissions: int
    first_transmitted_at: int | None
    acked_at: int | None
    detail: str | None
    created_at: int
    updated_at: int


def _one(conn: sqlite3.Connection, where: str, params: tuple) -> Attempt | None:
    row = conn.execute(f"SELECT {_COLUMNS} WHERE {where}", params).fetchone()
    return None if row is None else Attempt(*row)


def by_client_id(conn: sqlite3.Connection, account_id: str, client_attempt_id: str) -> Attempt | None:
    """The account's own attempt under this ``client_attempt_id``."""
    return _one(conn, "holder_id = ? AND client_attempt_id = ?", (account_id, client_attempt_id))


def visible(conn: sqlite3.Connection, account_id: str, scope_sql: str, scope_params: tuple,
            attempt_id: str) -> Attempt | None:
    """The attempt if the caller may read it; None alike when it is missing or another's."""
    return _one(conn, f"holder_id = ? AND device_id IN ({scope_sql}) AND attempt_id = ?",
                (account_id, *scope_params, attempt_id))


def insert(conn: sqlite3.Connection, *, attempt_id: str, holder: str, client_attempt_id: str, request: str,
           device_id: str, identity_id: str, target_kind: str, target_id: str, target_title: str,
           now: int) -> Attempt:
    conn.execute("INSERT INTO messaging_send_attempts (attempt_id, holder_id, client_attempt_id, request, device_id, "
                 "identity_id, target_kind, target_id, target_title, created_at, updated_at) "
                 "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                 (attempt_id, holder, client_attempt_id, request, device_id, identity_id, target_kind, target_id,
                  target_title, now, now))
    return _one(conn, "attempt_id = ?", (attempt_id,))


def record_status(conn: sqlite3.Connection, attempt_id: str, status: str, now: int, *,
                  detail: str | None = None, transmissions: int = 0, first_transmitted_at: int | None = None) -> bool:
    """Move an attempt to ``status`` in the caller's write transaction. ``transmissions`` and ``first_transmitted_at``
    are the device's evidence when the caller has it; a move to ``transmitted`` or ``acked`` counts at least one.
    False, and nothing changes, for an attempt that does not exist or a move ``TRANSITIONS`` does not allow (a repeat
    of the same status, a final status, ``acked`` on a channel)."""
    a = _one(conn, "attempt_id = ?", (attempt_id,))
    if a is None or status not in TRANSITIONS[a.status] or (status == "acked" and a.target_kind != "contact"):
        return False
    sent = status in ("transmitted", "acked")
    conn.execute("UPDATE messaging_send_attempts SET status = ?, detail = ?, updated_at = ?, "
                 "transmissions = max(transmissions, ?), "
                 "first_transmitted_at = coalesce(first_transmitted_at, ?), acked_at = ? WHERE attempt_id = ?",
                 (status, detail, now, max(int(sent), transmissions),
                  (first_transmitted_at if first_transmitted_at is not None else now) if sent else None,
                  now if status == "acked" else None, attempt_id))
    return True


def record_transmissions(conn: sqlite3.Connection, attempt_id: str, transmissions: int, now: int) -> None:
    """A higher transmission count for an attempt already known to have gone out; the status does not move."""
    conn.execute("UPDATE messaging_send_attempts SET transmissions = ?, updated_at = ? WHERE attempt_id = ? "
                 "AND first_transmitted_at IS NOT NULL AND transmissions < ?",
                 (transmissions, now, attempt_id, transmissions))


@dataclass(frozen=True)
class Sent:
    """What an outcome needs of an attempt."""
    attempt_id: str
    holder: str
    device_id: str
    identity_id: str
    target_kind: str
    target_id: str
    title: str
    request: str
    status: str
    first_transmitted_at: int | None


def of_job(conn: sqlite3.Connection, account_id: str, attempt_id: str) -> Sent | None:
    """The attempt a job was created for: the job's caller made it and its idempotency key is the attempt id."""
    row = conn.execute("SELECT attempt_id, holder_id, device_id, identity_id, target_kind, target_id, "
                       "coalesce(target_title, target_id), request, status, first_transmitted_at "
                       "FROM messaging_send_attempts WHERE holder_id = ? AND attempt_id = ?",
                       (account_id, attempt_id)).fetchone()
    return None if row is None else Sent(*row)
