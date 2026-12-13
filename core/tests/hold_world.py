"""In-process stand-ins for the hold transport (``mecon_core.jobs.hold``): a socket that records its frames, an agent that
holds one device and answers its requests, and a sink that records what the transport hands the rest of the Backend.

The dispatcher's tests use these in place of a real ``/gateway/ws`` socket: ``HoldWorld.hold(device)`` gives a
``HoldTransport`` an armed hold, ``FakeAgent.answer(...)`` uploads a signed answer, and ``FakeAgent.requests()`` reads
what was written to it. The outcomes and ``Sink`` calls are the real transport's own: only the socket is faked.
"""
from __future__ import annotations

import json

from broker_world import Clock, TestOnlyEnvelopes
from mecon_core.jobs.hold import HoldTransport

NODE_KEY = "ab" * 32


class FakeSocket:
    def __init__(self) -> None:
        self.frames: list[dict] = []
        self.closed: tuple[int, str] | None = None

    def send_text(self, text: str) -> bool:
        if self.closed is not None:
            return False
        self.frames.append(json.loads(text))
        return True

    def close(self, code: int, reason: str) -> None:
        if self.closed is None:
            self.closed = (code, reason)


class RecordingSink:
    """The broker worker's ``Sink``, recording each call."""

    def __init__(self) -> None:
        self.calls: list[tuple] = []

    def presence(self, device: str, online: bool, source: str, broker: str) -> str:
        self.calls.append(("presence", device, online, source, broker))
        return "recorded"

    def presence_of(self, device: str) -> dict | None:
        return None

    def broker_lost(self, broker: str, devices: list[str]) -> None:
        self.calls.append(("broker_lost", broker, tuple(devices)))

    def answer(self, result: dict) -> None:
        self.calls.append(("answer", result))

    def event(self, result: dict) -> None:
        self.calls.append(("event", result))

    def accepted(self, ack: tuple[str, str]) -> None:
        self.calls.append(("accepted", ack))

    def of(self, kind: str) -> list[tuple]:
        return [c for c in self.calls if c[0] == kind]


class FakeAgent:
    """A connector agent holding one device on one socket."""

    def __init__(self, transport: HoldTransport, device: str) -> None:
        self.transport, self.device, self.socket = transport, device, FakeSocket()
        self.hold_id: str | None = None
        self.ref = 0

    def connect(self, *, arm: bool = True) -> str | None:
        self.hold_id = self.transport.attach(self.device, self.socket)
        if self.hold_id is not None and arm:
            self.transport.upload(self.hold_id, {"type": "iface_relay"})
        return self.hold_id

    def upload(self, frame: dict) -> dict | None:
        assert self.hold_id is not None
        self.ref += 1
        return self.transport.upload(self.hold_id, {**frame, "ref": self.ref})

    def answer(self, result: dict, *, key: bytes | None = None) -> dict | None:
        """Upload the device's signed answer (``iface_result``)."""
        signed = TestOnlyEnvelopes.answer(self.device, result) if key is None else \
            TestOnlyEnvelopes.answer(self.device, result, key=key)
        return self.upload({"type": "iface_result", "message": signed.decode()})

    def requests(self) -> list[dict]:
        return [f for f in self.socket.frames if f.get("type") == "iface_req"]

    def close(self) -> None:
        assert self.hold_id is not None
        self.transport.detach(self.hold_id)


class HoldWorld:
    """A hold transport on the test envelopes, a hand-driven clock and a recording sink."""

    def __init__(self, t: int = 1_800_000_000, node_keys: dict[str, str] | None = None) -> None:
        self.clock = Clock(t)
        self.envelopes = TestOnlyEnvelopes()
        keys = node_keys if node_keys is not None else {}
        self.transport = HoldTransport(self.envelopes, self.clock, lambda d: keys.get(d, NODE_KEY))
        self.sink = RecordingSink()
        self.transport.sink = self.sink

    def hold(self, device: str, *, arm: bool = True) -> FakeAgent:
        agent = FakeAgent(self.transport, device)
        agent.connect(arm=arm)
        return agent
