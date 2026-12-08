"""The processor's own SQLite store (WAL): packets, receptions, outcomes, hourly aggregates and a progress mark.

A batch is one transaction: outcomes, packets, receptions, aggregates and the progress mark commit together, or
none of them do. `receptions.capture_id` is UNIQUE, the contract's idempotence key.
"""

from __future__ import annotations

import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Callable, Iterator

_SCHEMA = """
CREATE TABLE IF NOT EXISTS packets (
    packet_id     TEXT PRIMARY KEY,
    packet_type   TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS receptions (
    capture_id         INTEGER NOT NULL UNIQUE,
    packet_id          TEXT    NOT NULL,
    source             TEXT    NOT NULL,
    observer_key       TEXT,
    received_at        TEXT    NOT NULL,
    device_observed_at INTEGER,
    rssi               REAL,
    snr                REAL,
    hop_count          INTEGER NOT NULL,
    route_type         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS receptions_dup ON receptions (packet_id, source);
-- The retention pass finds what is older than the window by this column, oldest first.
CREATE INDEX IF NOT EXISTS receptions_received ON receptions (received_at);
CREATE INDEX IF NOT EXISTS packets_last_seen ON packets (last_seen_at);
-- Reads by observer, in position order: the Reader backend's observation reads ask for a caller's observers only.
CREATE INDEX IF NOT EXISTS receptions_observer ON receptions (source, observer_key, capture_id);
CREATE TABLE IF NOT EXISTS outcomes (
    capture_id INTEGER PRIMARY KEY,
    outcome    TEXT NOT NULL CHECK (outcome IN ('reception', 'skipped')),
    reason     TEXT,
    CHECK ((outcome = 'skipped') = (reason IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS hours (
    source       TEXT    NOT NULL,
    observer_key TEXT    NOT NULL,
    hour         TEXT    NOT NULL,
    receptions   INTEGER NOT NULL,
    rssi_sum     REAL    NOT NULL,
    rssi_count   INTEGER NOT NULL,
    snr_sum      REAL    NOT NULL,
    snr_count    INTEGER NOT NULL,
    PRIMARY KEY (source, observer_key, hour)
);
-- The projection the anonymous public map feed reads (contracts/public-map/v1). Not part of the processing
-- contract's outcomes: a capture's outcome never depends on it.
-- Every advertisement whose signature verified, one row per distinct advertisement (its packet id, which joins
-- receptions: who heard it, through which source and observer). `rank` orders the node's advertisements that became
-- current, 1, 2, ...; the highest is the node's current advertisement. NULL marks one that never became current:
-- older by the node's clock than the one held when it was first heard, and not a clock reset. It is kept so a
-- replay of it later is recognised as a repeat and changes nothing.
CREATE TABLE IF NOT EXISTS adverts (
    packet_id        TEXT    PRIMARY KEY,
    public_key       TEXT    NOT NULL,
    advert_timestamp INTEGER NOT NULL,
    signature        TEXT    NOT NULL,
    node_type        TEXT,
    latitude         REAL,
    longitude        REAL,
    name             TEXT,
    first_heard_at   TEXT    NOT NULL,
    rank             INTEGER,
    CHECK ((latitude IS NULL) = (longitude IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS adverts_rank ON adverts (public_key, rank);
-- When each source and observer last heard each node advertise (a verified advertisement), so the feed can apply
-- its eligibility rule per source and per receiver. observer_key is '' for a reception that names no observer.
CREATE TABLE IF NOT EXISTS advert_hearings (
    public_key    TEXT NOT NULL,
    source        TEXT NOT NULL,
    observer_key  TEXT NOT NULL,
    last_heard_at TEXT NOT NULL,
    PRIMARY KEY (public_key, source, observer_key)
);
-- The path a reception carried, for relay pulses; only receptions with at least one hop, and never a TRACE packet,
-- whose path bytes are per-hop signal-to-noise values, not hashes.
CREATE TABLE IF NOT EXISTS reception_paths (
    capture_id INTEGER PRIMARY KEY,
    hash_size  INTEGER NOT NULL CHECK (hash_size BETWEEN 1 AND 3),
    path_hex   TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS progress (
    id              INTEGER PRIMARY KEY CHECK (id = 1),
    last_capture_id INTEGER NOT NULL
);
-- What the retention pass has removed: the newest received_at and the highest capture_id of a deleted reception.
-- Only ever raised. The hourly rebuild leaves every hour before the first whole hour after pruned_before alone, and
-- outcomes are removed only up to pruned_capture_id.
CREATE TABLE IF NOT EXISTS retention (
    id                INTEGER PRIMARY KEY CHECK (id = 1),
    pruned_before     TEXT    NOT NULL,
    pruned_capture_id INTEGER NOT NULL
);
"""

