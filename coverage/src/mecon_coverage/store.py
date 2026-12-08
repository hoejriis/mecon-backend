"""One Backend's coverage store: its own SQLite file, apart from any other database (README section 6).

Durability: ``journal_mode=WAL`` with ``synchronous=FULL``, so a transaction is on disk when ``COMMIT`` returns.
A request is one ``BEGIN IMMEDIATE`` transaction: all of its stored items or none. The answer says ``durable: true``
only after ``commit()`` has returned; a failed commit is rolled back and answered 503 by the caller.

Dedup is stable. The primary key is the observation identifier. The same content again is a duplicate; different
content under one identifier keeps the record with the smaller digest (the federation's conflict rule) and is still
answered ``duplicate``, so a client that resends never sees a different answer.

Every stored record appends a row to ``events`` (append-only), so federation catch-up can be served later from the
same file without a migration.
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, field

from . import params as P
from .canon import canonical, digest, dumps

SCHEMA_VERSION = 2

_SCHEMA_V1 = """
CREATE TABLE observations (
    observation_id TEXT PRIMARY KEY,
    source_id      TEXT    NOT NULL,
    captured_at    INTEGER NOT NULL,
    digest         TEXT    NOT NULL,
    record         TEXT    NOT NULL
) WITHOUT ROWID;
CREATE INDEX observations_source ON observations (source_id);
CREATE INDEX observations_captured ON observations (captured_at);
CREATE TABLE tombstones (
    observation_id TEXT PRIMARY KEY,
    known_at       INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE retired_sources (
    source_id TEXT PRIMARY KEY,
    known_at  INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE events (
    log_seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    type           TEXT    NOT NULL,
    observation_id TEXT,
    source_id      TEXT,
    record         TEXT,
    at             INTEGER NOT NULL
);
"""

# Version 2: the federation log's epoch. A rebuilt log starts a new epoch, so a cursor into the old one is expired.
_SCHEMA_V2 = """
CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;
INSERT INTO meta (key, value) VALUES ('epoch', '1');
"""
_MIGRATIONS = {1: _SCHEMA_V1, 2: _SCHEMA_V2}

ACCEPTED = "accepted"
DUPLICATE = "duplicate"


class StorageUnavailable(Exception):
    """The store cannot take a write now; the request is answered 503 and nothing of it is stored."""


@dataclass
class Faults:
    """A test seam: each flag makes that step raise a real ``sqlite3.OperationalError``."""
    begin: bool = False
    commit: bool = False


@dataclass
class Store:
    path: str
    clock: Callable[[], int]
    retention_days: int = P.MAX_RETENTION_DAYS
    faults: Faults = field(default_factory=Faults)
    conflicts: int = 0

    def __post_init__(self) -> None:
        self.retention_days = P.effective_retention_days(self.retention_days)
        self._db = sqlite3.connect(self.path, isolation_level=None, check_same_thread=False)
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA synchronous=FULL")
        self._db.execute("PRAGMA foreign_keys=ON")
        self._migrate()

    def _migrate(self) -> None:
        v = self._db.execute("PRAGMA user_version").fetchone()[0]
        if v > SCHEMA_VERSION:
            raise RuntimeError(f"coverage store schema {v} is newer than this code ({SCHEMA_VERSION})")
        for target in range(v + 1, SCHEMA_VERSION + 1):  # one transaction per version step
            self._db.execute("BEGIN IMMEDIATE")
            try:
                for stmt in _MIGRATIONS[target].split(";"):
                    if stmt.strip():
                        self._db.execute(stmt)
                self._db.execute(f"PRAGMA user_version={target}")
                self._db.execute("COMMIT")
            except BaseException:
                self._db.execute("ROLLBACK")
                raise

    def close(self) -> None:
        self._db.close()

    # -- one request, one transaction ------------------------------------------------------------------------------

    @contextmanager
    def transaction(self):
        """``BEGIN IMMEDIATE`` ... ``COMMIT``. Any failure, at begin, in the body or at commit, rolls back and raises
        ``StorageUnavailable`` (or the body's own exception). Returning from the ``with`` means the commit returned."""
        try:
            if self.faults.begin:
                raise sqlite3.OperationalError("injected: database is locked")
            self._db.execute("BEGIN IMMEDIATE")
        except sqlite3.Error as e:
            raise StorageUnavailable(str(e)) from e
        conflicts_before = self.conflicts
        try:
            yield self
            if self.faults.commit:
                raise sqlite3.OperationalError("injected: disk I/O error")
            self._db.execute("COMMIT")
        except BaseException as e:
            self.conflicts = conflicts_before
            try:
                self._db.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            if isinstance(e, sqlite3.Error):
                raise StorageUnavailable(str(e)) from e
            raise

    def retention_cutoff(self) -> int:
        return self.clock() - self.retention_days * 86400

    def store(self, rec: dict) -> str:
        """Stores one record inside the open transaction. Returns ``accepted``, ``duplicate`` or a rejection reason."""
        db = self._db
        oid, sid = rec["observation_id"], rec["source_id"]
        if db.execute("SELECT 1 FROM retired_sources WHERE source_id=?", (sid,)).fetchone():
            return "source_retired"
        if db.execute("SELECT 1 FROM tombstones WHERE observation_id=?", (oid,)).fetchone():
            return "tombstoned"
        if rec["captured_at"] < self.retention_cutoff():
            return "expired"
        new = digest(rec)
        row = db.execute("SELECT digest FROM observations WHERE observation_id=?", (oid,)).fetchone()
        if row is not None:
            if row[0] == new:
                return DUPLICATE
            self.conflicts += 1
            if new < row[0]:  # the smaller digest wins, on every peer
                db.execute("UPDATE observations SET source_id=?, captured_at=?, digest=?, record=? WHERE observation_id=?",
                           (sid, rec["captured_at"], new, dumps(rec), oid))
                self._append("observation", rec)
            return DUPLICATE
        db.execute("INSERT INTO observations (observation_id, source_id, captured_at, digest, record) VALUES (?,?,?,?,?)",
                   (oid, sid, rec["captured_at"], new, dumps(rec)))
        self._append("observation", rec)
        return ACCEPTED

    def _append(self, type_: str, rec: dict) -> None:
        self._db.execute("INSERT INTO events (type, observation_id, source_id, record, at) VALUES (?,?,?,?,?)",
                         (type_, rec["observation_id"], rec["source_id"], dumps(rec), self.clock()))

    # -- deletion and retirement (inside an open transaction) --------------------------------------------------------

    def tombstone(self, oid: str) -> bool:
        """Deletes a record for good. False when this store already knew of the deletion."""
        db = self._db
        if db.execute("SELECT 1 FROM tombstones WHERE observation_id=?", (oid,)).fetchone():
            return False
        db.execute("INSERT INTO tombstones (observation_id, known_at) VALUES (?,?)", (oid, self.clock()))
        db.execute("DELETE FROM observations WHERE observation_id=?", (oid,))
        db.execute("INSERT INTO events (type, observation_id, at) VALUES ('tombstone', ?, ?)", (oid, self.clock()))
        return True

    def retire(self, source_id: str) -> bool:
        """Retires a source for good: its records go, and none of it is stored again."""
        db = self._db
        if db.execute("SELECT 1 FROM retired_sources WHERE source_id=?", (source_id,)).fetchone():
            return False
        db.execute("INSERT INTO retired_sources (source_id, known_at) VALUES (?,?)", (source_id, self.clock()))
        db.execute("DELETE FROM observations WHERE source_id=?", (source_id,))
        db.execute("INSERT INTO events (type, source_id, at) VALUES ('source_retired', ?, ?)", (source_id, self.clock()))
        return True

    def apply(self, event: dict) -> str:
        """Applies one event a peer sent. Idempotent and independent of order."""
        t = event.get("type")
        if t == "observation":
            return self.store(event["record"])
        if t == "tombstone":
            return "applied" if self.tombstone(event["observation_id"]) else DUPLICATE
        if t == "source_retired":
            return "applied" if self.retire(event["source_id"]) else DUPLICATE
        return "unknown_event"

    def prune(self) -> None:
        """Forgets tombstones and retirements kept for retention plus 30 days: a copy that old is refused as expired."""
        cut = self.clock() - (self.retention_days + P.TOMBSTONE_EXTRA_DAYS) * 86400
        self._db.execute("DELETE FROM tombstones WHERE known_at < ?", (cut,))
        self._db.execute("DELETE FROM retired_sources WHERE known_at < ?", (cut,))

    # -- the federation log ------------------------------------------------------------------------------------------

    def epoch(self) -> int:
        return int(self._db.execute("SELECT value FROM meta WHERE key='epoch'").fetchone()[0])

    def log_length(self) -> int:
        return self._db.execute("SELECT coalesce(max(log_seq), 0) FROM events").fetchone()[0]

    def compact(self) -> None:
        """Rebuilds the log from the current state in a new epoch: a cursor from the old epoch is expired."""
        db = self._db
        db.execute("UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key='epoch'")
        db.execute("DELETE FROM events")
        db.execute("DELETE FROM sqlite_sequence WHERE name='events'")
        for rec in self.eligible_records():
            self._append("observation", rec)
        for (oid,) in db.execute("SELECT observation_id FROM tombstones ORDER BY observation_id").fetchall():
            db.execute("INSERT INTO events (type, observation_id, at) VALUES ('tombstone', ?, ?)", (oid, self.clock()))
        for (sid,) in db.execute("SELECT source_id FROM retired_sources ORDER BY source_id").fetchall():
            db.execute("INSERT INTO events (type, source_id, at) VALUES ('source_retired', ?, ?)", (sid, self.clock()))

    def read_events(self, start: int, limit: int) -> tuple[list[dict], int, bool]:
        """Events after ``start`` in log order, at most ``limit``. An observation is sent only while it is still the
        stored, eligible record: a deleted, retired, expired or superseded one is skipped, its tombstone or retirement
        is not. Returns the events, the last position read and whether the log goes on."""
        db = self._db
        length = self.log_length()
        cutoff = self.retention_cutoff()
        events: list[dict] = []
        last = start
        rows = db.execute("SELECT e.log_seq, e.type, e.observation_id, e.source_id, e.record, o.digest, o.captured_at"
                          " FROM events e LEFT JOIN observations o"
                          " ON e.type = 'observation' AND o.observation_id = e.observation_id"
                          " WHERE e.log_seq > ? ORDER BY e.log_seq", (start,))
        for seq, type_, oid, sid, record, have_digest, captured_at in rows:
            if len(events) >= limit:
                break
            last = seq
            if type_ == "observation":
                # A tombstone or retirement deletes the stored record, so an event of a deleted record or a retired
                # source finds no row here and is never sent again; store() refuses it if a peer sends it back.
                if have_digest is None or captured_at < cutoff:
                    continue  # deleted, retired or expired since
                rec = json.loads(record)
                if digest(rec) != have_digest:
                    continue  # superseded by a later write
                events.append({"log_seq": seq, "type": "observation", "record": rec})
            elif type_ == "tombstone":
                events.append({"log_seq": seq, "type": "tombstone", "observation_id": oid})
            else:
                events.append({"log_seq": seq, "type": "source_retired", "source_id": sid})
        return events, last, last < length

    @contextmanager
    def snapshot(self):
        """A read transaction: one consistent view for a catch-up page."""
        try:
            self._db.execute("BEGIN")
            self._db.execute("SELECT 1 FROM meta").fetchone()
        except sqlite3.Error as e:
            raise StorageUnavailable(str(e)) from e
        try:
            yield self
        finally:
            self._db.execute("COMMIT")

    def get_meta(self, key: str) -> str | None:
        row = self._db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        return row[0] if row else None

    def set_meta(self, key: str, value: str | None) -> None:
        if value is None:
            self._db.execute("DELETE FROM meta WHERE key=?", (key,))
        else:
            self._db.execute("INSERT INTO meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                             (key, value))

    def state_digest(self) -> str:
        """What peers that agree share: eligible records with their digests, tombstones and retirements."""
        db = self._db
        r = [[rec["observation_id"], digest(rec)] for rec in self.eligible_records()]
        t = [x for (x,) in db.execute("SELECT observation_id FROM tombstones ORDER BY observation_id")]
        s = [x for (x,) in db.execute("SELECT source_id FROM retired_sources ORDER BY source_id")]
        return hashlib.sha256(canonical({"r": r, "t": t, "s": s}).encode("utf-8")).hexdigest()

    def tombstone_count(self) -> int:
        return self._db.execute("SELECT count(*) FROM tombstones").fetchone()[0]

    def retired_count(self) -> int:
        return self._db.execute("SELECT count(*) FROM retired_sources").fetchone()[0]

    # -- reading (tests and later slices) ----------------------------------------------------------------------------

    def eligible_records(self) -> list[dict]:
        """Records not tombstoned, not of a retired source, inside retention; by identifier."""
        rows = self._db.execute(
            "SELECT record FROM observations o WHERE captured_at >= ?"
            " AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.observation_id = o.observation_id)"
            " AND NOT EXISTS (SELECT 1 FROM retired_sources r WHERE r.source_id = o.source_id)"
            " ORDER BY observation_id", (self.retention_cutoff(),)).fetchall()
        return [json.loads(r[0]) for r in rows]

    def count_all(self) -> int:
        return self._db.execute("SELECT count(*) FROM observations").fetchone()[0]

    def event_count(self) -> int:
        return self._db.execute("SELECT count(*) FROM events").fetchone()[0]
