"""The hold transport: a device held by a connector agent over a WebSocket (contracts/connector-hold/v1, sections 2.5,
3 to 6), as the dispatcher's second transport beside ``broker.BrokerTransport``. Internal to the jobs module.

It speaks to each agent through a ``Socket`` (the core's ``/gateway/ws`` endpoint in service, an in-process fake in the
tests) and to the rest of the Backend through the broker worker's ``Sink``, so an answer that came by a hold reaches the
job store exactly as one that came by a broker.

**One agent per device** (2.5). ``attach`` takes the first socket for a device. A second socket for a device already
held is sent ``refused`` "another agent holds this device" and closed 1008; there is never a takeover. A hold ends only
when its socket closes (``detach``) or its token is revoked (``revoke``: ``refused`` "connector token revoked", then
1008).

**Armed** (3.1). Nothing is sent on a socket until its agent has declared ``iface_relay``; ``route`` names no hold
before that. The device is recorded online (``Sink.presence``, source ``connector``, broker ``hold``) when its hold
is armed, and offline when the hold ends.

**What it sends** (4.1). ``send`` writes one ``iface_req`` whose ``id`` is the request id and whose ``wire`` is the
delivery's stored signed bytes, exactly as the store handed them over: nothing here parses, re-encodes or signs them.
One request is in flight per device: a second is refused ``hold_busy`` until the first is answered or ``REQ_GAP_S`` has
passed (the contract's "about 8 s"), and the caller tries again later. ``transport_accepted`` (``Sink.accepted``) comes
when the frame is queued on the socket; it is never a device result.

**Never again by itself.** A request id sent once is not sent again unless the caller says it is an explicit retry
(``retry``), and then the bytes sent are the ones stored at the first send, never new ones. A hold that closes after a
request was sent and before its answer reports nothing: the device may have run it, so the delivery is left to the
job's own deadline.

**What it reads** (3.3, 4.3). Each upload is answered with one ``iface_ack``. ``iface_result`` is opened by the
``Verifier`` (the device's own signature, as for a broker ``resp``) and handed to the store once, whichever transport
delivered it first; anything that does not verify, a malformed frame, or a hold not armed is acked ``refused: ...``,
and nothing is recorded. ``iface_event`` is acked ``refused: events are not opened yet``: the ``Verifier`` opens no
event (``device_ports``), as on the broker. ``iface_hello`` is the agent's own unsigned read: it proves nothing, so it is
acked ``recorded`` once its ``node_key`` (when it carries one) matches the node key the device proved at its enrolment,
and refused otherwise. It confirms no reboot: the core asks the device for a signed one over the hold (``returns``).

**The token, at every send.** ``attach`` takes ``live``, which asks whether the socket's token still holds. ``send`` asks
it before it writes, not only the socket's periodic recheck: a revoked token gets no request in between. A token that no
longer holds ends the hold (``revoke``); a check that fails sends nothing.

Request bytes, uploads and tokens are never logged.
"""
from __future__ import annotations

import hashlib
import itertools
import json
import logging
import re
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Protocol

from .broker import Sink, _Bounded
from .ports import Clock, Verifier

LOG = logging.getLogger("mecon_core.jobs.hold")
REQ_GAP_S = 8  # the next request goes when the previous is answered or this long after it (contract 4.1, "about 8 s")
MESSAGE_MAX = 8192  # an upload's message, in characters (3.3)
WIRE_MAX = 4096  # a request's wire, in bytes (4.1)
STREAM = re.compile(r"[a-z][a-z_]{0,31}")
HOLD_BROKER = "hold"  # the presence rows' broker name for a device online through its hold
ANOTHER_AGENT = "another agent holds this device"
REVOKED = "connector token revoked"
POLICY_CLOSE = 1008
# Why ``send`` refused, when nothing was queued on the socket. ``already_sent`` is not one: those bytes went out.
HOLD_NEVER_SENT = frozenset(("no_hold", "hold_closed", "hold_busy", "bad_bytes", "token_unchecked"))


class Socket(Protocol):
    """One agent's socket. Both calls are safe from any thread and never block on the network."""

    def send_text(self, text: str) -> bool:
        """Queue one text frame. False when the socket is already closed: nothing was queued."""
        ...

    def close(self, code: int, reason: str) -> None: ...


@dataclass
class _Hold:
    id: str
    device: str
    socket: Socket
    live: Callable[[], bool] | None = None
    armed: bool = False
    inflight: tuple[str, int] | None = None  # (request id, when it was sent)
    seen_hello: bool = field(default=False)


