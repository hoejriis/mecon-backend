"""The job store's ports: the small seams the rest of the Backend fills in (the persistence and runner ports of
Issue #213 can slot in here). The store reaches the world only through them.

- ``Clock``: UNIX seconds. Tests drive it by hand; nothing in the store reads the wall clock.
- ``Authority``: the three checks of the job lifecycle contract (section 8), asked live on every call: the caller's
  right on the device, the device's fleet membership and its blocked flag, folded into ``allowed``; and the device's
  role, for the catalogue.
- ``Signer``: the signed bytes of one request, an opaque string to the store. The store asks for them once per
  attempt or control and stores them before the first delivery; it never asks again for the same request.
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
