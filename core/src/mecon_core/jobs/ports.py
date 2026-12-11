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
"""
from __future__ import annotations

import time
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
