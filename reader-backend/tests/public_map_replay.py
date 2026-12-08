"""Replays the published public map feed cases (contracts/public-map/v1/cases) against the feed's own app.

The world of worlds.json is written into a temporary processing store (processing/'s own Store, loaded from its
source) as synthetic advertisements and receptions; the feed reads that store and runs on a clock the runner holds.
The runner style is the Reader API replay's (tests/replay.py): the same substitution, captures, header, body,
match and id checks, plus the two expectations this contract adds, `absent` and `spans` (cases/README.md).
"""
from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import pathlib
import secrets
import struct
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any

import httpx

from mecon_reader_backend.public_map import (CURSOR_PREFIX, PREFIX, Eligibility, PublicMapConfig, PublicMapFeed,
                                             create_public_map_app)
from replay import BASE, CaseFailed, Contract, NotApplicable, Replay, _MISSING, pointer

REPO = pathlib.Path(__file__).resolve().parents[2]
_STORE_PY = REPO / "processing" / "src" / "mecon_processing" / "store.py"
_spec = importlib.util.spec_from_file_location("processing_store_for_public_map", _STORE_PY)
processing_store = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(processing_store)

NOW = datetime(2030, 3, 4, 9, 0, 0, tzinfo=timezone.utc)
DEFAULT_ADDRESS = "192.0.2.10"
SESSION_COOKIE = "__Host-mecon_session"
SEED_AGO_S = 600  # the world's own advertisements were heard this long before the case starts

ACTIONS = ("sign-in", "present-bearer", "use-address", "transmit", "transmit-via-path", "advance-clock",
           "withdraw-position", "set-feed", "lower-rate-limit", "lower-response-cap", "forge-cursor")

PUBLIC_MAP = Contract("mecon-public-map", REPO / "contracts" / "public-map" / "v1", ("nodes", "events", "access"),
                      PREFIX, ACTIONS, lambda desc: (None, None, None, {}))


def stamp(t: datetime) -> str:
    return t.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