RECEPTION_COLUMNS = ("capture_id", "packet_id", "source", "observer_key", "received_at", "device_observed_at",
                     "rssi", "snr", "hop_count", "route_type")
ADVERT_COLUMNS = ("packet_id", "public_key", "advert_timestamp", "signature", "node_type", "latitude", "longitude",
                  "name", "first_heard_at", "rank")
HEARING_COLUMNS = ("public_key", "source", "observer_key", "last_heard_at")
HOUR_COLUMNS = ("source", "observer_key", "hour", "receptions", "rssi_sum", "rssi_count", "snr_sum", "snr_count")


# A node without a real-time clock can come back from a restart with its clock set back, so its next
# advertisements carry older timestamps than the one held. An advertisement first heard more than this long after
# the held one was first heard replaces it even with an older timestamp, so a node that withdraws its position
# after such a reset is withdrawn. One hour is well above how late an older advertisement can still arrive by radio
# (a flood crosses the mesh in seconds to minutes; copies of one advertisement share one row and one first hearing),
# so a delayed older advertisement is not taken for a reset; and it is short enough that a reset node's withdrawal
# is published within the hour.
CLOCK_RESET_MARGIN_S = 3600


def _ms(at: str) -> int:
    return int(datetime.strptime(at, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc).timestamp() * 1000 + 0.5)


def supersedes(timestamp: int, first_heard_at: str, held_timestamp: int, held_first_heard_at: str) -> bool:
    """Whether a verified advertisement replaces the node's current one: a newer timestamp by the node's own
    clock, or (a clock reset) a first hearing more than CLOCK_RESET_MARGIN_S after the current one's. An equal
    or older timestamp heard within the margin keeps the current one."""
    if timestamp > held_timestamp:
        return True
    return _ms(first_heard_at) - _ms(held_first_heard_at) > CLOCK_RESET_MARGIN_S * 1000


def hour_of(received_at: str) -> str:
    return received_at[:13] + ":00:00Z"


# Retention. A reception or packet is older than the window when its `received_at` (the capture's time of arrival,
# stamped by the capture service; never the device's clock) is strictly before now minus the window. A row exactly
# the window old is kept. Timestamps are fixed-width UTC strings with milliseconds, so text order is time order.
PRUNE_BATCH = 5000  # at most this many receptions (or packets, or outcomes) are deleted per transaction
MIN_RETENTION_DAYS = 1


