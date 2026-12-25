"""The broker worker: the job store's deliverer on the ``direct`` route, over a broker or a connector hold, and the
transports' sink. Internal to the jobs module.

Every store and presence operation runs through ``write``: in service the core's writer of the file that holds the
jobs and devices tables (one write connection per file), in the tests a plain transaction. The store is opened on that
connection by the first job (``JobStore``: opening it is a boot, so every earlier lease is void).

One round (``step``):
1. the device ids are read again and new devices subscribed (``BrokerTransport.refresh``);
2. the store's ``tick``: expiry and the abandon deadline;
3. for each open job whose device can be reached now, by its armed hold (``HoldTransport.route``, first) or by a
   broker (``BrokerTransport.route``): claim it, ask the store to deliver, and hand each delivery's stored bytes to
   that transport once the store has committed it. A job whose device neither can reach is not delivered at all
   (nothing is counted); the reason is logged once per change.

**A request signed with a link nonce goes only over that link.** The signer puts the hold's ``channel_nonce`` on a
sensitive request (``HoldTransport.channel_nonce`` is its source), and the device refuses the request on any other
link, or after the link was made again, as ``bad_channel_nonce``. So a delivery whose stored bytes carry a nonce
(``Signer.nonce_of``) is handed to the hold only while the hold's nonce is still that one; otherwise it is refused
``stale_nonce`` (nothing sent) and the job ends at its expiry. It is never published on a broker.

The store runs with ``redeliver_unanswered`` off (``WORKER_SETTINGS``): the broker contract forbids publishing the
same request again by itself, so an unanswered request is never re-sent; it is read with a status read when quiet and
otherwise ends ``unknown`` at the abandon deadline. Only a device's plain ``busy`` (nothing ran) brings the identical
bytes out again, as an explicit retry. A delivery on a route this transport does not carry (``reader_bridge``,
``lora_relay``) is not sent and is logged. A request the signer refuses (``signer.SignerRefused``: an unknown device,
one over the broker's request bound, a sensitive operation with no channel nonce) rolls the delivery back: nothing is
numbered, stored or counted, the reason is logged once per change, and the job ends at its expiry if it never clears.

A handover the transport refused before publishing anything (``NEVER_SENT``: no broker counts the device online any
more, its presence is unknown, the route is not ``direct``, the device has no topic id, the link refused the publish;
or the hold ended, is busy with an earlier request, or no longer carries the request's nonce) is settled with the
store as never transmitted (``handover_refused``): the job stays deliverable, and a later round hands the identical
stored bytes over once a transport reaches the device. A publish that may have
reached a broker (one whose acceptance had not come back when its link dropped) is never settled so: it stays
uncertain and ends ``unknown`` at the abandon deadline.

The sink side: a live status goes to ``devices.record_presence``; a lost broker ends the sightings on it; a device
answer or event goes to the store; a broker's acceptance to ``transport_ack``. Nothing here logs a request's bytes
(they may carry a write-only argument) or the broker credential.
"""
from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable
from typing import TypeVar

from ..devices import api as devices_api
from .broker import BrokerTransport
from .device_ports import DeviceAuthority, DeviceReach
from .hold import HoldTransport
from .ports import Clock, Signer, wall_clock
from .routes import ROUTE_DEFAULTS, RouteSettings
from .signer import SignerRefused
from .store import Answer, JobStore, Settings

LOG = logging.getLogger("mecon_core.jobs.worker")
WORKER_NAME = "broker-worker"
WORKER_SETTINGS = Settings(redeliver_unanswered=False)
NEVER_SENT = frozenset(("no_online_broker", "presence_unknown", "route_not_carried", "unknown_device", "link_down",
                        "no_hold", "hold_closed", "hold_busy", "stale_nonce"))
T = TypeVar("T")
Write = Callable[[Callable[[sqlite3.Connection], T]], T]


