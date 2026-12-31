"""The broker transport of the ``direct`` route: a Backend attached to one or more MQTT brokers (contracts/broker/v1,
"Topics and ACLs" and "A Backend on more than one broker"). Internal to the jobs module.

It speaks to each broker through a ``Link`` (``mqtt.PahoLink`` in service, an in-process fake in the tests) and to
the rest of the Backend through a ``Sink`` (``worker.BrokerWorker``: the job store and the devices module's presence).

**What it publishes.** A delivery's stored signed bytes on ``mecon/<device_id>/req``, QoS 0, never retained, exactly
as the store handed them over: nothing is parsed, re-encoded or signed here.

**Where a request goes** (rule ``commands``): to exactly one broker, the one the device's latest live online status
came on, and only while that status counts the device online (``devices.presence``: a device's own status for 600 s,
a Connector's until its offline) and the Backend's subscription on that broker has been continuous since the status
arrived. Otherwise it is refused, naming why: ``presence_unknown`` when the device was seen only through a retained
online on an attached broker within the last 600 s (rule ``presence-unknown``), else ``no_online_broker``.

**Never again by itself.** A request id published once is not published again unless the caller says it is an
explicit retry (``retry``: the device answered a plain ``busy``). A publish whose acceptance had not come back when
its broker link dropped is uncertain: it is logged and forgotten, never resent on reconnect or on another broker.

**What it reads.** It subscribes per device id (a Backend login has no wildcard device level) to ``resp``,
``status`` and ``ev/+`` of the Deployment's devices on every attached broker.
- ``status``: a live one is recorded as presence (``Sink.presence``); a retained copy is never a sighting (rule
  ``retained-not-fresh``): a retained online only marks the device ``unknown`` for 600 s on that broker. A late
  offline from a broker the device has left never overrides its online on another; ``devices.record_presence``
  holds that rule. Only the ``online`` member is read; a status naming a ``profile`` is the firmware's own, republished
  every 300 s, and one without is a Connector's (sent on connect and change only).
- ``resp`` and ``ev/<ev>``: opened by the ``Verifier`` (the device's own signature) and handed to the store as a
  device answer or event, each envelope once whichever broker delivered it (an event by device, stream, epoch and seq;
  an answer by its exact bytes). Anything that does not verify, an unknown device, a bad ``ev`` name or a retained
  copy is dropped and counted.
- A link that drops ends every sighting on that broker (``Sink.broker_lost``): offline is inferred there, because
  staleness counts only on a continuous subscription.

**Acceptance.** ``transport_accepted`` is recorded only when the link reports that the broker connection took the
publish (for QoS 0, the client wrote it to the broker's connection); it is never a device result.
"""
from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
from collections import OrderedDict
from typing import Protocol

from .ports import Clock, DeviceIds, Verifier

LOG = logging.getLogger("mecon_core.jobs.broker")
TOPIC_ID = re.compile(r"[0-9a-f]{32}")
EV_NAME = re.compile(r"[A-Za-z0-9_-]{1,32}")
UNKNOWN_FOR_S = 600  # 2 x 300 s from the receipt of a retained online (rule presence-unknown)
SEEN_MAX = 100_000  # envelopes remembered for the duplicate rule, and request ids for the no-resend rule
REQ_QOS = 0
SUB_QOS = 1
SUB_KINDS = ("resp", "status", "ev/+")  # the topics subscribed for each device


class LinkDown(Exception):
    """The link has no live session: nothing was published."""


class Link(Protocol):
    """One broker session. The link calls back ``connected(name)``, ``lost(name)``, ``message(name, topic, payload,
    retained)`` and ``published(name, mid)`` on its transport."""

    def start(self) -> None: ...

    def stop(self) -> None: ...

    def subscribe(self, topic: str, qos: int) -> None: ...

    def publish(self, topic: str, payload: bytes, qos: int, retain: bool) -> int:
        """The message id; raises ``LinkDown`` when nothing could be handed to the session."""
        ...


class Sink(Protocol):
    def presence(self, device: str, online: bool, source: str, broker: str) -> str: ...

    def presence_of(self, device: str) -> dict | None: ...

    def broker_lost(self, broker: str, devices: list[str]) -> None: ...

    def answer(self, result: dict) -> None: ...

    def event(self, result: dict) -> None: ...

    def accepted(self, ack: tuple[str, str]) -> None: ...


class _Bounded:
    """An insertion-ordered set (or map) that forgets its oldest entries past ``SEEN_MAX``."""

    def __init__(self) -> None:
        self.d: OrderedDict = OrderedDict()

    def __contains__(self, k: object) -> bool:
        return k in self.d

    def add(self, k: object, v: object = None) -> None:
        self.d[k] = v
        while len(self.d) > SEEN_MAX:
            self.d.popitem(last=False)

    def discard(self, k: object) -> None:
        self.d.pop(k, None)


