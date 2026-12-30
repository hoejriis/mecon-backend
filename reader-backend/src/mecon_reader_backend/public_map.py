"""The anonymous public map feed (contracts/public-map/v1): `GET /nodes` and `GET /events` under /api/public/v1.

A Starlette app of its own, separate from the facade: no session, cookie or credential code is on its path. It never
reads `Authorization`, a cookie or any other credential, and never sets a cookie, so every caller gets the anonymous
answer. It reads the processor's SQLite store (processing/) on read-only connections, all through public_map_store.py:
the advertisement projection (each node's current advertisement) and the receptions with their paths.

**The catalogue.** The processor stores only advertisements whose signature verified, and says which is each node's
current one. A node is listed when its current advertisement carried a position and a public type; the position is
not within one degree of (0, 0) on both axes; and a reception of that advertisement came through an eligible
receiver. Eligibility is configuration (`Eligibility`): the source names whose receptions may publish (the sources
the instance's owner operates and the third-party feeds the owner approved), and the receivers, by (source, observer
key), that belong to a fleet the owner does not own. A reception with no observer key (or an empty one) is never
eligible: its fleet cannot be told. A node is left out while an eligible receiver has heard it send a verified
advertisement that did not become current more than 60 s after its current one was first heard: its clock went
back, and the processor keeps the older-clock advertisement from becoming current for up to an hour, so the current
row's position may be one the node has since withdrawn. The name is the advertised name, else the first eight
characters of the key. The catalogue is re-read at most every `catalogue_refresh_s` (15 s), and at once when who is
eligible changes; a node it no longer lists is announced once as `node_revoked`.

**Events.** New receptions are read in capture order. Only eligible receptions count. A packet is published once its
first eligible reception is `SETTLE_S` old: one `advert` pulse when it is a verified advertisement of a listed node
that became current, first heard within the last 45 s (a replay of an older one gives none), with a line to each
eligible observer that is itself a listed node; and one `relay` pulse per repeater its flooded 2- or 3-byte path
names (never a TRACE packet's, whose path bytes are signal readings), with a line between adjacent named hops only.
A hop names a repeater only when its hash is the key prefix of exactly one node in the store, and that node is a
listed repeater. `occurred_at` is the first reception, to the second; `expires_at` is 45 s later. A packet whose
45 s are over before it is published is never published.

**Cursors** are `pmc_` and the base64url of 32 bytes: the issue time (ms since the epoch) and the position in this
process's event log, 8 bytes each, big-endian, then the first 16 bytes of an HMAC-SHA256 over those 16 under a key
made at random when the process starts. A cursor is accepted for 60 s after it was issued; an old, unknown, forged
or re-signed one, one from another process, and one behind what the log still holds are 410 `cursor_expired`.

Every payload is built field by field from the schema; nothing is copied from a stored row.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import hmac
import ipaddress
import logging
import math
import re
import secrets
import sqlite3
import struct
import threading
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from . import public_map_store as store

log = logging.getLogger("mecon_reader_backend.public_map")

PREFIX = "/api/public/v1"
LIFETIME_S = 45  # a transmission's life, and a line ref's reuse window
SETTLE_S = 3  # a packet is published once its first reception is this old
CURSOR_MAX_AGE_MS = 60_000
STALE_MARGIN = timedelta(seconds=60)  # copies of one flood arrive within seconds; re-advertising takes minutes
REVOKED_KEEP_S = 120  # how long a node_revoked event stays readable by cursor
MAX_EVENTS = 200
MAX_HELD = 50_000  # events held in the log; past it the oldest go and older cursors are refused
MAX_PENDING = 20_000
READ_BATCH = 2_000
READ_MAX = 50_000  # receptions read per refresh
START_SCAN = 20_000  # receptions looked back over when the process starts
PUBLIC_TYPES = frozenset({"companion", "repeater", "room", "sensor"})
FLOOD_ROUTES = frozenset({0, 1})  # transport flood and flood; a direct route's path is the route still ahead
API_TIME = "%Y-%m-%dT%H:%M:%SZ"
CURSOR_PREFIX = "pmc_"
_KEY_RE = re.compile(r"[0-9A-F]{64}")
_HEX_RE = re.compile(r"(?:[0-9A-F]{2})*")
NO_STORE = {"Cache-Control": "no-store"}
NODES_CACHE = {"Cache-Control": "public, max-age=30"}


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _api_time(t: datetime) -> str:
    return t.astimezone(timezone.utc).strftime(API_TIME)


def _ms(t: datetime) -> int:
    return int(t.timestamp() * 1000)


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64_strict(s: str) -> bytes | None:
    try:
        return base64.b64decode(s + "=" * (-len(s) % 4), altchars=b"-_", validate=True)
    except (binascii.Error, ValueError):
        return None


_FLEET_KEY_RE = re.compile(r"[0-9A-F]{64}")  # a receiver the core's fleet sets can name


@dataclass(frozen=True)
class Eligibility:
    """Which receptions may publish. `sources`: the source names the instance's owner operates or approved for
    publication. `other_fleet_receivers`: (source, observer key) of receivers in a fleet the owner does not own, as
    the eligibility file names them. `own_fleet_receivers` and `fleeted_receivers`: observer keys, from the core
    (public_map_fleet.py), of the receivers in the owner's own fleets and of the receivers in any fleet; None when no
    core is asked. A receiver in any fleet counts only if it is in one of the owner's; a receiver in no fleet counts; and a
    receiver whose observer key is not a 64 hex digit public key cannot be placed, so it does not count.

    Fleet rules are deny rules: a receiver not named counts. So whatever provides an `Eligibility` must fail
    closed: when it cannot read fleet membership it returns `Eligibility()`, with no sources, never the last set it
    had or a partial one. The feed does the same when the provider raises."""

    sources: frozenset[str] = frozenset()
    other_fleet_receivers: frozenset[tuple[str, str]] = frozenset()
    own_fleet_receivers: frozenset[str] = frozenset()
    fleeted_receivers: frozenset[str] | None = None

    def __post_init__(self) -> None:
        object.__setattr__(self, "sources", frozenset(self.sources))
        object.__setattr__(self, "other_fleet_receivers",
                           frozenset((s, k.upper()) for s, k in self.other_fleet_receivers))
        object.__setattr__(self, "own_fleet_receivers", frozenset(k.upper() for k in self.own_fleet_receivers))
        if self.fleeted_receivers is not None:
            object.__setattr__(self, "fleeted_receivers", frozenset(k.upper() for k in self.fleeted_receivers))

    def admits(self, source: Any, observer_key: Any) -> bool:
        if source not in self.sources:
            return False
        if not isinstance(observer_key, str) or not observer_key:
            return False  # a receiver with no key: its fleet cannot be told
        key = observer_key.upper()
        if (source, key) in self.other_fleet_receivers:
            return False
        if self.fleeted_receivers is not None:
            if not _FLEET_KEY_RE.fullmatch(key):
                return False  # not a public key: the core's sets cannot place it, so it is treated as fleeted
            if key in self.fleeted_receivers:
                return key in self.own_fleet_receivers  # in a fleet: only one of the owner's counts
        return True


@dataclass(frozen=True)
class PublicMapConfig:
    enabled: bool = False  # the off switch, off by default: both operations answer 404 until it is on
    eligibility: Eligibility = field(default_factory=Eligibility)
    rate_limit: int = 120  # requests per client address and window, both operations together
    rate_window_s: int = 60
    max_events: int = MAX_EVENTS
    poll_after_ms: int = 5_000
    catalogue_refresh_s: float = 15.0
    refresh_min_interval_s: float = 1.0
    trusted_proxies: tuple[str, ...] = ()  # addresses or CIDRs whose X-Forwarded-For is believed


@dataclass(frozen=True)
class _Node:
    key: str  # uppercase hex, as stored
    name: str
    type: str
    lat: float
    lon: float
    last_heard: str | None


@dataclass
class _Reception:
    source: str
    observer: str
    route_type: Any
    hash_size: Any
    path_hex: Any


@dataclass
class _Pending:
    packet_id: str
    first: datetime
    transmitter: str | None
    receptions: list[_Reception] = field(default_factory=list)


@dataclass
class _Event:
    seq: int
    body: dict[str, Any]
    expires_at: datetime | None  # transmissions; None for node_revoked
    kept_until: datetime
    node: str = ""  # the event's node and each line's far end, uppercase: what a revocation ends
    targets: list[str] = field(default_factory=list)


class CursorExpired(Exception):
    pass


class PublicMapFeed:
    """The feed's state: the catalogue, the event log, line refs, cursors and the per-address request limit.

    `clock` and `store_path` are injected; `refresh()` is the periodic work (requests run it, at most every
    `refresh_min_interval_s`; tests call it with force=True). `eligibility` is read again at every refresh, and an
    answer that differs from the one the catalogue was read with re-reads the catalogue at once.
    """

    def __init__(self, store_path: str, config: PublicMapConfig | None = None, *,
                 clock: Callable[[], datetime] = utcnow, eligibility: Callable[[], Eligibility] | None = None):
        cfg = config or PublicMapConfig()
        self.store_path = store_path
        self.config = cfg
        self.enabled = cfg.enabled
        self.rate_limit = cfg.rate_limit
        self.rate_window_s = cfg.rate_window_s
        self.max_events = cfg.max_events
        self._clock = clock
        self._eligibility = eligibility or (lambda: cfg.eligibility)
        self._key = secrets.token_bytes(32)
        self._lock = threading.RLock()
        self._listed: dict[str, _Node] = {}
        self._prefixes: dict[str, tuple[int, str]] = {}  # 4 or 6 hex digits -> (how many keys share it, one of them)
        self._catalogue_at: datetime | None = None
        self._catalogue_elig: Eligibility | None = None  # who was eligible when the catalogue was read
        self._last_capture: int | None = None
        self._last_refresh: datetime | None = None
        self._pending: dict[str, _Pending] = {}
        self._published: dict[str, datetime] = {}  # packet id -> its expiry: later receptions are not published again
        self._log: list[_Event] = []
        self._seq = 0
        self._floor = 0  # a cursor before this position is refused: events after it are gone
        self._refs: dict[tuple[str, str], tuple[str, datetime]] = {}
        self._rate: dict[str, tuple[int, int]] = {}
        self._rate_lock = threading.Lock()

    # ---- the store ----

    def refresh(self, force: bool = False) -> None:
        with self._lock:
            now = self._clock()
            if (not force and self._last_refresh is not None
                    and (now - self._last_refresh).total_seconds() < self.config.refresh_min_interval_s):
                return
            self._last_refresh = now
            elig, failed = self._read_eligibility()
            conn = store.connect(self.store_path)
            try:
                if (failed or self._catalogue_at is None or elig != self._catalogue_elig
                        or (now - self._catalogue_at).total_seconds() >= self.config.catalogue_refresh_s):
                    self._reload_catalogue(conn, now, elig)
                self._read_receptions(conn, now, elig)
            finally:
                conn.close()
            self._publish_due(now)
            self._prune(now)

    def _read_eligibility(self) -> tuple[Eligibility, bool]:
        """Who is eligible, failing closed: a provider that raises makes nothing eligible, so everything listed is
        revoked at this refresh and nothing is kept from the last answer."""
        try:
            return self._eligibility(), False
        except Exception as e:  # the provider's own failure, whatever it is
            log.error("public map eligibility unreadable, publishing nothing: %s", type(e).__name__,
                      extra={"error": type(e).__name__})
            return Eligibility(), True

    def _reload_catalogue(self, conn: sqlite3.Connection, now: datetime, elig: Eligibility) -> None:
        heard: dict[str, datetime] = {}
        for key, source, observer, t in store.current_advert_hearings(conn):
            if t is not None and elig.admits(source, observer) and (key not in heard or t > heard[key]):
                heard[key] = t
        later: dict[str, datetime] = {}  # the last first hearing, by an eligible receiver, of one never made current
        for key, first, source, observer in store.passed_over_adverts(conn):
            if first is not None and elig.admits(source, observer) and (key not in later or first > later[key]):
                later[key] = first
        listed: dict[str, _Node] = {}
        prefixes: dict[str, tuple[int, str]] = {}
        for a in store.current_adverts(conn):
            key, lat, lon = a.key, a.lat, a.lon
            if not isinstance(key, str) or not _KEY_RE.fullmatch(key):
                continue
            for n in (4, 6):
                count, _ = prefixes.get(key[:n], (0, key))
                prefixes[key[:n]] = (count + 1, key)
            if lat is None or lon is None:
                continue  # its current advertisement carried no position
            if not (isinstance(lat, (int, float)) and isinstance(lon, (int, float))
                    and math.isfinite(lat) and math.isfinite(lon) and -90 <= lat <= 90 and -180 <= lon <= 180):
                continue
            if abs(lat) < 1 and abs(lon) < 1:
                continue  # a no-fix value, never a place
            if a.node_type not in PUBLIC_TYPES:
                continue
            if key not in heard:
                continue  # no eligible receiver heard this advertisement
            if a.first_heard_at is None or (key in later and later[key] - a.first_heard_at > STALE_MARGIN):
                continue  # advertised since with a clock set back: the current position may be withdrawn
            name = a.name
            shown = name if isinstance(name, str) and name.strip() else key[:8].lower()
            last = heard.get(key)
            listed[key] = _Node(key, shown, a.node_type, float(lat), float(lon),
                                last.strftime("%Y-%m-%dT%H:%M:00Z") if last is not None else None)
        if self._catalogue_at is not None:
            gone = set(self._listed) - set(listed)
            if gone:
                self._end(gone)
            for key in sorted(gone):
                self._append({"kind": "node_revoked", "public_node_id": key.lower()}, None,
                             now + timedelta(seconds=REVOKED_KEEP_S), key)
        self._listed, self._prefixes, self._catalogue_at, self._catalogue_elig = listed, prefixes, now, elig

    def _read_receptions(self, conn: sqlite3.Connection, now: datetime, elig: Eligibility) -> None:
        if self._last_capture is None:
            self._last_capture = store.start_mark(conn, now - timedelta(seconds=LIFETIME_S), START_SCAN)
        read = 0
        while read < READ_MAX:
            rows = store.receptions_after(conn, self._last_capture, READ_BATCH)
            for r in rows:
                self._last_capture = r.capture_id
                t = r.received_at
                if t is None or not elig.admits(r.source, r.observer_key) or r.packet_id in self._published:
                    continue
                p = self._pending.get(r.packet_id)
                if p is None:
                    if len(self._pending) >= MAX_PENDING:
                        self._pending.pop(next(iter(self._pending)))
                    p = self._pending[r.packet_id] = _Pending(r.packet_id, t, None)
                p.first = min(p.first, t)
                if (r.transmitter is not None and r.advert_first_heard_at is not None
                        and (t - r.advert_first_heard_at).total_seconds() <= LIFETIME_S):
                    p.transmitter = r.transmitter  # a fresh advertisement, not a replay of an old one
                p.receptions.append(_Reception(r.source, r.observer_key.upper(), r.route_type, r.hash_size,
                                               r.path_hex))
            read += len(rows)
            if len(rows) < READ_BATCH:
                break

    # ---- publishing ----

    def _publish_due(self, now: datetime) -> None:
        for packet_id, p in list(self._pending.items()):
            if (now - p.first).total_seconds() < SETTLE_S:
                continue
            del self._pending[packet_id]
            occurred = p.first.replace(microsecond=0)
            expires = occurred + timedelta(seconds=LIFETIME_S)
            if expires <= now:
                continue  # its life is over: never replayed
            self._published[packet_id] = expires
            self._emit(p, now, occurred, expires)

    def _line(self, src: str, dst: str, now: datetime) -> dict[str, Any]:
        held = self._refs.get((src, dst))
        if held is None or (now - held[1]).total_seconds() >= LIFETIME_S:
            held = ("l_" + secrets.token_urlsafe(6), now)
            self._refs[(src, dst)] = held
        node = self._listed[dst]
        return {"ref": held[0], "lat": node.lat, "lon": node.lon}

    def _relay(self, hop: str) -> str | None:
        count, key = self._prefixes.get(hop, (0, ""))
        if count != 1:
            return None  # unknown, or a hash more than one node shares
        node = self._listed.get(key)
        return key if node is not None and node.type == "repeater" else None

    def _emit(self, p: _Pending, now: datetime, occurred: datetime, expires: datetime) -> None:
        def transmission(key: str, activity: str, targets: list[str]) -> None:
            body = {"event_id": "e_" + secrets.token_urlsafe(9), "kind": "transmission",
                    "public_node_id": key.lower(), "occurred_at": _api_time(occurred),
                    "expires_at": _api_time(expires), "activity_class": activity,
                    "links": [self._line(key, t, now) for t in targets]}
            self._append(body, expires, expires, key, list(targets))

        tx = p.transmitter
        if tx is not None and tx in self._listed:
            seen: list[str] = []
            for r in p.receptions:
                if r.observer in self._listed and r.observer != tx and r.observer not in seen:
                    seen.append(r.observer)
            transmission(tx, "advert", seen)
        relays: dict[str, list[str]] = {}
        for r in p.receptions:
            if r.route_type not in FLOOD_ROUTES or r.hash_size not in (2, 3):
                continue
            if not isinstance(r.path_hex, str) or not _HEX_RE.fullmatch(r.path_hex):
                continue
            width = 2 * r.hash_size
            hops = [r.path_hex[i:i + width] for i in range(0, len(r.path_hex) - width + 1, width)]
            named = [self._relay(h) for h in hops]
            for i, key in enumerate(named):
                if key is None or key == tx:
                    continue
                targets = relays.setdefault(key, [])
                nxt = named[i + 1] if i + 1 < len(named) else None
                if nxt is not None and nxt != key and nxt != tx and nxt not in targets:
                    targets.append(nxt)
        for key, targets in relays.items():
            transmission(key, "relay", targets)

    def _end(self, gone: set[str]) -> None:
        """A revoked node's pulses and every line to it end at once."""
        kept = []
        for e in self._log:
            if e.expires_at is not None and e.node in gone:
                continue
            if any(t in gone for t in e.targets):
                pairs = [(ln, t) for ln, t in zip(e.body["links"], e.targets) if t not in gone]
                e.body = {**e.body, "links": [ln for ln, _ in pairs]}
                e.targets = [t for _, t in pairs]
            kept.append(e)
        self._log = kept

    def _append(self, body: dict[str, Any], expires: datetime | None, kept_until: datetime, node: str,
                targets: list[str] | None = None) -> None:
        self._seq += 1
        self._log.append(_Event(self._seq, body, expires, kept_until, node, targets or []))
        if len(self._log) > MAX_HELD:
            self._floor = max(self._floor, self._log.pop(0).seq)

    def _prune(self, now: datetime) -> None:
        kept = []
        for e in self._log:
            if e.kept_until > now:
                kept.append(e)
            elif e.expires_at is None:
                self._floor = max(self._floor, e.seq)  # a revocation a lagging cursor has not seen is gone
        self._log = kept
        self._published = {k: t for k, t in self._published.items() if t > now}
        self._refs = {k: v for k, v in self._refs.items() if (now - v[1]).total_seconds() < LIFETIME_S}

    # ---- cursors ----

    def _mac(self, payload: bytes) -> bytes:
        return hmac.new(self._key, b"public-map-cursor\x00" + payload, hashlib.sha256).digest()[:16]

    def _cursor(self, seq: int, now: datetime) -> str:
        payload = struct.pack(">QQ", _ms(now), seq)
        return CURSOR_PREFIX + _b64(payload + self._mac(payload))

    def _open_cursor(self, cursor: str, now: datetime) -> int:
        if not cursor.startswith(CURSOR_PREFIX) or len(cursor) > 256:
            raise CursorExpired
        raw = _b64_strict(cursor[len(CURSOR_PREFIX):])
        if raw is None or len(raw) != 32:
            raise CursorExpired
        payload, tag = raw[:16], raw[16:]
        if not hmac.compare_digest(tag, self._mac(payload)):
            raise CursorExpired
        issued_ms, seq = struct.unpack(">QQ", payload)
        age = _ms(now) - issued_ms
        if age < 0 or age > CURSOR_MAX_AGE_MS:
            raise CursorExpired
        if seq > self._seq or seq < self._floor:
            raise CursorExpired
        return seq

    # ---- the two answers ----

    def nodes(self) -> dict[str, Any]:
        with self._lock:
            now = self._clock()
            listed = sorted(self._listed.values(), key=lambda n: n.key)
        return {"as_of": _api_time(now),
                "nodes": [{"public_node_id": n.key.lower(), "name": n.name, "type": n.type,
                           "location": {"lat": n.lat, "lon": n.lon}, "last_heard": n.last_heard} for n in listed]}

    def events(self, since: str | None) -> dict[str, Any]:
        with self._lock:
            now = self._clock()
            if since is None:
                held = [e for e in self._log if e.expires_at is not None and e.expires_at > now]
            else:
                after = self._open_cursor(since, now)
                held = [e for e in self._log if e.seq > after and (e.expires_at is None or e.expires_at > now)]
            cap = max(1, self.max_events)
            carried = held[:cap]
            mark = carried[-1].seq if len(held) > cap else self._seq
            return {"cursor": self._cursor(mark, now), "events": [_copy_event(e.body) for e in carried],
                    "poll_after_ms": self.config.poll_after_ms}

    # ---- the request limit ----

    def admit(self, address: str) -> int | None:
        """None when the request may go on, else the seconds until this address may ask again."""
        now = self._clock().timestamp()
        window = int(now // self.rate_window_s)
        with self._rate_lock:
            if len(self._rate) > 100_000:
                self._rate = {a: wn for a, wn in self._rate.items() if wn[0] == window}
            w, n = self._rate.get(address, (window, 0))
            if w != window:
                w, n = window, 0
            if n >= self.rate_limit:
                return max(1, math.ceil((w + 1) * self.rate_window_s - now))
            self._rate[address] = (w, n + 1)
            return None


def _copy_event(body: dict[str, Any]) -> dict[str, Any]:
    if body["kind"] == "node_revoked":
        return {"kind": "node_revoked", "public_node_id": body["public_node_id"]}
    return {"event_id": body["event_id"], "kind": "transmission", "public_node_id": body["public_node_id"],
            "occurred_at": body["occurred_at"], "expires_at": body["expires_at"],
            "activity_class": body["activity_class"],
            "links": [{"ref": ln["ref"], "lat": ln["lat"], "lon": ln["lon"]} for ln in body["links"]]}


def _ip(s: str | None):
    try:
        return ipaddress.ip_address(s.strip()) if s else None
    except ValueError:
        return None


def client_address(peer: str | None, forwarded_for: str | None, trusted: tuple) -> str:
    """The client's address: the peer, unless it is a trusted proxy; then X-Forwarded-For read from the right, past
    trusted proxies. A hop that is not an IP literal stops the walk. With no usable peer: 0.0.0.0, one shared limit."""
    addr = _ip(peer)
    if addr is None:
        return "0.0.0.0"
    if not any(addr in net for net in trusted) or not forwarded_for:
        return str(addr)
    for hop in reversed(forwarded_for.split(",")):
        a = _ip(hop)
        if a is None:
            break
        addr = a
        if not any(a in net for net in trusted):
            break
    return str(addr)


def _error(status: int, code: str, message: str, *, retryable: bool = False,
           headers: dict[str, str] | None = None) -> JSONResponse:
    body = {"code": code, "message": message, "request_id": "req_" + secrets.token_urlsafe(12),
            "retryable": retryable}
    return JSONResponse(body, status_code=status, headers={**NO_STORE, **(headers or {})})


def create_public_map_app(feed: PublicMapFeed) -> Starlette:
    """The feed's own app. Nothing here reads a credential or sets a cookie."""
    trusted = tuple(ipaddress.ip_network(n, strict=False) for n in feed.config.trusted_proxies)

    def gate(request: Request) -> JSONResponse | None:
        if not feed.enabled:
            return _error(404, "not_found", "the public feed is off")
        peer = request.client.host if request.client else None
        wait = feed.admit(client_address(peer, request.headers.get("x-forwarded-for"), trusted))
        if wait is not None:
            return _error(429, "throttled", "too many requests from this address", retryable=True,
                          headers={"Retry-After": str(wait)})
        return None

    async def refresh() -> None:
        try:
            await asyncio.to_thread(feed.refresh)
        except sqlite3.Error as e:
            log.warning("public map refresh failed: %s", type(e).__name__, extra={"error": type(e).__name__})

    async def get_nodes(request: Request) -> JSONResponse:
        refused = gate(request)
        if refused is not None:
            return refused
        await refresh()
        return JSONResponse(feed.nodes(), headers=NODES_CACHE)

    async def get_events(request: Request) -> JSONResponse:
        refused = gate(request)
        if refused is not None:
            return refused
        await refresh()
        try:
            body = feed.events(request.query_params.get("since"))
        except CursorExpired:
            return _error(410, "cursor_expired", "fetch the nodes again and poll without a cursor")
        return JSONResponse(body, headers=NO_STORE)

    async def not_found(request: Request, exc: Exception) -> JSONResponse:
        return _error(404, "not_found", "not found")

    async def not_allowed(request: Request, exc: Exception) -> JSONResponse:
        return _error(405, "method_not_allowed", "method not allowed")

    app = Starlette(routes=[Route(PREFIX + "/nodes", get_nodes, methods=["GET"]),
                            Route(PREFIX + "/events", get_events, methods=["GET"])],
                    exception_handlers={404: not_found, 405: not_allowed})
    app.state.feed = feed
    app.state.operations = {"getPublicNodes": ("GET", PREFIX + "/nodes"),
                            "getPublicEvents": ("GET", PREFIX + "/events")}
    return app


if __name__ == "__main__":  # `python -m mecon_reader_backend.public_map`: run the feed (public_map_main.py)
    import sys

    from .public_map_main import main

    sys.exit(main())