def cutoff_of(now: float, days: int) -> str:
    """The retention cutoff: `days` before `now` (epoch seconds), as a received_at string."""
    if not (isinstance(days, int) and not isinstance(days, bool) and days >= MIN_RETENTION_DAYS):
        raise ValueError(f"the retention window must be at least {MIN_RETENTION_DAYS} day")
    ms = int(now * 1000) - days * 86_400_000
    return datetime.fromtimestamp(ms // 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + f".{ms % 1000:03d}Z"


def first_whole_hour(at: str) -> str:
    """`at` rounded up to a whole UTC hour (itself when it is one)."""
    ms = _ms(at)
    ms = -(-ms // 3_600_000) * 3_600_000
    return datetime.fromtimestamp(ms // 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:00:00Z")


class Batch:
    """The writes of one batch, inside its transaction."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self._c = conn

    def has_outcome(self, capture_id: int) -> bool:
        return self._c.execute("SELECT 1 FROM outcomes WHERE capture_id = ?", (capture_id,)).fetchone() is not None

    def add_outcome(self, capture_id: int, outcome: str, reason: str | None = None) -> None:
        self._c.execute("INSERT INTO outcomes (capture_id, outcome, reason) VALUES (?, ?, ?)",
                        (capture_id, outcome, reason))

    def see_packet(self, packet_id: str, packet_type: str, received_at: str) -> None:
        """First sight sets first_seen_at; a later sight raises last_seen_at, never lowers it."""
        cur = self._c.execute("INSERT OR IGNORE INTO packets (packet_id, packet_type, first_seen_at, last_seen_at)"
                              " VALUES (?, ?, ?, ?)", (packet_id, packet_type, received_at, received_at))
        if cur.rowcount == 0:
            self._c.execute("UPDATE packets SET last_seen_at = ? WHERE packet_id = ? AND last_seen_at < ?",
                            (received_at, packet_id, received_at))

    def has_duplicate(self, r: dict[str, Any]) -> bool:
        """An earlier reception of the same packet, source and observer with the same device time, rssi and snr
        (null equals null)."""
        return self._c.execute(
            "SELECT 1 FROM receptions WHERE packet_id = ? AND source = ? AND observer_key IS ?"
            " AND device_observed_at IS ? AND rssi IS ? AND snr IS ? LIMIT 1",
            (r["packet_id"], r["source"], r["observer_key"], r["device_observed_at"], r["rssi"], r["snr"]),
        ).fetchone() is not None

    def add_reception(self, r: dict[str, Any]) -> None:
        self._c.execute("INSERT INTO receptions (" + ", ".join(RECEPTION_COLUMNS) + ") VALUES (?,?,?,?,?,?,?,?,?,?)",
                        tuple(r[k] for k in RECEPTION_COLUMNS))
        if r["observer_key"] is None:
            return  # a reception with no observer is not folded
        self._c.execute(
            "INSERT INTO hours (source, observer_key, hour, receptions, rssi_sum, rssi_count, snr_sum, snr_count)"
            " VALUES (?, ?, ?, 1, ?, ?, ?, ?)"
            " ON CONFLICT (source, observer_key, hour) DO UPDATE SET receptions = receptions + 1,"
            " rssi_sum = rssi_sum + excluded.rssi_sum, rssi_count = rssi_count + excluded.rssi_count,"
            " snr_sum = snr_sum + excluded.snr_sum, snr_count = snr_count + excluded.snr_count",
            (r["source"], r["observer_key"], hour_of(r["received_at"]),
             r["rssi"] if r["rssi"] is not None else 0.0, int(r["rssi"] is not None),
             r["snr"] if r["snr"] is not None else 0.0, int(r["snr"] is not None)))

    def is_reception(self, capture_id: int) -> bool:
        return self._c.execute("SELECT 1 FROM outcomes WHERE capture_id = ? AND outcome = 'reception'",
                               (capture_id,)).fetchone() is not None

    def add_advert(self, a: Any, packet_id: str, source: str, observer: str | None, received_at: str) -> None:
        """Record a hearing of a verified advertisement by source and observer. The first hearing of an
        advertisement stores it, as the node's current one when it supersedes the current one (adverts.supersedes);
        a later hearing of the same advertisement (the same packet id) changes no advertisement, whenever it comes,
        so a replay never brings an old one back. Applying the same reception twice changes nothing."""
        self._c.execute(
            "INSERT INTO advert_hearings (public_key, source, observer_key, last_heard_at) VALUES (?, ?, ?, ?)"
            " ON CONFLICT (public_key, source, observer_key)"
            " DO UPDATE SET last_heard_at = MAX(last_heard_at, excluded.last_heard_at)",
            (a.public_key, source, observer or "", received_at))
        if self._c.execute("SELECT 1 FROM adverts WHERE packet_id = ?", (packet_id,)).fetchone() is not None:
            return
        held = self._c.execute(
            "SELECT advert_timestamp, first_heard_at, rank FROM adverts WHERE public_key = ? AND rank IS NOT NULL"
            " ORDER BY rank DESC LIMIT 1", (a.public_key,)).fetchone()
        if held is None:
            rank = 1
        elif supersedes(a.advert_timestamp, received_at, held[0], held[1]):
            rank = held[2] + 1
        else:
            rank = None
        self._c.execute(
            "INSERT INTO adverts (" + ", ".join(ADVERT_COLUMNS) + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (packet_id, a.public_key, a.advert_timestamp, a.signature, a.node_type, a.latitude, a.longitude, a.name,
             received_at, rank))

    def add_path(self, capture_id: int, hash_size: int, path: bytes) -> None:
        self._c.execute("INSERT INTO reception_paths (capture_id, hash_size, path_hex) VALUES (?, ?, ?)",
                        (capture_id, hash_size, path.hex().upper()))

    def prune_receptions(self, cutoff: str, limit: int) -> tuple[int, int]:
        """Delete up to `limit` receptions older than the cutoff, oldest first, with their paths and outcomes, and
        raise the retention marks. Returns how many receptions and how many outcomes went."""
        rows = self._c.execute("SELECT capture_id, received_at FROM receptions INDEXED BY receptions_received"
                               " WHERE received_at < ? ORDER BY received_at LIMIT ?", (cutoff, limit)).fetchall()
        if not rows:
            return 0, 0
        ids = [(r[0],) for r in rows]
        self._c.executemany("DELETE FROM reception_paths WHERE capture_id = ?", ids)
        outcomes = self._c.executemany("DELETE FROM outcomes WHERE capture_id = ?", ids).rowcount
        self._c.executemany("DELETE FROM receptions WHERE capture_id = ?", ids)
        self._c.execute(
            "INSERT INTO retention (id, pruned_before, pruned_capture_id) VALUES (1, ?, ?)"
            " ON CONFLICT (id) DO UPDATE SET pruned_before = MAX(pruned_before, excluded.pruned_before),"
            " pruned_capture_id = MAX(pruned_capture_id, excluded.pruned_capture_id)",
            (rows[-1][1], max(r[0] for r in rows)))
        return len(rows), outcomes

    def prune_packets(self, cutoff: str, limit: int) -> int:
        """Delete up to `limit` packets last seen before the cutoff that no reception inside the window refers to."""
        ids = self._c.execute(
            "SELECT packet_id FROM packets INDEXED BY packets_last_seen WHERE last_seen_at < ?"
            " AND NOT EXISTS (SELECT 1 FROM receptions r WHERE r.packet_id = packets.packet_id AND r.received_at >= ?)"
            " LIMIT ?", (cutoff, cutoff, limit)).fetchall()
        self._c.executemany("DELETE FROM packets WHERE packet_id = ?", ids)
        return len(ids)

    def prune_outcomes(self, limit: int) -> int:
        """Delete up to `limit` outcomes of captures at or below the highest pruned reception, but never one at or
        above the oldest reception still held (its outcome says it is a reception)."""
        row = self._c.execute("SELECT pruned_capture_id FROM retention WHERE id = 1").fetchone()
        if row is None:
            return 0
        bound = row[0]
        low = self._c.execute("SELECT MIN(capture_id) FROM receptions").fetchone()[0]
        if low is not None:
            bound = min(bound, low - 1)
        ids = self._c.execute("SELECT capture_id FROM outcomes WHERE capture_id <= ? ORDER BY capture_id LIMIT ?",
                              (bound, limit)).fetchall()
        self._c.executemany("DELETE FROM outcomes WHERE capture_id = ?", ids)
        return len(ids)

    def set_progress(self, capture_id: int) -> None:
        self._c.execute("INSERT INTO progress (id, last_capture_id) VALUES (1, ?)"
                        " ON CONFLICT (id) DO UPDATE SET last_capture_id = MAX(last_capture_id, excluded.last_capture_id)",
                        (capture_id,))


def fold_hours(receptions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The hourly aggregate as a fold over receptions in capture order; none for a reception with no observer."""
    acc: dict[tuple[str, str, str], dict[str, Any]] = {}
    for r in receptions:
        if r["observer_key"] is None:
            continue
        key = (r["source"], r["observer_key"], hour_of(r["received_at"]))
        h = acc.setdefault(key, dict(zip(HOUR_COLUMNS, (*key, 0, 0.0, 0, 0.0, 0))))
        h["receptions"] += 1
        if r["rssi"] is not None:
            h["rssi_sum"] += r["rssi"]
            h["rssi_count"] += 1
        if r["snr"] is not None:
            h["snr_sum"] += r["snr"]
            h["snr_count"] += 1
    return [acc[k] for k in sorted(acc)]


class Store:
    def __init__(self, path: str) -> None:
        self.path = path
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(path, isolation_level=None, check_same_thread=False, timeout=5.0)
        # Takes effect only on a file with no tables yet; an existing store keeps its mode until a one-time VACUUM
        # (README, Retention).
        self._conn.execute("PRAGMA auto_vacuum=INCREMENTAL")
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=FULL")
        self._conn.executescript(_SCHEMA)

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    @contextmanager
    def batch(self) -> Iterator[Batch]:
        """One transaction: commits when the block ends, rolls back entirely when it raises."""
        with self._lock:
            self._conn.execute("BEGIN IMMEDIATE")
            try:
                yield Batch(self._conn)
            except BaseException:
                self._conn.execute("ROLLBACK")
                raise
            self._conn.execute("COMMIT")

    def progress(self) -> int:
        with self._lock:
            row = self._conn.execute("SELECT last_capture_id FROM progress WHERE id = 1").fetchone()
        return 0 if row is None else row[0]

    def _rows(self, sql: str, columns: tuple[str, ...]) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(zip(columns, r)) for r in self._conn.execute(sql)]

    def outcomes(self) -> list[dict[str, Any]]:
        rows = self._rows("SELECT capture_id, outcome, reason FROM outcomes ORDER BY capture_id",
                          ("capture_id", "outcome", "reason"))
        return [{k: v for k, v in r.items() if k != "reason" or v is not None} for r in rows]

    def packets(self) -> list[dict[str, Any]]:
        return self._rows("SELECT packet_id, packet_type, first_seen_at, last_seen_at FROM packets ORDER BY packet_id",
                          ("packet_id", "packet_type", "first_seen_at", "last_seen_at"))

    def receptions(self) -> list[dict[str, Any]]:
        return self._rows("SELECT " + ", ".join(RECEPTION_COLUMNS) + " FROM receptions ORDER BY capture_id",
                          RECEPTION_COLUMNS)

    def adverts(self) -> list[dict[str, Any]]:
        """Every stored advertisement, per node in rank order (those that never became current last)."""
        return self._rows("SELECT " + ", ".join(ADVERT_COLUMNS) + " FROM adverts"
                          " ORDER BY public_key, rank IS NULL, rank, first_heard_at, packet_id", ADVERT_COLUMNS)

    def current_adverts(self) -> list[dict[str, Any]]:
        """Each node's current advertisement: its highest rank."""
        return self._rows("SELECT " + ", ".join(ADVERT_COLUMNS) + " FROM adverts a WHERE rank ="
                          " (SELECT MAX(rank) FROM adverts b WHERE b.public_key = a.public_key) ORDER BY public_key",
                          ADVERT_COLUMNS)

    def advert_hearers(self, packet_id: str) -> list[dict[str, Any]]:
        """Who heard one advertisement: the distinct source and observer of its receptions (observer None when the
        reception names none). The feed takes a position only from an advertisement an eligible receiver heard."""
        with self._lock:
            rows = self._conn.execute("SELECT DISTINCT source, observer_key FROM receptions WHERE packet_id = ?"
                                      " ORDER BY source, observer_key", (packet_id,)).fetchall()
        return [{"source": s, "observer_key": o} for s, o in rows]

    def advert_hearings(self) -> list[dict[str, Any]]:
        return self._rows("SELECT " + ", ".join(HEARING_COLUMNS) + " FROM advert_hearings"
                          " ORDER BY public_key, source, observer_key", HEARING_COLUMNS)

    def reception_paths(self) -> list[dict[str, Any]]:
        return self._rows("SELECT * FROM reception_paths ORDER BY capture_id", ("capture_id", "hash_size", "path_hex"))

    def hours(self) -> list[dict[str, Any]]:
        return self._rows("SELECT " + ", ".join(HOUR_COLUMNS) + " FROM hours ORDER BY source, observer_key, hour",
                          HOUR_COLUMNS)

    def computed_hours(self) -> list[dict[str, Any]]:
        """The hourly aggregate recomputed from the receptions alone (not stored)."""
        return fold_hours(self.receptions())

    def rebuild_hours(self) -> list[dict[str, Any]]:
        """Replace the stored aggregate by a fold over the receptions, in one transaction; returns the rows it
        wrote. Once a retention pass has deleted receptions, only the hours from the first whole hour after the
        newest deleted reception are rebuilt: older hours keep their stored aggregate, which the receptions can no
        longer reproduce."""
        with self.batch() as b:
            row = b._c.execute("SELECT pruned_before FROM retention WHERE id = 1").fetchone()
            floor = None if row is None else first_whole_hour(row[0])
            rows = [h for h in self.computed_hours() if floor is None or h["hour"] >= floor]
            if floor is None:
                b._c.execute("DELETE FROM hours")
            else:
                b._c.execute("DELETE FROM hours WHERE hour >= ?", (floor,))
            for h in rows:
                b._c.execute("INSERT INTO hours (" + ", ".join(HOUR_COLUMNS) + ") VALUES (?,?,?,?,?,?,?,?)",
                             tuple(h[k] for k in HOUR_COLUMNS))
        return rows

    # ---- retention ------------------------------------------------------------------------

    def prune(self, cutoff: str, *, batch: int = PRUNE_BATCH, dry_run: bool = False,
              stop: Callable[[], bool] | None = None, fault: Callable[[], None] | None = None) -> dict[str, Any]:
        """Delete what is older than `cutoff` (see cutoff_of), in batches of at most `batch` rows per transaction:
        receptions (with their paths and outcomes) first, then the packets left with no reception in the window,
        then the outcomes below the oldest kept reception. Hourly aggregates, advertisements and hearings are kept.
        Each batch is its own transaction, so a pass that is interrupted (`stop` returns true between batches, or
        any error, or `fault`, a test's injected failure, called after a batch's writes and before its commit)
        leaves a consistent store, and a rerun finishes the work. With `dry_run` nothing is written: the counts are
        what a pass would delete. Returns counts, and `complete` (false when `stop` ended the pass early)."""
        if not (isinstance(batch, int) and 1 <= batch <= PRUNE_BATCH):
            raise ValueError(f"batch must be from 1 to {PRUNE_BATCH}")
        if dry_run:
            return self._prune_plan(cutoff)
        counts: dict[str, Any] = {"receptions": 0, "packets": 0, "outcomes": 0, "complete": True}
        for key, step in (("receptions", lambda b: b.prune_receptions(cutoff, batch)),
                          ("packets", lambda b: (b.prune_packets(cutoff, batch), 0)),
                          ("outcomes", lambda b: (b.prune_outcomes(batch), 0))):
            while True:
                if stop is not None and stop():
                    counts["complete"] = False
                    return counts
                with self.batch() as b:
                    n, extra = step(b)
                    if fault is not None:
                        fault()
                counts[key] += n
                counts["outcomes"] += extra
                if n < batch:
                    break
        return counts

    def _prune_plan(self, cutoff: str) -> dict[str, Any]:
        with self._lock:
            q = self._conn.execute
            receptions = q("SELECT COUNT(*) FROM receptions INDEXED BY receptions_received WHERE received_at < ?",
                            (cutoff,)).fetchone()[0]
            packets = q("SELECT COUNT(*) FROM packets INDEXED BY packets_last_seen WHERE last_seen_at < ?"
                        " AND NOT EXISTS (SELECT 1 FROM receptions r WHERE r.packet_id = packets.packet_id"
                        " AND r.received_at >= ?)", (cutoff, cutoff)).fetchone()[0]
            old_max = q("SELECT MAX(capture_id) FROM receptions WHERE received_at < ?", (cutoff,)).fetchone()[0]
            held = q("SELECT pruned_capture_id FROM retention WHERE id = 1").fetchone()
            marks = [x for x in (old_max, None if held is None else held[0]) if x is not None]
            bound = max(marks) if marks else None
            outcomes = 0
            if bound is not None:
                low = q("SELECT MIN(capture_id) FROM receptions WHERE received_at >= ?", (cutoff,)).fetchone()[0]
                if low is not None:
                    bound = min(bound, low - 1)
                outcomes = q("SELECT COUNT(*) FROM outcomes WHERE capture_id <= ? OR capture_id IN"
                             " (SELECT capture_id FROM receptions WHERE received_at < ?)", (bound, cutoff)).fetchone()[0]
        return {"receptions": receptions, "packets": packets, "outcomes": outcomes, "complete": True}

    def auto_vacuum(self) -> int:
        """0 none, 1 full, 2 incremental. Only 2 lets `incremental_vacuum` give pages back."""
        with self._lock:
            return self._conn.execute("PRAGMA auto_vacuum").fetchone()[0]

    def free_pages(self) -> int:
        with self._lock:
            return self._conn.execute("PRAGMA freelist_count").fetchone()[0]

    def incremental_vacuum(self, pages: int = 2000, stop: Callable[[], bool] | None = None) -> int:
        """Return free pages to the file, `pages` per short write, until none are left (or `stop`). Does nothing
        on a store whose auto_vacuum is not incremental. Returns the pages it freed."""
        freed = 0
        while self.auto_vacuum() == 2 and not (stop is not None and stop()):
            before = self.free_pages()
            if before == 0:
                break
            with self._lock:
                self._conn.execute(f"PRAGMA incremental_vacuum({int(pages)})").fetchall()
            if (gone := before - self.free_pages()) <= 0:
                break
            freed += gone
        return freed