class HoldTransport:
    def __init__(self, verifier: Verifier, clock: Clock, node_key: Callable[[str], str | None],
                 log: logging.Logger = LOG, *, seen: _Bounded | None = None, lock: threading.RLock | None = None) -> None:
        """``seen`` and ``lock`` are the broker transport's, so that an answer is handed to the store once whichever
        transport brought it first; its own without them."""
        self.verifier, self.clock, self.node_key, self.log = verifier, clock, node_key, log
        self.sink: Sink | None = None
        self.lock = threading.RLock() if lock is None else lock
        self.by_device: dict[str, _Hold] = {}
        self.by_id: dict[str, _Hold] = {}
        self.sent = _Bounded()  # request id -> the bytes sent at its first send
        self.seen = _Bounded() if seen is None else seen  # answers handed to the store, by their exact bytes
        self.ids = itertools.count(1)
        self.counts: dict[str, int] = {}

    def count(self, what: str) -> None:
        self.counts[what] = self.counts.get(what, 0) + 1

    # -- sockets -------------------------------------------------------------------------------------------------------

    def attach(self, device: str, socket: Socket, live: Callable[[], bool] | None = None) -> str | None:
        """A socket accepted for ``device`` with a valid token, which ``live`` asks for again at every send. Its hold id, or None when another agent holds the
        device: that socket has then been refused and closed."""
        with self.lock:
            if device in self.by_device:
                taken = True
            else:
                taken = False
                hold = _Hold(f"hold_{next(self.ids)}", device, socket, live)
                self.by_device[device], self.by_id[hold.id] = hold, hold
        if taken:
            self.count("refused_second_agent")
            socket.send_text(json.dumps({"type": "refused", "reason": ANOTHER_AGENT}))
            socket.close(POLICY_CLOSE, "refused")
            return None
        return hold.id

    def arm(self, hold_id: str) -> None:
        """``iface_relay``: the agent carries requests from now on. Idempotent."""
        with self.lock:
            hold = self.by_id.get(hold_id)
            if hold is None or hold.armed:
                return
            hold.armed = True
        if self.sink is not None:
            self.sink.presence(hold.device, True, "connector", HOLD_BROKER)

    def detach(self, hold_id: str) -> None:
        """The socket closed, for any reason. A request sent on it and not answered is left to its job's deadline."""
        with self.lock:
            hold = self.by_id.pop(hold_id, None)
            if hold is None:
                return
            if self.by_device.get(hold.device) is hold:
                del self.by_device[hold.device]
            if hold.inflight is not None:
                self.count("closed_unanswered")
        if hold.armed and self.sink is not None:
            self.sink.presence(hold.device, False, "connector", HOLD_BROKER)

    def revoke(self, hold_id: str) -> None:
        """The hold's token was revoked or its binding ended: refused, closed 1008, and released."""
        with self.lock:
            hold = self.by_id.get(hold_id)
        if hold is None:
            return
        hold.socket.send_text(json.dumps({"type": "refused", "reason": REVOKED}))
        hold.socket.close(POLICY_CLOSE, "revoked")
        self.detach(hold_id)

    # -- the dispatcher's side -----------------------------------------------------------------------------------------

    def holds(self) -> list[str]:
        """The devices held by an armed hold now."""
        with self.lock:
            return [d for d, h in self.by_device.items() if h.armed]

    def armed(self, device: str) -> bool:
        with self.lock:
            hold = self.by_device.get(device)
            return hold is not None and hold.armed

    def route(self, device: str) -> tuple[str | None, str | None]:
        """(the armed hold a request for the device goes to, None) or (None, ``no_hold``), or (None, ``hold_busy``)
        while the request before it is neither answered nor ``REQ_GAP_S`` old."""
        with self.lock:
            hold = self.by_device.get(device)
            if hold is None or not hold.armed:
                return None, "no_hold"
            if self._busy(hold):
                return None, "hold_busy"
            return hold.id, None

    def _busy(self, hold: _Hold) -> bool:
        return hold.inflight is not None and int(self.clock()) - hold.inflight[1] < REQ_GAP_S

    def _token_holds(self, device: str) -> str | None:
        """None when the device's hold may be sent on, else why not. Asked outside the lock: it reads the database."""
        with self.lock:
            hold = self.by_device.get(device)
        if hold is None or not hold.armed:
            return "no_hold"
        if hold.live is None:
            return None
        try:
            ok = hold.live()
        except Exception:  # noqa: BLE001 - not answered: nothing is sent, and a later round asks again
            self.log.exception("hold %s: the token check before a send failed", hold.id,
                               extra={"hold": hold.id, "device": device})
            return "token_unchecked"
        if not ok:
            self.revoke(hold.id)
            return "no_hold"
        return None

    def send(self, device: str, request_id: str, payload: bytes, ack: tuple[str, str], *,
             retry: bool = False, hold_id: str | None = None) -> dict:
        """Write one delivery's bytes as an ``iface_req``, or refuse naming why. ``ack`` is what ``Sink.accepted``
        gets back once the frame is queued on the socket. An explicit retry sends the bytes stored at the first send. With
        ``hold_id`` it goes on that hold or nowhere: a hold that took its place is ``no_hold``."""
        why = self._token_holds(device)
        with self.lock:
            if request_id in self.sent:
                if not retry:
                    return {"outcome": "refused", "reason": "already_sent"}
                payload = self.sent.d[request_id]
            if why is not None:
                return {"outcome": "refused", "reason": why}
            hold = self.by_device.get(device)
            if hold is None or not hold.armed or hold_id not in (None, hold.id):
                return {"outcome": "refused", "reason": "no_hold"}
            try:
                wire = payload.decode("utf-8")
            except UnicodeDecodeError:
                return {"outcome": "refused", "reason": "bad_bytes"}
            if len(payload) > WIRE_MAX or "\r" in wire or "\n" in wire:
                return {"outcome": "refused", "reason": "bad_bytes"}
            if self._busy(hold):
                return {"outcome": "refused", "reason": "hold_busy"}
            frame = json.dumps({"type": "iface_req", "id": request_id, "wire": wire})
            if not hold.socket.send_text(frame):
                return {"outcome": "refused", "reason": "hold_closed"}
            hold.inflight = (request_id, int(self.clock()))
            self.sent.add(request_id, payload)
        if self.sink is not None:
            self.sink.accepted(ack)
        return {"outcome": "relayed", "hold": hold.id}

    # -- uploads -------------------------------------------------------------------------------------------------------

    def upload(self, hold_id: str, frame: dict) -> dict | None:
        """One frame from the agent, already decoded to an object with a string ``type``. The ``iface_ack`` to send
        back, or None for a frame that gets none (``iface_relay``, ``status``, an unknown type)."""
        kind = frame.get("type")
        if kind == "iface_relay":
            self.arm(hold_id)
            return None
        if kind not in ("iface_hello", "iface_result", "iface_event"):
            if kind != "status":
                self.count("unknown_type")
            return None
        ref = frame.get("ref")
        with self.lock:
            hold = self.by_id.get(hold_id)
        if hold is None:
            return None
        if kind == "iface_hello":
            outcome = self._hello(hold, frame)
        elif kind == "iface_event":
            outcome = self._event(frame)
        else:
            outcome = self._result(hold, frame)
        return {"type": "iface_ack", "of": kind, "ref": ref, "outcome": outcome}

    def _hello(self, hold: _Hold, frame: dict) -> str:
        hello = frame.get("hello")
        if not isinstance(hello, dict):
            return self._refuse("refused: not a hello")
        enrolled = self.node_key(hold.device)
        if enrolled is None:
            return self._refuse("refused: no v1 device on record")
        claimed = hello.get("node_key")
        if claimed is not None and (not isinstance(claimed, str) or claimed.lower() != enrolled.lower()):
            return self._refuse("refused: another device")
        hold.seen_hello = True
        return "recorded"

    def _event(self, frame: dict) -> str:
        stream, message = frame.get("stream"), frame.get("message")
        if not (isinstance(stream, str) and STREAM.fullmatch(stream) and stream != "result"):
            return self._refuse("refused: invalid stream")
        if not _message_ok(message):
            return self._refuse("refused: invalid frame")
        return self._refuse("refused: events are not opened yet")

    def _result(self, hold: _Hold, frame: dict) -> str:
        message = frame.get("message")
        if not _message_ok(message):
            return self._refuse("refused: invalid frame")
        if not hold.armed:
            return self._refuse("refused: not relaying")
        payload = message.encode("utf-8")
        result = self.verifier.open(hold.device, payload)
        if not isinstance(result, dict) or result.get("signed_by") != hold.device:
            return self._refuse("refused: unverified")
        key = (hold.device, "resp", None, hashlib.sha256(payload).hexdigest())
        with self.lock:
            if key in self.seen:
                return "duplicate"
            self.seen.add(key)
            if hold.inflight is not None and hold.inflight[0] == result.get("request_id"):
                hold.inflight = None
        try:
            if self.sink is not None:
                self.sink.answer(result)
        except Exception:
            with self.lock:
                self.seen.discard(key)  # not applied: a repeat of it may still be
            raise
        return "recorded"

    def _refuse(self, outcome: str) -> str:
        self.count(outcome)
        return outcome


def _message_ok(message: object) -> bool:
    return isinstance(message, str) and 1 <= len(message) <= MESSAGE_MAX
