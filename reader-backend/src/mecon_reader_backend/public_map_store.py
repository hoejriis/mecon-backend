"""Every read the public map feed makes of the processor's SQLite store (processing/), in one place.

Read-only connections. The feed's rules live in public_map.py; this module only says what the store holds. The
processor keeps every advertisement whose signature verified, one row per packet; the highest `rank` of a key is
the node's current advertisement, and a NULL rank one that never became current (older by the node's clock than
the one held, and first heard within the processor's clock-reset margin).

- `current_adverts`: each node's current advertisement, with when it was first heard;
- `current_advert_hearings`: who heard each current advertisement, per reception, by (source, observer key);
- `passed_over_adverts`: verified advertisements that did not become current, by key, with who heard them, so the
  feed can tell that a node advertised since its current advertisement (a clock that went back, inside the margin);
- `receptions_after`: receptions in capture order with the transmitter, when the packet is a verified
  advertisement that became current, and when that advertisement was first heard; and the path. A TRACE packet's
  path bytes are signal readings, not hop hashes, so a TRACE reception is returned with no path whatever the store
  holds for it.
"""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Iterator

STORE_TIME = "%Y-%m-%dT%H:%M:%S.%fZ"
NO_HASH_PATH_TYPES = frozenset({"TRACE"})  # packet types whose path bytes are not hop hashes

# Every catalogue read is driven from the `adverts_rank` index (public_key, rank) and reaches receptions only by
# `packet_id`, through `receptions_dup`. CROSS JOIN fixes that order: left to the planner, it scanned every reception
# the store holds once per catalogue reload, which grows with history, not with nodes. MAX ignores a NULL rank, so a
# key whose every advertisement was passed over has no current one, as before.
_CURRENT = ("(SELECT public_key, MAX(rank) AS rank FROM adverts GROUP BY public_key) c"
            " CROSS JOIN adverts a ON a.public_key = c.public_key AND a.rank = c.rank")
_PASSED_OVER = ("(SELECT DISTINCT public_key FROM adverts) k"
                " CROSS JOIN adverts a ON a.public_key = k.public_key AND a.rank IS NULL")
CURRENT_ADVERTS_SQL = ("SELECT a.public_key, a.node_type, a.latitude, a.longitude, a.name, a.first_heard_at FROM "
                       + _CURRENT)
CURRENT_HEARINGS_SQL = ("SELECT a.public_key, r.source, r.observer_key, r.received_at FROM " + _CURRENT
                        + " CROSS JOIN receptions r ON r.packet_id = a.packet_id")
PASSED_OVER_SQL = ("SELECT a.public_key, a.first_heard_at, r.source, r.observer_key FROM " + _PASSED_OVER
                   + " CROSS JOIN receptions r ON r.packet_id = a.packet_id")
CATALOGUE_SQL = (CURRENT_ADVERTS_SQL, CURRENT_HEARINGS_SQL, PASSED_OVER_SQL)


def store_time(s: Any) -> datetime | None:
    try:
        return datetime.strptime(s, STORE_TIME).replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None


def connect(path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=5.0)
    conn.execute("PRAGMA query_only = 1")
    return conn


@dataclass(frozen=True)
class AdvertRow:
    key: Any
    node_type: Any
    lat: Any
    lon: Any
    name: Any
    first_heard_at: datetime | None


@dataclass(frozen=True)
class ReceptionRow:
    capture_id: int
    packet_id: str
    source: Any
    observer_key: Any
    received_at: datetime | None
    route_type: Any
    hash_size: Any  # None when the reception carries no hop hashes
    path_hex: Any
    transmitter: str | None  # the node whose verified advertisement, one that became current, this packet is
    advert_first_heard_at: datetime | None


def current_adverts(conn: sqlite3.Connection) -> Iterator[AdvertRow]:
    for key, node_type, lat, lon, name, first in conn.execute(CURRENT_ADVERTS_SQL):
        yield AdvertRow(key, node_type, lat, lon, name, store_time(first))


def current_advert_hearings(conn: sqlite3.Connection) -> Iterator[tuple[Any, Any, Any, datetime | None]]:
    """(key, source, observer key, received at) for each reception of each node's current advertisement."""
    for key, source, observer, at in conn.execute(CURRENT_HEARINGS_SQL):
        yield key, source, observer, store_time(at)


def passed_over_adverts(conn: sqlite3.Connection) -> Iterator[tuple[Any, datetime | None, Any, Any]]:
    """(key, first heard at, source, observer key) for each reception of each advertisement that never became
    current."""
    for key, first, source, observer in conn.execute(PASSED_OVER_SQL):
        yield key, store_time(first), source, observer


def start_mark(conn: sqlite3.Connection, cutoff: datetime, scan: int) -> int:
    """The capture id to read after: past every reception older than `cutoff`, looking back at most `scan` rows."""
    lowest = None
    for capture_id, at in conn.execute(
            "SELECT capture_id, received_at FROM receptions ORDER BY capture_id DESC LIMIT ?", (scan,)):
        t = store_time(at)
        if t is None or t < cutoff:
            return capture_id
        lowest = capture_id
    return 0 if lowest is None else lowest - 1


def receptions_after(conn: sqlite3.Connection, after: int, limit: int) -> list[ReceptionRow]:
    rows = conn.execute(
        "SELECT r.capture_id, r.packet_id, r.source, r.observer_key, r.received_at, r.route_type,"
        " p.hash_size, p.path_hex, a.public_key, a.first_heard_at, k.packet_type"
        " FROM receptions r LEFT JOIN reception_paths p ON p.capture_id = r.capture_id"
        " LEFT JOIN adverts a ON a.packet_id = r.packet_id AND a.rank IS NOT NULL"
        " LEFT JOIN packets k ON k.packet_id = r.packet_id"
        " WHERE r.capture_id > ? ORDER BY r.capture_id LIMIT ?", (after, limit)).fetchall()
    out = []
    for cid, pid, source, observer, at, route, hash_size, path_hex, tx, first, ptype in rows:
        if ptype is None or ptype in NO_HASH_PATH_TYPES:
            hash_size = path_hex = None
        out.append(ReceptionRow(cid, pid, source, observer, store_time(at), route, hash_size, path_hex, tx,
                                store_time(first)))
    return out


__all__ = ["AdvertRow", "CATALOGUE_SQL", "ReceptionRow", "connect", "current_advert_hearings", "current_adverts",
           "passed_over_adverts", "receptions_after", "start_mark", "store_time"]
