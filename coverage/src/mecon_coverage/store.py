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

import json
import sqlite3
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, field

from . import params as P
from .canon import digest, dumps

SCHEMA_VERSION = 1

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
        if v < 1:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                for stmt in _SCHEMA_V1.split(";"):
                    if stmt.strip():
                        self._db.execute(stmt)
                self._db.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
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
