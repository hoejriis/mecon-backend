"""The broker worker: the job store's deliverer on the ``direct`` route, and the sink of both its transports (the
broker, and a hold: ``hold.HoldTransport``). Internal to the jobs module.

Every store and presence operation runs through ``write``: in service the core's writer of the file that holds the
jobs and devices tables (one write connection per file), in the tests a plain transaction. The store is opened on that
connection by the first job (``JobStore``: opening it is a boot, so every earlier lease is void).

One round (``step``):
1. the device ids are read again and new devices subscribed (``BrokerTransport.refresh``);
2. the store's ``tick``: expiry and the abandon deadline; then, when it is on and due, the start of the authority
   set's delivery (``authority_delivery``);
3. for each open job, pick the one transport its device can be reached on now (``pick``): claim it, ask the store to
   deliver, and hand each delivery's stored bytes to that transport once the store has committed it. A job whose
   device neither can reach is not delivered at all (nothing is counted); the reason is logged once per change;
4. for each reboot its device acknowledged, a signed ``hello`` request when one is due (``returns``), over the one
   transport that reaches the device then: its answer is the only proof that the device started again.

**One transport per request.** A new request to a device with an armed hold goes over the hold and over nothing else,
also while the hold waits for an earlier answer (``hold_busy``: the job waits too). Any other device is reached over the
broker. A transport that refuses is never followed by the other in the same round. Once a request went out, it is
repeated (after a ``busy``, at most every 60 s) only over the same transport: the broker, or that very hold. The store
keeps which (``jobs_handovers``), so a restart does not forget it. When that transport cannot reach the device the
repeat waits, and the job ends at its abandon deadline; a status read is a request of its own, and goes where a new one goes.

**Through a gateway.** When the device's own link is down (``OFFLINE``; not while its hold is busy or its presence is
unknown) a relayable request goes through a Companion of its fleet that ``pick`` can reach now: the stored bytes in one
signed ``rf.request`` per delivery (``relay``), over the gateway's own hold or broker. The link taking that frame says
nothing about the device: only the gateway's answer does, and the store reads it. The device's answer comes back on the
gateway's ``rf`` stream, which this core does not open yet, so a relayed job is confirmed only by a status read once the
device's own link is back, or ends ``unknown``.

The store runs with ``redeliver_unanswered`` off (``WORKER_SETTINGS``): the broker contract forbids publishing the
same request again by itself, so an unanswered request is never re-sent; it is read with a status read when quiet and
otherwise ends ``unknown`` at the abandon deadline. Only a device's plain ``busy`` (nothing ran) brings the identical
bytes out again, as an explicit retry. A delivery on a route no transport here carries (``reader_bridge``) is not sent
and is logged. A request the signer refuses (``signer.SignerRefused``: an unknown device,
one over the broker's request bound, a sensitive operation with no channel nonce) rolls the delivery back: nothing is
numbered, stored or counted, the reason is logged once per change, and the job ends at its expiry if it never clears.

A handover the transport refused before anything went out (``NEVER_SENT``: the hold ended, or its token no longer holds;
no broker counts the device online any
more, its presence is unknown, the route is not ``direct``, the device has no topic id, or the link refused the publish)
is settled with the store as never transmitted (``handover_refused``): the job stays deliverable, and a
later round hands the identical stored bytes over once a transport reaches the device. A publish that may have
reached a broker (one whose acceptance had not come back when its link dropped), and a frame queued on a hold that
then closed, are never settled so: it stays
uncertain and ends ``unknown`` at the abandon deadline.

A held device is online for as long as its hold is armed: every round records it again when a broker status or a lost
broker said otherwise, and a start ends the sightings a stopped core left on its holds.

The sink side: a live status goes to ``devices.record_presence``; a lost broker ends the sightings on it; a device
answer or event goes to the store, and the Deployment record an answer carries to ``devices.record_authority``; a
broker's acceptance to ``transport_ack``. Nothing here logs a request's bytes (they may carry a write-only argument) or
the broker credential.
"""
from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable
from typing import TypeVar

from ..db import after_commit
from ..devices import api as devices_api
from .authority_delivery import AuthorityDelivery
from .broker import BrokerTransport
from .device_ports import DeviceAuthority, DeviceReach
from .hold import HOLD_BROKER, HOLD_NEVER_SENT, HoldTransport
from .ports import Clock, Signer, wall_clock
from .relay import RELAY
from .routes import ROUTE_DEFAULTS, RouteSettings
from .signer import SignerRefused
from .store import Answer, JobStore, Settings