class BrokerWorker:
    def __init__(self, write: Write, transport: BrokerTransport, *, signer: Signer, clock: Clock = wall_clock,
                 settings: Settings = WORKER_SETTINGS, routes: RouteSettings = ROUTE_DEFAULTS,
                 name: str = WORKER_NAME, log: logging.Logger = LOG, hold: HoldTransport | None = None) -> None:
        self.write, self.transport, self.clock, self.name, self.log = write, transport, clock, name, log
        self.signer, self.hold = signer, hold
        self.store: JobStore = write(lambda c: JobStore(
            c, clock=clock, authority=DeviceAuthority(c, clock), signer=signer, settings=settings,
            reach=DeviceReach(c, clock), routes=routes))
        self.held: dict[str, str] = {}  # job -> the reason last logged for not delivering it
        transport.sink = self

    def _store(self, op: Callable[[JobStore], T]) -> T:
        def job(c: sqlite3.Connection) -> T:
            if c is not self.store.conn:
                raise RuntimeError("the job store runs on the connection it was opened on")
            return op(self.store)
        return self.write(job)

    # -- the deliverer ------------------------------------------------------------------------------------------------

    def step(self) -> list[dict]:
        """One round. Returns what each handover became (for the tests)."""
        self.transport.refresh()
        self._store(lambda s: s.tick())
        out = []
        due = self._store(lambda s: s.open_jobs())
        open_ids = {job_id for job_id, _ in due}
        self.held = {j: why for j, why in self.held.items() if j in open_ids}
        for job_id, device in due:
            broker, why = self.route(device)
            if broker is None:
                if self.held.get(job_id) != why:
                    self.held[job_id] = why
                    self.log.info("job %s not delivered now: %s", job_id, why)
                continue
            if self._store(lambda s: s.claim(self.name, job_id)).response["outcome"] != "claimed":
                continue
            try:
                a: Answer = self._store(lambda s: s.deliver(self.name, job_id))
            except SignerRefused as e:
                # Nothing was signed, numbered or counted (the operation rolled back); the job stays as it was and
                # ends at its expiry unless the refusal clears (a device enrolled, a nonce wired).
                why = f"not signed: {e.reason}"
                if self.held.get(job_id) != why:
                    self.held[job_id] = why
                    self.log.warning("job %s not delivered: %s", job_id, e)
                continue
            self.held.pop(job_id, None)
            retry = a.response.get("outcome") == "redelivered"  # only after a plain busy (WORKER_SETTINGS)
            for h in a.deliveries:
                out.append(self.hand(device, h, retry))
        return out

    def route(self, device: str) -> tuple[str | None, str | None]:
        """(the hold id or broker name a request for the device goes to now, None), or (None, why there is none)."""
        if self.hold is not None:
            hold_id, _ = self.hold.route(device)
            if hold_id is not None:
                return hold_id, None
        return self.transport.route(device)

    def hand(self, device: str, h: dict, retry: bool) -> dict:
        route = h.get("route") or {}
        if route.get("kind") != "direct":
            self.log.warning("job %s: request %s went out on route %s, which this transport does not carry",
                             h["job"], h["request_id"], route.get("kind"))
            r = {"outcome": "refused", "reason": "route_not_carried"}
        else:
            r = self._send(device, h, retry)
            if r["outcome"] not in ("published", "relayed"):
                self.log.warning("job %s: request %s not sent: %s", h["job"], h["request_id"], r["reason"])
        if r["outcome"] == "refused" and r["reason"] in NEVER_SENT and h["kind"] == "attempt":
            self._store(lambda s: s.handover_refused(h["job"], h["target"], h["delivery"]))
        return r

    def _send(self, device: str, h: dict, retry: bool) -> dict:
        payload, ack = h["bytes"].encode("utf-8"), (h["job"], h["target"])
        nonce = self.signer.nonce_of(h["bytes"])
        held = self.hold is not None and self.hold.route(device)[0] is not None
        if nonce is not None:
            # signed for one link: only its hold, and only while the hold still carries that nonce (never a broker)
            if not held or self.hold.channel_nonce(device) != nonce:  # type: ignore[union-attr]
                return {"outcome": "refused", "reason": "stale_nonce" if held else "no_hold"}
        if held:
            return self.hold.send(device, h["request_id"], payload, ack, retry=retry)  # type: ignore[union-attr]
        return self.transport.send(device, h["request_id"], payload, ack, retry=retry)

    # -- the transports' sink -----------------------------------------------------------------------------------------

    def presence(self, device: str, online: bool, source: str, broker: str) -> str:
        now = int(self.clock())
        try:
            return self.write(lambda c: devices_api.record_presence(c, device, online, source, broker, now))
        except devices_api.DevicesRefused:
            return "unknown_device"

    def presence_of(self, device: str) -> dict | None:
        now = int(self.clock())
        return self.write(lambda c: devices_api.presence(c, device, now))

    def broker_lost(self, broker: str, devices: list[str]) -> None:
        """The Backend's subscription on ``broker`` ended: a device last seen online there is offline now. A device
        online on another broker is not touched."""
        now = int(self.clock())

        def job(c: sqlite3.Connection) -> None:
            for d in devices:
                row = devices_api.presence(c, d, now)
                if row is not None and row["said_online"] and row["broker"] == broker:
                    devices_api.record_presence(c, d, False, row["source"], broker, now)
        self.write(job)

    def answer(self, result: dict) -> None:
        self._store(lambda s: s.device_answer(result))

    def event(self, result: dict) -> None:
        self._store(lambda s: s.device_event(result))

    def accepted(self, ack: tuple[str, str]) -> None:
        job_id, target = ack
        self._store(lambda s: s.transport_ack(job_id, target))