class BrokerTransport:
    def __init__(self, links: dict[str, Link], device_ids: DeviceIds, verifier: Verifier, clock: Clock,
                 log: logging.Logger = LOG) -> None:
        self.links, self.device_ids, self.verifier, self.clock, self.log = links, device_ids, verifier, clock, log
        self.sink: Sink | None = None
        self.lock = threading.RLock()
        self.attached: dict[str, int] = {}  # broker -> when its current session (and so its subscriptions) began
        self.topic_of: dict[str, str] = {}  # core device id -> its own id on the topics
        self.device_of: dict[str, str] = {}
        self.subscribed: dict[str, set[str]] = {}  # broker -> devices subscribed in its current session
        self.retained: dict[tuple[str, str], int] = {}  # (device, broker) -> receipt of a retained online
        self.sent = _Bounded()  # request ids published once
        self.inflight: dict[tuple[str, int], tuple[str, tuple[str, str]]] = {}  # (broker, mid) -> (request id, ack)
        self.early: dict[str, set[int]] = {}  # mids the link reported taken before publish returned
        self.seen = _Bounded()
        self.counts: dict[str, int] = {}
        self.unreachable: set[str] = set()  # brokers whose last attempt or session ended
        self.last_attached: dict[str, int] = {}  # broker -> when its last session ended

    def count(self, what: str) -> None:
        self.counts[what] = self.counts.get(what, 0) + 1

    # -- the Deployment's devices --------------------------------------------------------------------------------------

    def refresh(self) -> None:
        """Read the device ids now and subscribe any new device on every attached broker."""
        ids = {}
        for device, topic_id in self.device_ids.topic_ids().items():
            if isinstance(topic_id, str) and TOPIC_ID.fullmatch(topic_id):
                ids[device] = topic_id
            else:
                self.count("bad_device_id")
        with self.lock:
            self.topic_of = ids
            self.device_of = {t: d for d, t in ids.items()}
            brokers = list(self.attached)
        for b in brokers:
            self._subscribe(b)

    def _subscribe(self, broker: str) -> None:
        with self.lock:
            todo = [(d, t) for d, t in self.topic_of.items() if d not in self.subscribed.setdefault(broker, set())]
        for device, t in todo:
            for kind in SUB_KINDS:  # per device: no wildcard device level
                self.links[broker].subscribe(f"mecon/{t}/{kind}", SUB_QOS)
            with self.lock:
                self.subscribed[broker].add(device)

    # -- what the links report -----------------------------------------------------------------------------------------

    def connected(self, broker: str) -> None:
        with self.lock:
            self.attached[broker] = int(self.clock())
            self.unreachable.discard(broker)
            self.subscribed[broker] = set()
            self.early[broker] = set()
        self.log.info("broker %s attached", broker, extra={"broker": broker})
        self._subscribe(broker)

    def lost(self, broker: str) -> None:
        """The session ended. Its subscriptions are gone, so every sighting on it ends; a publish it had not taken yet
        is uncertain and is never sent again."""
        with self.lock:
            if self.attached.pop(broker, None) is not None:
                self.last_attached[broker] = int(self.clock())
            self.unreachable.add(broker)
            self.subscribed.pop(broker, None)
            self.early.pop(broker, None)
            for key in [k for k in self.retained if k[1] == broker]:
                del self.retained[key]
            uncertain = [(k, v) for k, v in self.inflight.items() if k[0] == broker]
            for k, _ in uncertain:
                del self.inflight[k]
            devices = list(self.topic_of)
        for _, (request_id, _ack) in uncertain:
            self.count("uncertain")
            self.log.warning("broker %s dropped before it took request %s: its outcome is uncertain; it is not sent "
                             "again", broker, request_id, extra={"broker": broker, "request": request_id})
        self.log.warning("broker %s lost", broker, extra={"broker": broker})
        if self.sink is not None:
            self.sink.broker_lost(broker, devices)

    def failed(self, broker: str) -> None:
        """An attempt to attach did not succeed; the link tries again."""
        with self.lock:
            if broker not in self.attached:
                self.unreachable.add(broker)

    def published(self, broker: str, mid: int) -> None:
        with self.lock:
            hit = self.inflight.pop((broker, mid), None)
            if hit is None:
                if broker in self.early:
                    self.early[broker].add(mid)
                return
        self.sink.accepted(hit[1])

    def message(self, broker: str, topic: str, payload: bytes, retained: bool) -> str:
        """One message from a broker. Returns what became of it (for the tests and the counts)."""
        parts = topic.split("/")
        with self.lock:
            device = self.device_of.get(parts[1]) if len(parts) >= 3 and parts[0] == "mecon" else None
        if device is None:
            return self.drop("unknown_device")
        kind = parts[2]
        if kind == "status" and len(parts) == 3:
            return self.status(broker, device, payload, retained)
        if kind == "resp" and len(parts) == 3:
            return self.envelope(device, "resp", None, payload, retained)
        if kind == "ev" and len(parts) == 4 and EV_NAME.fullmatch(parts[3]):
            return self.envelope(device, "ev", parts[3], payload, retained)
        return self.drop("bad_topic")

    def drop(self, why: str) -> str:
        self.count(why)
        return why

    def status(self, broker: str, device: str, payload: bytes, retained: bool) -> str:
        try:
            body = json.loads(payload)
        except (ValueError, UnicodeDecodeError):
            return self.drop("bad_status")
        online = body.get("online") if isinstance(body, dict) else None
        if not isinstance(online, bool):
            return self.drop("bad_status")
        if retained:
            # Rule retained-not-fresh: a retained copy carries no age and is handed to every fresh subscriber as if it
            # were new. It is never a sighting; a retained online only makes the device unknown for a while.
            with self.lock:
                if online:
                    self.retained[(device, broker)] = int(self.clock())
                else:
                    self.retained.pop((device, broker), None)
            return "retained"
        with self.lock:
            self.retained.pop((device, broker), None)
        source = "device" if online and "profile" in body else "connector" if online else "device"
        return self.sink.presence(device, online, source, broker)

    def envelope(self, device: str, kind: str, name: str | None, payload: bytes, retained: bool) -> str:
        if retained:
            return self.drop("retained_envelope")
        result = self.verifier.open(device, payload)
        if not isinstance(result, dict) or result.get("signed_by") != device:
            return self.drop("unverified")
        epoch, seq = result.get("epoch"), result.get("seq")
        if kind == "ev" and isinstance(epoch, int) and isinstance(seq, int):
            key = (device, kind, name, epoch, seq)
        else:
            key = (device, kind, name, hashlib.sha256(payload).hexdigest())
        with self.lock:
            if key in self.seen:
                return self.drop("duplicate")
            self.seen.add(key)
        try:
            if kind == "resp":
                self.sink.answer(result)
            else:
                self.sink.event(result)
        except Exception:
            with self.lock:
                self.seen.discard(key)  # not applied: a repeat of it (QoS 1, the other broker) may still be
            raise
        return kind

    # -- sending -------------------------------------------------------------------------------------------------------

    def route(self, device: str) -> tuple[str | None, str | None]:
        """(the one broker a request for the device goes to, None) or (None, why there is none)."""
        with self.lock:
            if device not in self.topic_of:
                return None, "unknown_device"
        row = self.sink.presence_of(device)
        now = int(self.clock())
        with self.lock:
            if row is not None and row["online"]:
                since = self.attached.get(row["broker"])
                if since is not None and row["live_at"] >= since:
                    return row["broker"], None
            unknown = any(d == device and b in self.attached and now - t <= UNKNOWN_FOR_S
                          for (d, b), t in self.retained.items())
        return None, "presence_unknown" if unknown else "no_online_broker"

    def send(self, device: str, request_id: str, payload: bytes, ack: tuple[str, str], *, retry: bool = False) -> dict:
        """Publish one delivery's bytes, or refuse naming why. ``ack`` is what ``Sink.accepted`` gets back when the
        broker connection takes it."""
        with self.lock:
            if request_id in self.sent and not retry:
                return {"outcome": "refused", "reason": "already_published"}
        broker, why = self.route(device)
        if broker is None:
            return {"outcome": "refused", "reason": why}
        with self.lock:
            topic_id = self.topic_of.get(device)
        if topic_id is None:
            return {"outcome": "refused", "reason": "unknown_device"}
        with self.lock:
            self.sent.add(request_id, broker)
        try:
            mid = self.links[broker].publish(f"mecon/{topic_id}/req", payload, qos=REQ_QOS, retain=False)
        except LinkDown:
            with self.lock:
                self.sent.discard(request_id)  # nothing left: a later explicit attempt is safe
            return {"outcome": "refused", "reason": "link_down"}
        with self.lock:
            taken = mid in self.early.get(broker, set())
            if taken:
                self.early[broker].discard(mid)
            else:
                self.inflight[(broker, mid)] = (request_id, ack)
        if taken:
            self.sink.accepted(ack)
        return {"outcome": "published", "broker": broker}