LOG = logging.getLogger("mecon_core.jobs.worker")
WORKER_NAME = "broker-worker"
WORKER_SETTINGS = Settings(redeliver_unanswered=False)
NEVER_SENT = frozenset(("no_online_broker", "presence_unknown", "route_not_carried", "unknown_device", "link_down")) \
    | HOLD_NEVER_SENT
OFFLINE = frozenset(("no_online_broker", "unknown_device"))  # the device's own link is down: a gateway may carry the job
T = TypeVar("T")
Write = Callable[[Callable[[sqlite3.Connection], T]], T]


class BrokerWorker:
    def __init__(self, write: Write, transport: BrokerTransport, *, signer: Signer, clock: Clock = wall_clock,
                 settings: Settings = WORKER_SETTINGS, routes: RouteSettings = ROUTE_DEFAULTS,
                 name: str = WORKER_NAME, authority: AuthorityDelivery | None = None,
                 log: logging.Logger = LOG, hold: HoldTransport | None = None) -> None:
        self.write, self.transport, self.clock, self.name, self.log = write, transport, clock, name, log
        self.store: JobStore = write(lambda c: JobStore(
            c, clock=clock, authority=DeviceAuthority(c, clock), signer=signer, settings=settings,
            reach=DeviceReach(c, clock), routes=routes))
        self.authority = authority  # starts the authority set's delivery (``[deployment] deliver_updates``); None: off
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

    def pick(self, device: str) -> tuple[str | None, str | None]:
        """(the one transport a new request for the device goes to now, None) or (None, why there is none)."""
        if self.hold is not None:
            held, why = self.hold.route(device)
            if held is not None:
                return self._hold_name(held), None
            if why != "no_hold":
                return None, why
        broker, why = self.transport.route(device)
        return (None, why) if broker is None else ("broker", None)

    def _hold_name(self, hold_id: str) -> str:
        return f"hold:{self.store.boot}:{hold_id}"  # a hold's id is of one start of the core

    def reachable(self, device: str, over: str) -> bool:
        """The transport ``over`` can carry a request to the device now."""
        if over == "broker":
            return self.transport.route(device)[0] is not None
        held = None if self.hold is None else self.hold.route(device)[0]
        return held is not None and over == self._hold_name(held)

    def gateway_links(self, job_id: str) -> dict[str, str]:
        """The gateways that may carry the job's next request and can be reached now, each with its own transport."""
        links = {g: self.pick(g)[0] for g in self._store(lambda s: s.gateways(job_id))}
        return {g: over for g, over in links.items() if over is not None}

    def deliver(self, job_id: str, device: str, over: str, links: dict[str, str]) -> tuple[str, Answer]:
        """Ask the store to deliver over ``over``, or, for a repeat, over the transport its request went out on."""
        a = self._store(lambda s: s.deliver(self.name, job_id, over, links))
        if a.response["outcome"] == "pinned" and self.reachable(device, a.response["transport"]):
            over = a.response["transport"]
            a = self._store(lambda s: s.deliver(self.name, job_id, over))
        return over, a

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
                    self._record(c, d, True, "connector", HOLD_BROKER, now)
        self.write(job)

    def step(self) -> list[dict]:
        """One round. Returns what each handover became (for the tests)."""
        self.transport.refresh()
        self.keep_held_online()
        self._store(lambda s: s.tick())
        if self.authority is not None:
            self.authority.round(self._store, lambda d: self.pick(d)[0] is not None, int(self.clock()))
        out = []
        due = self._store(lambda s: s.open_jobs())
        open_ids = {job_id for job_id, _ in due}
        self.held = {j: why for j, why in self.held.items() if j in open_ids}
        for job_id, device in due:
            over, why = self.pick(device)
            links = self.gateway_links(job_id) if why in OFFLINE else {}
            if links:
                over = RELAY
            if over is None:
                if self.held.get(job_id) != why:
                    self.held[job_id] = why
                    self.log.info("job %s not delivered now: %s", job_id, why, extra={"job": job_id, "device": device})
                continue
            if self._store(lambda s: s.claim(self.name, job_id)).response["outcome"] != "claimed":
                continue
            try:
                over, a = self.deliver(job_id, device, over, links)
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
                out.append(self.hand(over, device, h, retry) if over != RELAY else self.hand_relay(links, device, h))
        for job_id, device in self._store(lambda s: s.hellos_due()):
            over, _ = self.pick(device)
            if over is None:
                continue  # the device is away: it is asked once a transport reaches it
            r = self._store(lambda s: s.ask_hello(job_id)).response
            if r["outcome"] == "asked":
                out.append(self.hand(over, device, r["handover"], False))
            elif r["outcome"] == "not_signed":
                self.log.warning("job %s: its hello request was not signed: %s", job_id, r["reason"],
                                 extra={"job": job_id, "device": device, "reason": r["reason"]})
        return out

    def hand_relay(self, links: dict[str, str], device: str, h: dict) -> dict:
        """Send one delivery's ``rf.request`` to its gateway, once. What its link took is not yet transmitted: only the
        gateway's own answer says so, and the store reads that (``Sink.answer``)."""
        ask = h["relay"]
        args = (ask["gateway"], ask["request_id"], ask["bytes"].encode("utf-8"), (h["job"], h["route_delivery"]))
        over = links[ask["gateway"]]
        if over == "broker":
            r = self.transport.send(*args)
        else:
            r = self.hold.send(*args, hold_id=over.rpartition(":")[2])  # type: ignore[union-attr]
        if r["outcome"] == "refused":
            self.log.warning("job %s: request %s not sent through gateway %s: %s", h["job"], h["request_id"],
                             ask["gateway"], r["reason"],
                             extra={"job": h["job"], "request": h["request_id"], "device": device,
                                    "gateway": ask["gateway"], "reason": r["reason"]})
            self.not_sent(r, h)
        return r

    def not_sent(self, r: dict, h: dict) -> None:
        if r["reason"] in NEVER_SENT and h["kind"] == "attempt":
            self._store(lambda s: s.handover_refused(h["job"], h["target"], h["delivery"]))

    def hand(self, over: str, device: str, h: dict, retry: bool) -> dict:
        route = h.get("route") or {}
        if route.get("kind") != "direct":
            self.log.warning("job %s: request %s went out on route %s, which this transport does not carry",
                             h["job"], h["request_id"], route.get("kind"),
                             extra={"job": h["job"], "request": h["request_id"], "device": device,
                                    "route": route.get("kind")})
            r = {"outcome": "refused", "reason": "route_not_carried"}
        else:
            args = (device, h["request_id"], h["bytes"].encode("utf-8"), (h["job"], h["target"]))
            if over == "broker" or self.hold is None:
                r = self.transport.send(*args, retry=retry)
            else:
                r = self.hold.send(*args, retry=retry, hold_id=over.rpartition(":")[2])
            if r["outcome"] == "refused":
                self.log.warning("job %s: request %s not sent: %s", h["job"], h["request_id"], r["reason"],
                                 extra={"job": h["job"], "request": h["request_id"], "device": device,
                                        "reason": r["reason"]})
        if r["outcome"] == "refused":
            self.not_sent(r, h)
        return r

    # -- the transport's sink -----------------------------------------------------------------------------------------

    def presence(self, device: str, online: bool, source: str, broker: str) -> str:
        now = int(self.clock())

        def job(c: sqlite3.Connection) -> str:
            if online and broker == HOLD_BROKER and (self.hold is None or not self.hold.armed(device)):
                return "ignored"  # the hold ended while this waited for the writer: its offline must stay the last word
            return self._record(c, device, online, source, broker, now)
        try:
            return self.write(job)
        except devices_api.DevicesRefused:
            return "unknown_device"

    def _record(self, c: sqlite3.Connection, device: str, online: bool, source: str, broker: str, now: int) -> str:
        """Record a live status, and log it once committed when it changes whether the device is online. A repeat (every
        300 s from a device) is not logged; nor is a device going silent, which no status tells."""
        before = devices_api.presence(c, device, now)
        outcome = devices_api.record_presence(c, device, online, source, broker, now)
        if outcome == "recorded" and (before is None or before["online"] != online):
            word = "online" if online else "offline"
            after_commit(c, lambda: self.log.info("device %s is %s on broker %s", device, word, broker,
                                                  extra={"device": device, "state": word, "broker": broker}))
        return outcome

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
                    self._record(c, d, False, row["source"], broker, now)
        self.write(job)

    def answer(self, result: dict) -> None:
        """A device's answer, and what it says of the device, in one write: its Deployment record, kept only from an
        answer the job store took (a late or a second one says nothing new), and its return from a reboot."""
        now = int(self.clock())

        def op(s: JobStore) -> None:
            r = s.device_answer(result).response
            if r["outcome"] == "applied" and "deployment" in result:
                devices_api.record_authority(s.conn, result["signed_by"], result["deployment"], now)
            if r["outcome"] == "returned":  # a change of the device that its readers must see as one
                devices_api.bump_revision(s.conn, r["device"], now)
        self._store(op)

    def event(self, result: dict) -> None:
        self._store(lambda s: s.device_event(result))

    def accepted(self, ack: tuple[str, str]) -> None:
        job_id, target = ack
        self._store(lambda s: s.transport_ack(job_id, target))
