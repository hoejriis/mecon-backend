"""The diagnostics store: the check of a batch, its write under the hourly limit, the retention, and the read of one
account's records with its audit entry. Internal to the
module. A refusal never names a value of the batch, and nothing of a batch is logged."""
from __future__ import annotations

import re
import sqlite3
from datetime import datetime, timedelta

RETENTION_S = 14 * 24 * 3600
LIMIT = 30        # accepted batches per session ...
WINDOW_S = 3600   # ... in the hour before now
MAX_RECORDS = 200

KINDS = frozenset({"phase", "request", "stall", "error"})
MEMBERS = ("at", "kind", "path", "status", "duration_ms", "error_class", "request_id", "app_version", "app_build")
# The contract's patterns (``DiagnosticsRecord``), matched whole.
PATH = re.compile(r"(/(\{[a-z][a-z0-9_]*\}|v[0-9]{1,2}|(?![a-f]{8}-[a-f]{4}-)[a-z][a-z._-]{0,39}))+")
ERROR_CLASS = re.compile(r"[A-Za-z][A-Za-z0-9_.]{0,63}")
REQUEST_ID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
DATE_TIME = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?([Zz]|[+-][0-9]{2}:[0-9]{2})")
EPOCH = datetime(1970, 1, 1)
READ_MAX = 1000


class Invalid(Exception):
    """The batch breaks the contract's schema."""


class Throttled(Exception):
    """The session has its hour's batches; ``retry_after_s`` until the oldest of them is an hour old."""

    def __init__(self, retry_after_s: int) -> None:
        super().__init__(retry_after_s)
        self.retry_after_s = retry_after_s


def _instant(v: object) -> int:
    if not isinstance(v, str) or DATE_TIME.fullmatch(v) is None:
        raise Invalid()
    try:
        at = datetime.fromisoformat(v.upper().replace("Z", "+00:00"))
    except ValueError:
        raise Invalid() from None
    # Without the offset first: an instant at the edge of the calendar has no UTC datetime.
    return (at.replace(tzinfo=None) - EPOCH - at.utcoffset()) // timedelta(milliseconds=1)  # type: ignore[operator]


def _integer(v: object, low: int, high: int) -> int:
    if type(v) is float and v.is_integer():
        v = int(v)
    if type(v) is not int or not low <= v <= high:
        raise Invalid()
    return v


def _shape(v: object, pattern: re.Pattern[str]) -> str:
    if not isinstance(v, str) or pattern.fullmatch(v) is None:
        raise Invalid()
    return v


def _text(v: object) -> str:
    if not isinstance(v, str) or not 1 <= len(v) <= 32 or any("\ud800" <= c <= "\udfff" for c in v):
        raise Invalid()
    return v


def _record(r: object) -> tuple:
    if not isinstance(r, dict) or set(r) != set(MEMBERS):
        raise Invalid()
    if not isinstance(r["kind"], str) or r["kind"] not in KINDS:
        raise Invalid()
    path = _shape(r["path"], PATH)
    if len(path) > 256:
        raise Invalid()
    return (_instant(r["at"]), r["kind"], path,
            None if r["status"] is None else _integer(r["status"], 100, 599),
            _integer(r["duration_ms"], 0, 600000),
            None if r["error_class"] is None else _shape(r["error_class"], ERROR_CLASS),
            None if r["request_id"] is None else _shape(r["request_id"], REQUEST_ID),
            _text(r["app_version"]), _text(r["app_build"]))


def check(body: object) -> list[tuple]:
    """The batch's records as rows, or ``Invalid``: an object with exactly ``records``, 1 to 200 of them, each with
    exactly the contract's members. One bad record refuses the batch."""
    if not isinstance(body, dict) or set(body) != {"records"} or not isinstance(body["records"], list) \
            or not 1 <= len(body["records"]) <= MAX_RECORDS:
        raise Invalid()
    return [_record(r) for r in body["records"]]


