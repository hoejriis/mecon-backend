"""One Backend's coverage store (README sections 6 and 7.7, ADR-025): a directory of daily SQLite files, apart from
any other database.

Layout (Issue #353):
- ``days/YYYY-MM-DD.sqlite3``, one file per UTC day of storage: records, the federation events written that day, and
  that day's ``pending_delete`` rows. Only today's file takes group commits; an older file is written only to delete.
- ``guards.sqlite3``: tombstones, retired sources and the log epoch. They outlive any day file.
- ``ids.sqlite3``: a non-authoritative index ``observation_id -> (day, digest)``, written after each commit.

Durability: every file uses ``journal_mode=WAL`` and ``synchronous=FULL``. A request (or a group of them) is one
``BEGIN IMMEDIATE`` transaction on today's file, so it is stored whole or not at all, and ``durable: true`` is sent
only after that commit has returned. A commit never spans two files (WAL gives no atomic commit across files). Work
that must touch another file is recorded as a ``pending_delete`` row in the same commit and finished straight after
it; the startup sweep finishes whatever a crash left, reading every day file before the store serves anything.

Dedup is stable and never decided by the index alone: a hit is confirmed in its day file, and a miss or a stale
entry falls back to probing the day files from ``day(captured_at - 300 s)`` to today (a record is never stored more
than 300 s before its ``captured_at``). Different content under one identifier keeps the smaller digest; the winner
is written to today's file and the old copy deleted after the commit, like a tombstone.

All work runs on one thread (the event loop's), so a catch-up read never interleaves with a write.
"""
from __future__ import annotations

import calendar
import hashlib
import json
import os
import re
import sqlite3
import time
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, field
from functools import partial

from . import params as P
from .canon import canonical, digest, dumps

LAYOUT_VERSION = 1
DAY_S = 86400
_DAY_FILE = re.compile(r"([0-9]{4}-[0-9]{2}-[0-9]{2})\.sqlite3")

_DAY_SCHEMA = """
CREATE TABLE observations (
    observation_id TEXT PRIMARY KEY,
    source_id      TEXT    NOT NULL,
    captured_at    INTEGER NOT NULL,
    digest         TEXT    NOT NULL,
    record         TEXT    NOT NULL
) WITHOUT ROWID;
CREATE INDEX observations_source ON observations (source_id);
CREATE INDEX observations_captured ON observations (captured_at);
CREATE TABLE events (
    seq            INTEGER PRIMARY KEY,
    type           TEXT    NOT NULL,
    observation_id TEXT,
    source_id      TEXT,
    record         TEXT,
    at             INTEGER NOT NULL
);
CREATE TABLE pending_delete (
    id             INTEGER PRIMARY KEY,
    kind           TEXT    NOT NULL,
    observation_id TEXT,
    source_id      TEXT,
    old_day        INTEGER,
    digest         TEXT,
    at             INTEGER NOT NULL
);
CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;
"""
_GUARDS_SCHEMA = """
CREATE TABLE tombstones (
    observation_id TEXT PRIMARY KEY,
    known_at       INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE retired_sources (
    source_id TEXT PRIMARY KEY,
    known_at  INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;
INSERT INTO meta (key, value) VALUES ('epoch', '1');
"""
_IDS_SCHEMA = """
CREATE TABLE ids (
    observation_id TEXT PRIMARY KEY,
    day            INTEGER NOT NULL,
    digest         TEXT    NOT NULL
) WITHOUT ROWID;
"""

ACCEPTED = "accepted"
DUPLICATE = "duplicate"
_NONE = ""  # a reader cursor cleared in a later file than the one that set it


class StorageUnavailable(Exception):
    """The store cannot take a write now; the request is answered 503 and nothing of it is stored."""


@dataclass
class Faults:
    """A test seam. ``begin`` and ``commit`` raise a real ``sqlite3.OperationalError`` at that step of today's
    transaction; ``after_commit`` stands for a crash straight after the commit: the follow-up work is not done;
    ``follow_up`` makes every follow-up step fail with an ``sqlite3.OperationalError`` (no crash): it stays unfinished
    and is tried again."""
    begin: bool = False
    commit: bool = False
    after_commit: bool = False
    follow_up: bool = False


def day_name(day: int) -> str:
    return time.strftime("%Y-%m-%d", time.gmtime(day * DAY_S))