class PublicMapWorld:
    """A world of worlds.json as rows of a processing store, and the feed over it.

    Every reception carries the world's markers where the store has a column for them: the signal values, a source
    name containing the source marker, the packet hash as the packet id's prefix, and the observer's key. The store
    has no column for a topic, a gateway, a fleet, an observer's name or position, or an operator's label, so the
    feed has nothing of those to copy; the cases still check none of them appears.

    Advertisements go through the store's own `add_advert`, once per reception, as the processor calls it after the
    signature verified (the world's keys are made up, so there is no signature to verify): the store ranks them.
    """

    def __init__(self, desc: dict, tmp: pathlib.Path, *, config: PublicMapConfig | None = None):
        self.desc = desc
        self.now = NOW
        self.markers = desc["markers"]
        self.path = str(tmp / "processing.sqlite")
        self.store = processing_store.Store(self.path)
        self.sources = {s: self.markers["source"] + ("" if s == "owned" else "-" + s.replace("_", "-"))
                        for s in ("owned", "approved_feed", "other_feed")}
        self.nodes: dict[str, dict] = {}
        self.observers: dict[str, tuple[str, str]] = {}  # name -> (source name, observer key)
        self.advertises_position: dict[str, bool] = {}
        self.capture = 0
        self.packets = 0
        self.advert_clock = 1_900_000_000
        for name, n in desc["nodes"].items():
            self.add_node(name, n, seed=False)
        for name, o in desc["observers"].items():
            key = o["key"] if "key" in o else desc["nodes"][o["is_node"]]["key"]
            self.observers[name] = (self.sources[o["source"]], key.upper())
        others = frozenset(self.observers[n] for n, o in desc["observers"].items() if "fleet_owner" in o)
        self.eligibility = Eligibility(sources=frozenset({self.sources["owned"], self.sources["approved_feed"]}),
                                       other_fleet_receivers=others)
        for name in self.nodes:
            self.seed(name)
        self.feed = PublicMapFeed(self.path, config or PublicMapConfig(enabled=True, eligibility=self.eligibility),
                                  clock=lambda: self.now, eligibility=lambda: self.eligibility)
        self.feed.refresh(force=True)
        self.app = create_public_map_app(self.feed)

    # ---- writing the store ----

    def add_node(self, name: str, n: dict, *, seed: bool = True) -> None:
        self.nodes[name] = n
        self.advertises_position[name] = bool(n.get("position", {}).get("advertised"))
        if seed:
            self.seed(name)

    def seed_receiver(self, entry: str) -> tuple[str, str]:
        """A `heard_on` entry: an observer of the world, or a source, heard through a receiver of its own."""
        if entry in self.observers:
            return self.observers[entry]
        source = self.sources[entry]
        return source, hashlib.sha256(f"seed-receiver|{source}".encode()).hexdigest().upper()

    def seed(self, name: str) -> None:
        receivers = [self.seed_receiver(e) for e in self.nodes[name].get("heard_on", [])]
        self.advertise(name, receivers, self.now - timedelta(seconds=SEED_AGO_S))

    def advert(self, name: str) -> SimpleNamespace:
        n = self.nodes[name]
        pos = n.get("position") if self.advertises_position[name] else None
        self.advert_clock += 1
        return SimpleNamespace(public_key=n["key"].upper(), advert_timestamp=self.advert_clock,
                               signature="00" * 64,
                               node_type=n.get("type"), latitude=pos["lat"] if pos else None,
                               longitude=pos["lon"] if pos else None, name=n.get("name"))

    def advertise(self, name: str, receivers: list[tuple[str, str]], at: datetime, *,
                  path: list[str] | None = None, hash_size: int = 1, route_type: int = 1,
                  advert: SimpleNamespace | None = None, packet_id: str | None = None) -> str:
        a = advert or self.advert(name)
        self.packets += 1
        packet_id = packet_id or self.markers["packet_hash"].upper() + f"{self.packets:06d}"
        received_at = stamp(at)
        path_bytes = b"".join(bytes.fromhex(self.nodes[p]["key"])[:hash_size] for p in path or [])
        with self.store.batch() as b:
            if not receivers:  # an advertisement no receiver of the world heard: the projection row only
                b.add_advert(a, packet_id, self.sources["owned"] + "-unheard", None, received_at)
            for source, key in receivers:
                self.capture += 1
                b.see_packet(packet_id, "ADVERT", received_at)
                b.add_reception({"capture_id": self.capture, "packet_id": packet_id, "source": source,
                                 "observer_key": key, "received_at": received_at,
                                 "device_observed_at": int(at.timestamp()),
                                 "rssi": float(self.markers["rssi"]), "snr": float(self.markers["snr"]),
                                 "hop_count": len(path or []), "route_type": route_type})
                b.add_advert(a, packet_id, source, key, received_at)
                if path:
                    b.add_path(self.capture, hash_size, path_bytes)
        return packet_id

    # ---- the world actions ----

    def transmit(self, node: str, heard_by: list[str], ago_s: float, path=None, hash_size: int = 1,
                 **kw: Any) -> None:
        self.advertise(node, [self.observers[o] for o in heard_by], self.now - timedelta(seconds=ago_s),
                       path=path, hash_size=hash_size, **kw)
        self.feed.refresh(force=True)

    def withdraw_position(self, node: str) -> None:
        self.advertises_position[node] = False
        self.advertise(node, [self.seed_receiver(e) for e in self.nodes[node].get("heard_on", [])], self.now)
        self.feed.refresh(force=True)

    def advance(self, seconds: float) -> None:
        self.now += timedelta(seconds=seconds)
        self.feed.refresh(force=True)

    def forge(self, cursor: str, mode: str) -> str:
        raw = base64.urlsafe_b64decode(cursor[len(CURSOR_PREFIX):] + "=" * (-len(cursor) % 4))
        payload, tag = raw[:16], raw[16:]
        issued, seq = struct.unpack(">QQ", payload)
        # Issue time now; when the cursor was issued at this very millisecond (the case's clock has not moved), one
        # millisecond earlier, so the forged cursor is never the issued one.
        fresh = int(self.now.timestamp() * 1000)
        payload = struct.pack(">QQ", fresh if fresh != issued else fresh - 1, seq)
        if mode == "fresh-issue-time-unsigned":
            tag = bytes(len(tag))
        elif mode != "fresh-issue-time-old-signature":
            raise NotApplicable(f"forge-cursor mode {mode}")
        return CURSOR_PREFIX + base64.urlsafe_b64encode(payload + tag).rstrip(b"=").decode()


