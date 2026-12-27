"""The job store's ports: the small seams the rest of the Backend fills in (the persistence and runner ports of
Issue #213 can slot in here). The store reaches the world only through them.

- ``Clock``: UNIX seconds. Tests drive it by hand; nothing in the store reads the wall clock.
- ``Authority``: the three checks of the job lifecycle contract (section 8), asked live on every call: the caller's
  right on the device, the device's fleet membership and its blocked flag, folded into ``allowed``; and the device's
  role, for the catalogue.
- ``Signer``: the signed bytes of one request, an opaque string to the store. The store asks for them once per
  attempt or control and stores them before the first delivery; it never asks again for the same request.
- ``Reach``: the facts of the world a route choice needs (contracts/device-dispatch/v1, section 7.2), asked live
  before every delivery and at every sweep: a device's fleet, role, node key, enrolment state and whether its own link
  is up; the Reader sessions and the node key each one's link proved by its hello; and the gateways to try for a
  target, in the order to try them. ``device_ports`` fills both from the devices module (``api.open_store``); the
  fixture tests fill them from the fixtures.
- ``Verifier`` and ``DeviceIds``: what the broker transport (``broker``) needs besides the ``Signer``: a device-signed
  envelope opened and its signature checked against the device's own key, and the device's own id on the broker
  topics. ``Envelopes`` carries the three together.

**The signer.** ``signer.DeviceSigner`` signs a device request with this manager's Ed25519 key (``[signer]``), bound to
the node key the device proved at its enrolment and to the job number the store passes (the per-device counter in
``jobs_device_numbers``, raised above a ``replay`` refusal's mark). A device's own 16-byte id and its node key are
stored at its enrolment, and ``device_ports`` reads them (``DeviceTopicIds``, and ``DeviceVerifier`` for a ``resp``
envelope's ``usig``). The three are injected (``jobs.service.device_envelopes`` in the running core); the store's
tests use clearly named test stand-ins for the ``Signer``, and the core refuses to start its broker worker without
all three (``jobs.service``).
"""
from __future__ import annotations

import sqlite3
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Protocol


class Clock(Protocol):
    def __call__(self) -> int: ...


class Authority(Protocol):
    def allowed(self, caller: str, device: str) -> bool:
        """The caller has a right on the device, the device is in a fleet the caller can reach, and it is not
        blocked."""
        ...

    def role(self, device: str) -> str | None:
        """The device's role (``companion`` or ``repeater``), or None for a device the Backend does not know."""
        ...


class Signer(Protocol):
    def sign(self, device: str, request_id: str, job_number: int | None, command: dict) -> str: ...


def wall_clock() -> int:
    return int(time.time())


class Reach(Protocol):
    def device(self, device: str) -> dict | None:
        """The device's facts, or None for a device the Backend does not know: ``fleet``, ``role``, ``node_key``,
        ``state`` (``active``, or ``revoked``, ``contested``, ``removed``), ``online`` (its own link, the broker
        connection or the Connector hold, is up), ``owner`` and ``assigned`` (accounts; either may be None), and
        optionally ``owners``, every owner of the device's fleet (when given, it is read in place of ``owner``)."""
        ...

    def sessions(self) -> list[dict]:
        """The Reader sessions: ``session`` (its id), ``account``, ``link_node_key`` (the node key the device on the
        session's local link proved by its hello, or None) and ``online``."""
        ...

    def gateways(self, device: str) -> list[str]:
        """The devices to try as a ``lora_relay`` gateway for ``device``, in the order to try them (a seeded order in
        the tests, a random one in service). Eligibility is checked by the dispatcher, not here."""
        ...


class Verifier(Protocol):
    def open(self, device: str, payload: bytes) -> dict | None:
        """A ``resp`` or ``ev`` envelope as the broker delivered it, opened: the device dispatch result it carries
        (``result.schema.json``), with ``signed_by`` set to ``device`` only when the envelope's signature verifies
        against that device's own key. None for anything that does not verify or does not parse. An event's result
        keeps the envelope's ``epoch`` and ``seq`` when it has them (the broker's duplicate rule reads them)."""
        ...


class DeviceIds(Protocol):
    def topic_ids(self) -> dict[str, str]:
        """The Deployment's devices this Backend serves on the broker, read now: the core's device id to the device's
        own id on the topics (32 lowercase hex digits, contracts/broker/v1)."""
        ...


@dataclass(frozen=True)
class JobProgress:
    """A job after an operation that changed its creator's view, as its producer needs it: who created it, under which
    idempotency key, its op, state and outcome reason, and what the device has said about its current attempt (the
    latest answer's state and what the attempt's dispositions hold of transmission and acknowledgement). ``at`` is the
    operation's clock reading."""
    caller: str
    idempotency_key: str | None
    op: str
    state: str
    reason: str | None
    device_state: str | None
    transmissions: int
    first_transmitted_at: int | None
    acked_at: int | None
    at: int


# Called for each changed job inside the transaction that changed it, so what it writes commits or rolls back with it.
JobObserver = Callable[[sqlite3.Connection, JobProgress], None]


@dataclass(frozen=True)
class Envelopes:
    """The signer of the requests, the verifier of the answers and the device ids: what the broker worker needs."""
    signer: Signer
    verifier: Verifier
    device_ids: DeviceIds