def _connect(path: str) -> sqlite3.Connection:
    db = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA synchronous=FULL")
    return db


def _init(db: sqlite3.Connection, schema: str, what: str) -> None:
    v = db.execute("PRAGMA user_version").fetchone()[0]
    if v > LAYOUT_VERSION:
        raise RuntimeError(f"coverage {what} has layout {v}, newer than this code ({LAYOUT_VERSION})")
    if v == 0:
        db.execute("BEGIN IMMEDIATE")
        try:
            for stmt in schema.split(";"):
                if stmt.strip():
                    db.execute(stmt)
            db.execute(f"PRAGMA user_version={LAYOUT_VERSION}")
            db.execute("COMMIT")
        except BaseException:
            db.execute("ROLLBACK")
            raise


@dataclass
class Store:
    path: str  # the store's directory
    clock: Callable[[], int]
    retention_days: int = P.MAX_RETENTION_DAYS
    faults: Faults = field(default_factory=Faults)
    conflicts: int = 0
    # The processor's seam (observation processing, section 10): the oldest day it has not drained, or None.
    oldest_untaken_day: Callable[[], int | None] = lambda: None

    def __post_init__(self) -> None:
        self.retention_days = P.effective_retention_days(self.retention_days)
        os.makedirs(os.path.join(self.path, "days"), exist_ok=True)
        self._guards = _connect(os.path.join(self.path, "guards.sqlite3"))
        _init(self._guards, _GUARDS_SCHEMA, "guards file")
        self._ids = _connect(os.path.join(self.path, "ids.sqlite3"))
        _init(self._ids, _IDS_SCHEMA, "identifier index")
        self._days: dict[int, sqlite3.Connection] = {}
        self._tx_day: int | None = None
        self._after: list[Callable[[], None]] = []
        # Follow-up work a commit's pending_delete rows describe, keyed ("tombstone", id), ("retire", source),
        # ("replace", id, day) or ("compact", epoch). An entry joins at COMMIT (or from the startup sweep) and leaves
        # only when its work succeeds; until then it is tried again before every commit and by maintenance, and a
        # pending deletion already guards its identifier or source in every file.
        self._unfinished: dict[tuple, Callable[[], None]] = {}
        self._tx_unfinished: dict[tuple, Callable[[], None]] = {}
        # identifiers whose smaller-digest copy is committed in a newer file while the older copy may still be there:
        # those newer files are always looked at for them
        self._replacing: dict[str, set[int]] = {}
        for day in self.existing_days():
            self._open_day(day)
        self.sweep()
        self._next_seq = self._max_seq() + 1

    # -- files ---------------------------------------------------------------------------------------------------------

    def day_path(self, day: int) -> str:
        return os.path.join(self.path, "days", f"{day_name(day)}.sqlite3")

    def existing_days(self) -> list[int]:
        out = []
        for name in os.listdir(os.path.join(self.path, "days")):
            m = _DAY_FILE.fullmatch(name)
            if m:
                out.append(calendar.timegm(time.strptime(m[1], "%Y-%m-%d")) // DAY_S)
        return sorted(out)

    def _open_day(self, day: int) -> sqlite3.Connection:
        db = self._days.get(day)
        if db is None:
            db = _connect(self.day_path(day))
            _init(db, _DAY_SCHEMA, f"day file {day_name(day)}")
            if db.execute("SELECT 1 FROM meta WHERE key='events_epoch'").fetchone() is None:
                db.execute("INSERT INTO meta (key, value) VALUES ('events_epoch', ?)", (str(self.epoch()),))
            self._days[day] = db
        return db

    def _day(self, day: int) -> sqlite3.Connection | None:
        """An existing day file, or None (never creates one)."""
        if day in self._days:
            return self._days[day]
        if os.path.exists(self.day_path(day)):
            return self._open_day(day)
        return None

    def today(self) -> int:
        return self.clock() // DAY_S

    @property
    def _db(self) -> sqlite3.Connection:
        """The file the open transaction writes to: today's."""
        return self._open_day(self._tx_day if self._tx_day is not None else self.today())

    def close(self) -> None:
        for db in self._days.values():
            db.close()
        self._days.clear()
        self._guards.close()
        self._ids.close()

    # -- one request (or group), one transaction on today's file -------------------------------------------------------

    @contextmanager
    def transaction(self):
        """``BEGIN IMMEDIATE`` ... ``COMMIT`` on today's file. Any failure, at begin, in the body or at commit, rolls
        back and raises ``StorageUnavailable`` (or the body's own exception). Returning from the ``with`` means the
        commit returned; the follow-up work its ``pending_delete`` rows describe is then done before returning."""
        if self._unfinished:
            self.finish_pending()  # outside the transaction: these write to other files
        day = self.today()
        try:
            if self.faults.begin:
                raise sqlite3.OperationalError("injected: database is locked")
            db = self._open_day(day)
            db.execute("BEGIN IMMEDIATE")
        except sqlite3.Error as e:
            raise StorageUnavailable(str(e)) from e
        self._tx_day, self._after, self._tx_unfinished = day, [], {}
        conflicts_before, seq_before = self.conflicts, self._next_seq
        try:
            yield self
            if self.faults.commit:
                raise sqlite3.OperationalError("injected: disk I/O error")
            db.execute("COMMIT")
        except BaseException as e:
            self.conflicts, self._next_seq = conflicts_before, seq_before
            self._tx_day, self._after, self._tx_unfinished = None, [], {}
            try:
                db.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            if isinstance(e, sqlite3.Error):
                raise StorageUnavailable(str(e)) from e
            raise
        after, self._tx_day, self._after = self._after, None, []
        done, self._tx_unfinished = self._tx_unfinished, {}
        self._register(done)  # durable now, whatever happens to the follow-up work
        if self.faults.after_commit:
            return  # a crash here: the sweep finishes it on the next start
        for step in after:
            try:
                step()
            except sqlite3.Error:
                pass  # the index is only a hint
        self._run_unfinished(list(done))

    def _register(self, work: dict[tuple, Callable[[], None]]) -> None:
        for key, fn in work.items():
            self._unfinished[key] = fn
            if key[0] == "replace":
                self._replacing.setdefault(key[1], set()).add(key[2])

    def _run_unfinished(self, keys: list[tuple]) -> None:
        for key in keys:
            fn = self._unfinished.get(key)
            if fn is None:
                continue
            try:
                if self.faults.follow_up:
                    raise sqlite3.OperationalError("injected: follow-up failed")
                fn()
            except sqlite3.Error:
                continue  # durable already; it stays unfinished and is tried again
            del self._unfinished[key]
            if key[0] == "replace":
                days = self._replacing.get(key[1], set())
                days.discard(key[2])
                if not days:
                    self._replacing.pop(key[1], None)

    def finish_pending(self) -> int:
        """Tries every unfinished follow-up again. Returns how many are still unfinished."""
        self._run_unfinished(list(self._unfinished))
        return len(self._unfinished)

    def retention_cutoff(self) -> int:
        return self.clock() - self.retention_days * DAY_S

    # -- guards ----------------------------------------------------------------------------------------------------------

    def _guarded(self, oid: str | None, sid: str | None) -> str | None:
        """``source_retired``, ``tombstoned`` or None; a deletion written in today's open transaction counts too."""
        g = self._guards
        if sid and g.execute("SELECT 1 FROM retired_sources WHERE source_id=?", (sid,)).fetchone():
            return "source_retired"
        if oid and g.execute("SELECT 1 FROM tombstones WHERE observation_id=?", (oid,)).fetchone():
            return "tombstoned"
        # a deletion committed but not finished (its pending row may be in any file), or in the open transaction
        if sid and (("retire", sid) in self._unfinished or ("retire", sid) in self._tx_unfinished):
            return "source_retired"
        if oid and (("tombstone", oid) in self._unfinished or ("tombstone", oid) in self._tx_unfinished):
            return "tombstoned"
        return None

    # -- finding an identifier -------------------------------------------------------------------------------------------

    def _copies(self, oid: str, captured_at: int | None) -> list[tuple[int, str, int]]:
        """Every stored copy of ``oid`` as ``(day, digest, captured_at)``. The index is a hint, confirmed in its file;
        without a confirmed hit the files from ``day(captured_at - 300 s)`` to today are probed (all files when the
        time is unknown)."""
        found: dict[int, tuple[int, str, int]] = {}

        def look(day: int) -> None:
            db = self._day(day)
            if db is None or day in found:
                return
            row = db.execute("SELECT digest, captured_at FROM observations WHERE observation_id=?", (oid,)).fetchone()
            if row:
                found[day] = (day, row[0], row[1])

        hint = self._ids.execute("SELECT day FROM ids WHERE observation_id=?", (oid,)).fetchone()
        if hint:
            look(hint[0])
        for day in self._replacing.get(oid, ()):
            look(day)
        if self._tx_day is not None:
            look(self._tx_day)
        if not found:
            first = (captured_at - P.MAX_FUTURE_SKEW_S) // DAY_S if captured_at is not None else None
            for day in self.existing_days():
                if first is None or day >= first:
                    look(day)
        return sorted(found.values(), key=lambda c: c[1])  # the smallest digest is the current copy

    def current(self, oid: str, captured_at: int | None = None) -> tuple[int, str, int] | None:
        c = self._copies(oid, captured_at)
        return c[0] if c else None

    # -- storing (inside an open transaction) ----------------------------------------------------------------------------

    def store(self, rec: dict) -> str:
        """Stores one record. Returns ``accepted``, ``duplicate`` or a rejection reason."""
        oid, sid = rec["observation_id"], rec["source_id"]
        guarded = self._guarded(oid, sid)
        if guarded:
            return guarded
        if rec["captured_at"] < self.retention_cutoff():
            return "expired"
        new = digest(rec)
        db, today = self._db, self._tx_day
        have = self.current(oid, rec["captured_at"])
        if have is not None:
            day, old, _ = have
            if old == new:
                return DUPLICATE
            self.conflicts += 1
            if new < old:  # the smaller digest wins, on every peer
                if day == today:
                    db.execute("UPDATE observations SET source_id=?, captured_at=?, digest=?, record=? "
                               "WHERE observation_id=?", (sid, rec["captured_at"], new, dumps(rec), oid))
                else:
                    db.execute("INSERT INTO observations (observation_id, source_id, captured_at, digest, record) "
                               "VALUES (?,?,?,?,?)", (oid, sid, rec["captured_at"], new, dumps(rec)))
                    db.execute("INSERT INTO pending_delete (kind, observation_id, old_day, digest, at) "
                               "VALUES ('replace', ?, ?, ?, ?)", (oid, day, new, self.clock()))
                    self._tx_unfinished[("replace", oid, today)] = lambda: self._finish_replace(today, oid, day, new)
                self._append("observation", rec)
                self._after.append(lambda: self._index(oid, today, new))
            return DUPLICATE
        db.execute("INSERT INTO observations (observation_id, source_id, captured_at, digest, record) VALUES (?,?,?,?,?)",
                   (oid, sid, rec["captured_at"], new, dumps(rec)))
        self._append("observation", rec)
        self._after.append(lambda: self._index(oid, today, new))
        return ACCEPTED

    def _seq(self) -> int:
        """The next position in the log. One sequence runs across the day files, and only today's file takes events,
        so the files hold consecutive ranges in day order."""
        n, self._next_seq = self._next_seq, self._next_seq + 1
        return n

    def _max_seq(self) -> int:
        return max([self._day(d).execute("SELECT coalesce(max(seq), 0) FROM events").fetchone()[0]
                    for d in self._log_days()] or [0])

    def _append(self, type_: str, rec: dict) -> None:
        self._db.execute("INSERT INTO events (seq, type, observation_id, source_id, record, at) VALUES (?,?,?,?,?,?)",
                         (self._seq(), type_, rec["observation_id"], rec["source_id"], dumps(rec), self.clock()))

    def _append_guard(self, type_: str, oid: str | None, sid: str | None) -> None:
        self._db.execute("INSERT INTO events (seq, type, observation_id, source_id, at) VALUES (?,?,?,?,?)",
                         (self._seq(), type_, oid, sid, self.clock()))

    def _index(self, oid: str, day: int, dig: str) -> None:
        self._ids.execute("INSERT INTO ids (observation_id, day, digest) VALUES (?,?,?) ON CONFLICT(observation_id) "
                          "DO UPDATE SET day=excluded.day, digest=excluded.digest", (oid, day, dig))

    # -- deletion and retirement: the event first, then the guard, then the rows -----------------------------------------

    def tombstone(self, oid: str) -> bool:
        """Deletes a record for good. False when this store already knew of the deletion."""
        if self._guarded(oid, None):
            return False
        db, today, now = self._db, self._tx_day, self.clock()
        self._append_guard("tombstone", oid, None)
        db.execute("INSERT INTO pending_delete (kind, observation_id, at) VALUES ('tombstone', ?, ?)", (oid, now))
        self._tx_unfinished[("tombstone", oid)] = lambda: self._finish_tombstone(today, oid, now)
        return True

    def is_retired(self, source_id: str) -> bool:
        """Whether this store knows the source as retired (or is retiring it)."""
        return self._guarded(None, source_id) is not None

    def retire(self, source_id: str) -> bool:
        """Retires a source for good: its records go, and none of it is stored again."""
        if self._guarded(None, source_id):
            return False
        db, today, now = self._db, self._tx_day, self.clock()
        self._append_guard("source_retired", None, source_id)
        db.execute("INSERT INTO pending_delete (kind, source_id, at) VALUES ('retire', ?, ?)", (source_id, now))
        self._tx_unfinished[("retire", source_id)] = lambda: self._finish_retire(today, source_id, now)
        return True

    def _finish_tombstone(self, day: int, oid: str, at: int) -> None:
        self._guards.execute("INSERT OR IGNORE INTO tombstones (observation_id, known_at) VALUES (?,?)", (oid, at))
        for d in self.existing_days():
            self._day(d).execute("DELETE FROM observations WHERE observation_id=?", (oid,))
        self._ids.execute("DELETE FROM ids WHERE observation_id=?", (oid,))
        self._clear_pending(day, "tombstone", "observation_id", oid)

    def _finish_retire(self, day: int, sid: str, at: int) -> None:
        self._guards.execute("INSERT OR IGNORE INTO retired_sources (source_id, known_at) VALUES (?,?)", (sid, at))
        for d in self.existing_days():
            db = self._day(d)
            gone = [r[0] for r in db.execute("SELECT observation_id FROM observations WHERE source_id=?", (sid,))]
            db.execute("DELETE FROM observations WHERE source_id=?", (sid,))
            self._ids.executemany("DELETE FROM ids WHERE observation_id=?", [(g,) for g in gone])
        self._clear_pending(day, "retire", "source_id", sid)

    def _finish_replace(self, day: int, oid: str, old_day: int, new: str) -> None:
        old = self._day(old_day)
        if old is not None:
            old.execute("DELETE FROM observations WHERE observation_id=? AND digest<>?", (oid, new))
        self._index(oid, day, new)
        self._clear_pending(day, "replace", "observation_id", oid)

    def _clear_pending(self, day: int, kind: str, col: str, value: str) -> None:
        db = self._day(day)
        if db is not None:
            db.execute(f"DELETE FROM pending_delete WHERE kind=? AND {col}=?", (kind, value))

    def sweep(self) -> None:
        """Finishes what a crash left between a commit and its follow-up work, in every day file; then makes the log
        epoch at least that of any file, and rebuilds today's part of the index."""
        for day in self.existing_days():
            db = self._day(day)
            rows = db.execute("SELECT kind, observation_id, source_id, old_day, digest, at FROM pending_delete "
                              "ORDER BY id").fetchall()
            work: dict[tuple, Callable[[], None]] = {}
            for kind, oid, sid, old_day, dig, at in rows:
                if kind == "tombstone":  # its guard is written if it is missing
                    work[("tombstone", oid)] = partial(self._finish_tombstone, day, oid, at)
                elif kind == "retire":
                    work[("retire", sid)] = partial(self._finish_retire, day, sid, at)
                elif kind == "replace":
                    work[("replace", oid, day)] = partial(self._finish_replace, day, oid, old_day, dig)
            self._register(work)
            self._run_unfinished(list(work))  # what fails here stays unfinished, and guards, until it succeeds
            e = db.execute("SELECT value FROM meta WHERE key='events_epoch'").fetchone()
            if e and int(e[0]) > self.epoch():  # a compaction interrupted after its first commit
                self._guards.execute("UPDATE meta SET value=? WHERE key='epoch'", (e[0],))
        db = self._day(self.today())
        if db is not None:
            for oid, dig in db.execute("SELECT observation_id, digest FROM observations").fetchall():
                self._index(oid, self.today(), dig)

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

    # -- forgetting --------------------------------------------------------------------------------------------------------

    def prune(self) -> None:
        """Forgets tombstones and retirements kept for retention plus 30 days: a copy that old is refused as expired."""
        cut = self.clock() - (self.retention_days + P.TOMBSTONE_EXTRA_DAYS) * DAY_S
        self._guards.execute("DELETE FROM tombstones WHERE known_at < ?", (cut,))
        self._guards.execute("DELETE FROM retired_sources WHERE known_at < ?", (cut,))

    def expire_files(self) -> list[int]:
        """Retention as a file delete. A day file goes once every record in it is past retention, no tombstone or
        retirement event in it belongs to a guard still kept, it has no pending row, and the processor has taken it.
        Today's file is never deleted. Returns the days deleted."""
        cutoff, today = self.retention_cutoff(), self.today()
        untaken = self.oldest_untaken_day()
        gone = []
        for day in self.existing_days():
            if day >= today or (untaken is not None and day >= untaken):
                continue
            db = self._day(day)
            if db.execute("SELECT 1 FROM observations WHERE captured_at >= ? LIMIT 1", (cutoff,)).fetchone():
                continue
            if db.execute("SELECT 1 FROM pending_delete LIMIT 1").fetchone():
                continue
            live_guard = False
            for type_, oid, sid in db.execute("SELECT type, observation_id, source_id FROM events "
                                              "WHERE type IN ('tombstone', 'source_retired')"):
                if (type_ == "tombstone" and self._guards.execute(
                        "SELECT 1 FROM tombstones WHERE observation_id=?", (oid,)).fetchone()) or (
                        type_ == "source_retired" and self._guards.execute(
                        "SELECT 1 FROM retired_sources WHERE source_id=?", (sid,)).fetchone()):
                    live_guard = True
                    break
            if live_guard:
                continue
            ids = [r[0] for r in db.execute("SELECT observation_id FROM observations")]
            db.close()
            del self._days[day]
            for suffix in ("", "-wal", "-shm"):
                try:
                    os.remove(self.day_path(day) + suffix)
                except FileNotFoundError:
                    pass
            self._ids.executemany("DELETE FROM ids WHERE observation_id=? AND day=?", [(i, day) for i in ids])
            gone.append(day)
        return gone

    # -- the federation log --------------------------------------------------------------------------------------------

    def epoch(self) -> int:
        return int(self._guards.execute("SELECT value FROM meta WHERE key='epoch'").fetchone()[0])

    def _log_days(self) -> list[int]:
        """Day files whose events belong to the current epoch, in order."""
        e = str(self.epoch())
        return [d for d in self.existing_days()
                if self._day(d).execute("SELECT value FROM meta WHERE key='events_epoch'").fetchone()[0] == e]

    def compact(self) -> None:
        """Rebuilds the log from the current state into today's file in a new epoch; every old cursor is expired.
        Today's file commits its rebuilt log and its new epoch together; the guards' epoch and the other files'
        events follow straight after (the sweep finishes them after a crash)."""
        db, today, new_epoch = self._db, self._tx_day, self.epoch() + 1
        recs = self.eligible_records()
        db.execute("DELETE FROM events")
        db.execute("UPDATE meta SET value=? WHERE key='events_epoch'", (str(new_epoch),))
        self._next_seq = 1  # a new epoch starts its log at 1
        for rec in recs:
            self._append("observation", rec)
        for (oid,) in self._guards.execute("SELECT observation_id FROM tombstones ORDER BY observation_id").fetchall():
            self._append_guard("tombstone", oid, None)
        for (sid,) in self._guards.execute("SELECT source_id FROM retired_sources ORDER BY source_id").fetchall():
            self._append_guard("source_retired", None, sid)

        def finish() -> None:
            self._guards.execute("UPDATE meta SET value=? WHERE key='epoch'", (str(new_epoch),))
            for d in self.existing_days():
                if d != today:
                    self._day(d).execute("DELETE FROM events")

        self._tx_unfinished[("compact", new_epoch)] = finish

    def position_valid(self, epoch: int, position: int) -> bool:
        """A cursor is still good when its epoch is current and the event it names still exists (or it is the start).
        A cursor whose event was in a deleted day file, or in an old epoch, is expired: never a silent skip. (A day
        file is deleted only when nothing in it would still be sent, so a reader past it loses nothing either.)"""
        if epoch != self.epoch():
            return False
        if position == 0:
            return True
        return any(self._day(d).execute("SELECT 1 FROM events WHERE seq=?", (position,)).fetchone()
                   for d in self._log_days())

    def read_events(self, start: int, limit: int) -> tuple[list[dict], int, bool]:
        """Events after position ``start``, in log order across the day files, at most ``limit``. An observation is
        sent only while it is the current, eligible copy of its identifier; a deleted, retired, expired or superseded
        one is skipped, its tombstone or retirement is not. Returns the events, the last position read and whether
        the log goes on."""
        cutoff = self.retention_cutoff()
        events: list[dict] = []
        last, more = start, False
        for day in self._log_days():
            rows = self._day(day).execute(
                "SELECT seq, type, observation_id, source_id, record FROM events WHERE seq > ? ORDER BY seq", (start,))
            for seq, type_, oid, sid, record in rows:
                if len(events) >= limit:
                    more = True
                    break
                last = seq
                if type_ == "observation":
                    rec = json.loads(record)
                    have = self.current(oid, rec["captured_at"])
                    if have is None or have[2] < cutoff or self._guarded(oid, sid):
                        continue  # deleted, retired or expired since
                    if have[1] != digest(rec):
                        continue  # superseded by a later write
                    events.append({"log_seq": seq, "type": "observation", "record": rec})
                elif type_ == "tombstone":
                    events.append({"log_seq": seq, "type": "tombstone", "observation_id": oid})
                else:
                    events.append({"log_seq": seq, "type": "source_retired", "source_id": sid})
            if more:
                break
        return events, last, more

    @contextmanager
    def snapshot(self):
        """A catch-up page: all work is on one thread, so nothing writes while it is read."""
        try:
            self._guards.execute("SELECT 1 FROM meta").fetchone()
        except sqlite3.Error as e:
            raise StorageUnavailable(str(e)) from e
        yield self

    # -- reader cursors (committed with the page they follow, in today's file) -------------------------------------------

    def get_meta(self, key: str) -> str | None:
        for day in reversed(self.existing_days()):
            row = self._day(day).execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
            if row:
                return row[0] if row[0] != _NONE else None
        return None

    def set_meta(self, key: str, value: str | None) -> None:
        self._db.execute("INSERT INTO meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                         (key, _NONE if value is None else value))

    # -- reading ----------------------------------------------------------------------------------------------------------

    def eligible_records(self) -> list[dict]:
        """The current copy of every identifier, not tombstoned, not of a retired source, inside retention."""
        cutoff = self.retention_cutoff()
        best: dict[str, tuple[str, str]] = {}
        for day in self.existing_days():
            for oid, sid, dig, record in self._day(day).execute(
                    "SELECT observation_id, source_id, digest, record FROM observations WHERE captured_at >= ?",
                    (cutoff,)):
                if self._guarded(oid, sid):
                    continue
                if oid not in best or dig < best[oid][0]:
                    best[oid] = (dig, record)
        return [json.loads(best[k][1]) for k in sorted(best)]

    def state_digest(self) -> str:
        """What peers that agree share: eligible records with their digests, tombstones and retirements."""
        g = self._guards
        r = [[rec["observation_id"], digest(rec)] for rec in self.eligible_records()]
        t = [x for (x,) in g.execute("SELECT observation_id FROM tombstones ORDER BY observation_id")]
        s = [x for (x,) in g.execute("SELECT source_id FROM retired_sources ORDER BY source_id")]
        return hashlib.sha256(canonical({"r": r, "t": t, "s": s}).encode("utf-8")).hexdigest()

    def tombstone_count(self) -> int:
        return self._guards.execute("SELECT count(*) FROM tombstones").fetchone()[0]

    def retired_count(self) -> int:
        return self._guards.execute("SELECT count(*) FROM retired_sources").fetchone()[0]

    def count_all(self) -> int:
        return sum(self._day(d).execute("SELECT count(*) FROM observations").fetchone()[0] for d in self.existing_days())

    def event_count(self) -> int:
        return sum(self._day(d).execute("SELECT count(*) FROM events").fetchone()[0] for d in self._log_days())

    def live_count(self) -> int:
        """What a rebuilt log would hold: records inside retention, tombstones and retirements."""
        cutoff = self.retention_cutoff()
        held = sum(self._day(d).execute("SELECT count(*) FROM observations WHERE captured_at >= ?", (cutoff,)
                                        ).fetchone()[0] for d in self.existing_days())
        return held + self.tombstone_count() + self.retired_count()

    def pending_count(self) -> int:
        return sum(self._day(d).execute("SELECT count(*) FROM pending_delete").fetchone()[0]
                   for d in self.existing_days())