def add(conn: sqlite3.Connection, account_id: str, session_ref: str, rows: list[tuple], now: int) -> int:
    """Store a checked batch and return its size, or raise ``Throttled``. The limit is read from the stored batches in
    the transaction that writes this one, so only an accepted batch counts and a restart forgets none."""
    got = conn.execute("SELECT count(*), min(received_at) FROM diagnostics_batches WHERE session_ref = ? "
                       "AND received_at > ?", (session_ref, now - WINDOW_S)).fetchone()
    if got[0] >= LIMIT:
        raise Throttled(max(1, min(WINDOW_S, got[1] + WINDOW_S - now)))
    batch = conn.execute("INSERT INTO diagnostics_batches (account_id, session_ref, received_at) VALUES (?, ?, ?)",
                         (account_id, session_ref, now)).lastrowid
    conn.executemany("INSERT INTO diagnostics_records (batch_id, seq, at_ms, kind, path, status, duration_ms, "
                     "error_class, request_id, app_version, app_build) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                     [(batch, i, *row) for i, row in enumerate(rows)])
    return len(rows)


def prune(conn: sqlite3.Connection, now: int) -> int:
    """Drop the batches received 14 days ago or earlier, with their records. Returns how many batches went."""
    return conn.execute("DELETE FROM diagnostics_batches WHERE received_at <= ?", (now - RETENTION_S,)).rowcount


def _at(ms: int) -> str:
    """As the admin-api writes it. An instant whose UTC year is before 1 or after 9999 reads as the nearest one within."""
    low, high = datetime.min, datetime.max.replace(microsecond=999000)
    ms = min(max(ms, (low - EPOCH) // timedelta(milliseconds=1)), (high - EPOCH) // timedelta(milliseconds=1))
    return (EPOCH + timedelta(milliseconds=ms)).isoformat(timespec="milliseconds") + "Z"


def read(conn: sqlite3.Connection, account_id: str, now: int, *, since: float | None, request_id: str | None,
         after: tuple[int, int] | None, limit: int) -> dict:
    """One account's records of the last 14 days in the order they were stored, after ``after`` (a batch and a place in
    it): the admin-api's ``DiagnosticsPage``."""
    rows = conn.execute(
        "SELECT b.batch_id, r.seq, b.received_at, r.at_ms, r.kind, r.path, r.status, r.duration_ms, r.error_class, "
        "r.request_id, r.app_version, r.app_build "
        "FROM diagnostics_batches b JOIN diagnostics_records r ON r.batch_id = b.batch_id "
        "WHERE b.account_id = ?1 AND b.received_at > ?2 AND (b.batch_id, r.seq) > (?3, ?4) "
        "AND (?5 IS NULL OR r.at_ms > ?5) AND (?6 IS NULL OR r.request_id = ?6) "
        "ORDER BY b.batch_id, r.seq LIMIT ?7",
        (account_id, now - RETENTION_S, *(after or (-1, -1)), None if since is None else since * 1000, request_id,
         limit + 1)).fetchall()
    records = [{"id": f"dia-{batch}-{seq}", "received_at": received, "at": _at(at_ms), "kind": kind, "path": path,
                "status": status, "duration_ms": ms, "error_class": err, "request_id": rid, "app_version": version,
                "app_build": build}
               for batch, seq, received, at_ms, kind, path, status, ms, err, rid, version, build in rows[:limit]]
    return {"records": records, "next_after": records[-1]["id"] if len(rows) > limit else None}


def audit(conn: sqlite3.Connection, now: int, actor_id: str, action: str, account_id: str) -> None:
    """One audit entry, in the caller's write transaction: who read what of which account, never a value."""
    conn.execute("INSERT INTO diagnostics_audit (at, actor_id, action, scope, subject_id) VALUES (?, ?, ?, 'account', ?)",
                 (now, actor_id, action, account_id))


def audit_entries(conn: sqlite3.Connection) -> list[dict]:
    """Every audit entry, oldest first, for the admin-api's ``readAudit`` when the core serves it."""
    return [{"at": at, "actor_id": actor, "action": action, "scope": scope, "subject_id": subject}
            for at, actor, action, scope, subject in conn.execute(
                "SELECT at, actor_id, action, scope, subject_id FROM diagnostics_audit ORDER BY seq")]
