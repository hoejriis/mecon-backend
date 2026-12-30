"""The broker worker: the job store's deliverer on the ``direct`` route, and the sink of both its transports (the
broker, and a hold: ``hold.HoldTransport``). Internal to the jobs module.

Every store and presence operation runs through ``write``: in service the core's writer of the file that holds the
jobs and devices tables (one write connection per file), in the tests a plain transaction. The store is opened on that
connection by the first job (``JobStore``: opening it is a boot, so every earlier lease is void).

One round (``step``):
1. the device ids are read again and new devices subscribed (``BrokerTransport.refresh``);
2. the store's ``tick``: expiry and the abandon deadline;
3. for each open job, pick the one transport its device can be reached on now (``pick``): claim it, ask the store to
   deliver, and hand each delivery's stored bytes to that transport once the store has committed it. A job whose
   device neither can reach is not delivered at all (nothing is counted); the reason is logged once per change.

**One transport per delivery.** A device with an armed hold is reached over the hold and over nothing else, also while
the hold waits for an earlier answer (``hold_busy``: the job waits too). Any other device is reached over the broker. The
choice is made once per delivery: a transport that refuses is never followed by the other in the same round, so the
bytes are never on both. The next round chooses again, and only for a handover that was settled as never transmitted
or answered ``busy``.

The store runs with ``redeliver_unanswered`` off (``WORKER_SETTINGS``): the broker contract forbids publishing the
same request again by itself, so an unanswered request is never re-sent; it is read with a status read when quiet and
otherwise ends ``unknown`` at the abandon deadline. Only a device's plain ``busy`` (nothing ran) brings the identical
bytes out again, as an explicit retry. A delivery on a route this transport does not carry (``reader_bridge``,
``lora_relay``) is not sent and is logged. A request the signer refuses (``signer.SignerRefused``: an unknown device,
one over the broker's request bound, a sensitive operation with no channel nonce) rolls the delivery back: nothing is
numbered, stored or counted, the reason is logged once per change, and the job ends at its expiry if it never clears.

A handover the transport refused before anything went out (``NEVER_SENT``: the hold ended, or its token no longer holds; no broker counts the device online any
more, its presence is unknown, the route is not ``direct``, the device has no topic id, or the link refused the publish)
is settled with the store as never transmitted (``handover_refused``): the job stays deliverable, and a
later round hands the identical stored bytes over once a transport reaches the device. A publish that may have
reached a broker (one whose acceptance had not come back when its link dropped), and a frame queued on a hold that
then closed, are never settled so: it stays
uncertain and ends ``unknown`` at the abandon deadline.

A held device is online for as long as its hold is armed: every round records it again when a broker status or a lost
broker said otherwise, and a start ends the sightings a stopped core left on its holds.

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
from .hold import HOLD_BROKER, HOLD_NEVER_SENT, HoldTransport
from .ports import Clock, Signer, wall_clock
from .routes import ROUTE_DEFAULTS, RouteSettings
from .signer import SignerRefused
from .store import Answer, JobStore, Settings

LOG = logging.getLogger("mecon_core.jobs.worker")
WORKER_NAME = "broker-worker"
WORKER_SETTINGS = Settings(redeliver_unanswered=False)
NEVER_SENT = frozenset(("no_online_broker", "presence_unknown", "route_not_carried", "unknown_device", "link_down")) \
    | HOLD_NEVER_SENT
T = TypeVar("T")
Write = Callable[[Callable[[sqlite3.Connection], T]], T]


class BrokerWorker:
    def __init__(self, write: Write, transport: BrokerTransport, *, signer: Signer, clock: Clock = wall_clock,
                 settings: Settings = WORKER_SETTINGS, routes: RouteSettings = ROUTE_DEFAULTS,
                 name: str = WORKER_NAME, log: logging.Logger = LOG, hold: HoldTransport | None = None) -> None:
        self.write, self.transport, self.clock, self.name, self.log = write, transport, clock, name, log
        self.store: JobStore = write(lambda c: JobStore(
            c, clock=clock, authority=DeviceAuthority(c, clock), signer=signer, settings=settings,
            reach=DeviceReach(c, clock), routes=routes))
        self.held: dict[str, str] = {}  # job -> the reason last logged for not delivering it
        self.hold = hold
        transport.sink = self
        if hold is not None:
            hold.sink = self
        self.write(lambda c: devices_api.end_sightings(c, HOLD_BROKER, int(clock())))  # no hold outlives its core

    def _store(self, op: Callable[[JobStore], T]) -> T:
        def job(c: sqlite3.Connection) -> T:
            if c is not self.store.conn:
                raise RuntimeError("the job store runs on the connection it was opened on")
            return op(self.store)
        return self.write(job)

    # -- the deliverer ------------------------------------------------------------------------------------------------

    def pick(self, device: str) -> tuple["BrokerTransport | HoldTransport | None", str | None]:
        """(the one transport a request for the device goes to now, None) or (None, why there is none)."""
        if self.hold is not None:
            held, why = self.hold.route(device)
            if held is not None:
                return self.hold, None
            if why != "no_hold":
                return None, why
        broker, why = self.transport.route(device)
        return (None, why) if broker is None else (self.transport, None)

    def keep_held_online(self) -> None:
        """Record every armed device online that is not: a broker's own status is of another link."""
        devices = [] if self.hold is None else self.hold.holds()
        if not devices:
            return
        now = int(self.clock())

        def job(c: sqlite3.Connection) -> None:
            for d in devices:
                row = devices_api.presence(c, d, now)
                if row is not None and not row["online"] and self.hold.armed(d):  # type: ignore[union-attr]
                    devices_api.record_presence(c, d, True, "connector", HOLD_BROKER, now)
        self.write(job)

    def step(self) -> list[dict]:
        """One round. Returns what each handover became (for the tests)."""
        self.transport.refresh()
        self.keep_held_online()
        self._store(lambda s: s.tick())
        out = []
        due = self._store(lambda s: s.open_jobs())
        open_ids = {job_id for job_id, _ in due}
        self.held = {j: why for j, why in self.held.items() if j in open_ids}
        for job_id, device in due:
            transport, why = self.pick(device)
            if transport is None:
                if self.held.get(job_id) != why:
                    self.held[job_id] = why
                    self.log.info("job %s not delivered now: %s", job_id, why, extra={"job": job_id, "device": device})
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
                    self.log.warning("job %s not delivered: %s", job_id, e,
                                     extra={"job": job_id, "device": device, "reason": e.reason})
                continue
            self.held.pop(job_id, None)
            retry = a.response.get("outcome") == "redelivered"  # only after a plain busy (WORKER_SETTINGS)
            for h in a.deliveries:
                out.append(self.hand(transport, device, h, retry))
        return out

    def hand(self, transport: "BrokerTransport | HoldTransport", device: str, h: dict, retry: bool) -> dict:
        route = h.get("route") or {}
        if route.get("kind") != "direct":
            self.log.warning("job %s: request %s went out on route %s, which this transport does not carry",
                             h["job"], h["request_id"], route.get("kind"),
                             extra={"job": h["job"], "request": h["request_id"], "device": device,
                                    "route": route.get("kind")})
            r = {"outcome": "refused", "reason": "route_not_carried"}
        else:
            r = transport.send(device, h["request_id"], h["bytes"].encode("utf-8"), (h["job"], h["target"]), retry=retry)
            if r["outcome"] == "refused":
                self.log.warning("job %s: request %s not sent: %s", h["job"], h["request_id"], r["reason"],
                                 extra={"job": h["job"], "request": h["request_id"], "device": device,
                                        "reason": r["reason"]})
        if r["outcome"] == "refused" and r["reason"] in NEVER_SENT and h["kind"] == "attempt":
            self._store(lambda s: s.handover_refused(h["job"], h["target"], h["delivery"]))
        return r

    # -- the transport's sink -----------------------------------------------------------------------------------------

    def presence(self, device: str, online: bool, source: str, broker: str) -> str:
        now = int(self.clock())

        def job(c: sqlite3.Connection) -> str:
            if online and broker == HOLD_BROKER and (self.hold is None or not self.hold.armed(device)):
                return "ignored"  # the hold ended while this waited for the writer: its offline must stay the last word
            return devices_api.record_presence(c, device, online, source, broker, now)
        try:
            return self.write(job)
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