class PublicMapReplay(Replay):
    def __init__(self, case: dict, tmp: pathlib.Path):
        self.case = case
        self.contract = PUBLIC_MAP
        self.world = PublicMapWorld(PUBLIC_MAP.worlds["worlds"][case["world"]], tmp)
        self.app = self.world.app
        self.captures: dict[str, Any] = {}
        self.clients: dict[str, httpx.AsyncClient] = {}
        self.addresses: dict[str, str] = {}
        self.stream_bound_s = 2.0
        self.log: list[str] = []
        self.operations_seen: set[str] = set()
        self.csrf_tokens: dict[int, str] = {}

    def client(self, name: str | None) -> httpx.AsyncClient:
        def make(address: str) -> httpx.AsyncClient:
            return httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app, client=(address, 50000)),
                                     base_url=BASE)
        if name is None:
            return make(DEFAULT_ADDRESS)
        if name not in self.clients:
            self.clients[name] = make(self.addresses.get(name, DEFAULT_ADDRESS))
        return self.clients[name]

    def act(self, step: dict) -> None:
        name, args = step["action"], self.sub(step.get("args", {}))
        w = self.world
        if name not in self.contract.actions:
            raise NotApplicable(f"action {name} is not mapped for {self.contract.name}")
        if name == "sign-in":
            # A session cookie of the form a signed-in browser holds; this app has no sessions and must ignore it.
            self.client(args["client"]).cookies.set(SESSION_COOKIE, "s_" + secrets.token_urlsafe(32),
                                                    domain="reader.example.test", path="/")
        elif name == "present-bearer":
            # This app issues no tokens: an "issued" one has an agent token's form, the other is plainly made up.
            token = ("mat_" + secrets.token_urlsafe(32)) if args["issued"] else "never-issued-synthetic"
            self.client(args["client"]).headers["Authorization"] = "Bearer " + token
        elif name == "use-address":
            self.addresses[args["client"]] = args["address"]
            old = self.clients.pop(args["client"], None)
            if old is not None:
                raise CaseFailed("use-address after the client's first request is not supported")
        elif name == "transmit":
            w.transmit(args["node"], args["heard_by"], args["ago_s"])
        elif name == "transmit-via-path":
            w.transmit(args["node"], args["heard_by"], args["ago_s"], path=args["path"], hash_size=args["hash_size"])
        elif name == "advance-clock":
            w.advance(args["seconds"])
        elif name == "withdraw-position":
            w.withdraw_position(args["node"])
        elif name == "set-feed":
            w.feed.enabled = bool(args["enabled"])
        elif name == "lower-rate-limit":
            w.feed.rate_limit = int(args["requests"])
        elif name == "lower-response-cap":
            w.feed.max_events = int(args["events"])
        elif name == "forge-cursor":
            self.captures[step["capture"]] = w.forge(args["cursor"], args["mode"])
        if "capture" in step and name != "forge-cursor":
            raise NotApplicable(f"action {name} does not capture")

    def check(self, i: int, op: dict, expect: dict, status: int, headers, raw: bytes) -> Any:
        body = super().check(i, op, expect, status, headers, raw)
        if "absent" in expect:
            self.check_absent(i, body, expect["absent"])
        for s in expect.get("spans") or []:
            self.check_spans(i, body, s)
        return body

    def check_absent(self, i: int, body: Any, absent: dict) -> None:
        keys = {k.lower() for k in absent.get("keys") or []}
        found = sorted(k for k in walk_keys(body) if k.lower() in keys)
        if found:
            self.fail(i, f"absent: keys {found} present")
        text = json.dumps(body, ensure_ascii=False).lower()
        for marker in absent.get("values") or []:
            if str(marker).lower() in text:
                self.fail(i, f"absent: marker {marker!r} present")

    def check_spans(self, i: int, body: Any, s: dict) -> None:
        arr = pointer(body, s["at"])
        if not isinstance(arr, list):
            self.fail(i, f"spans at {s['at']!r}: not an array")
        for item in arr:
            a, b = pointer(item, s["from"]), pointer(item, s["to"])
            if a is _MISSING or b is _MISSING:
                self.fail(i, f"spans: an item lacks {s['from']} or {s['to']}")
            gap = (parse_time(b) - parse_time(a)).total_seconds()
            if gap != s["seconds"]:
                self.fail(i, f"spans: {s['from']} {a} to {s['to']} {b} is {gap}s, expected {s['seconds']}s")


def parse_time(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def walk_keys(node: Any, out: set | None = None) -> set:
    out = set() if out is None else out
    if isinstance(node, dict):
        for k, v in node.items():
            out.add(k)
            walk_keys(v, out)
    elif isinstance(node, list):
        for v in node:
            walk_keys(v, out)
    return out
