"""The job store's ``Authority`` and ``Reach`` ports filled in from the devices module. Internal to the jobs module.

Every answer is read on the store's own connection, inside the transaction of the operation that asks, so it is the
database's state at that moment: nothing is cached between calls, and a device moved to another fleet, revoked, or
unassigned between two deliveries is seen at the second.

**Authority** (contracts/job-lifecycle/v1, section 8): the three checks, folded into ``allowed``.
- *The caller's right on the device:* the caller is an account that is the device's fleet owner or its assigned user
  now (the devices module's principals view, so only an ``active`` account counts), or the Backend itself
  (``BACKEND``), for its own reads and cancels. A fleet member with no assignment, an Instance Admin who does not own
  the fleet, and any other account have no right.
- *The device's fleet membership:* the right is read through the device's fleet as the table holds it now, so a
  device that left the caller's fleet leaves the caller's reach at once.
- *The blocked flag:* a device whose lifecycle is not ``active`` (``revoked`` or ``lost``) is blocked, for every
  caller, the Backend included.
``role`` is the device's role from its record (any lifecycle), or None for a device the Backend does not know.

**Reach** (contracts/device-dispatch/v1, section 7.2):
- ``fleet``, ``role``: the device's record now.
- ``state``: ``active`` for an active record; ``revoked`` for a ``revoked`` or ``lost`` one. This core has no
  ``contested`` or ``removed`` record: a device that is not in the table is unknown (None).
- ``online``: the devices module's presence rule (its last live status said online, and a device's own status is at
  most ``PRESENCE_STALE_S`` old). Nothing in the core receives a status yet, so until the broker transport records
  one every device is offline.
- ``node_key``: None. The core stores no node key until enrolment does, so no Reader link can prove one and
  ``reader_bridge`` is never eligible.
- ``owners`` (every active fleet owner), ``owner`` (the sole owner, or None when the fleet has several) and
  ``assigned`` (the active assigned user, or None).
- ``sessions``: none. The core has no Reader session linked to a device yet.
- ``gateways``: the other devices of the target's fleet now, in a random order (a given ``shuffle`` in the tests).
  Eligibility is the route rules', checked at each delivery.
"""
from __future__ import annotations

import random
import sqlite3
from collections.abc import Callable

from ..devices import api as devices_api
from .ports import Clock

BACKEND = "backend"  # the Backend's own caller; an account id is ``acc_<hex>`` and never this
RIGHTS = ("fleet_owner", "assigned_user")


class DeviceAuthority:
    def __init__(self, conn: sqlite3.Connection, clock: Clock) -> None:
        self.conn, self.clock = conn, clock

    def role(self, device: str) -> str | None:
        rec = devices_api.device_facts(self.conn, device, int(self.clock()))
        return None if rec is None else rec["role"]

    def allowed(self, caller: str, device: str) -> bool:
        rec = devices_api.device_facts(self.conn, device, int(self.clock()))
        if rec is None or rec["lifecycle"] != "active":
            return False
        if caller == BACKEND:
            return True
        return self.conn.execute(
            "SELECT 1 FROM devices_v_principals WHERE account_id = ? AND device_id = ? AND principal IN (?, ?) "
            "LIMIT 1", (caller, device, *RIGHTS)).fetchone() is not None


class DeviceReach:
    def __init__(self, conn: sqlite3.Connection, clock: Clock,
                 shuffle: Callable[[list], None] | None = None) -> None:
        self.conn, self.clock = conn, clock
        self.shuffle = shuffle if shuffle is not None else random.SystemRandom().shuffle

    def device(self, device: str) -> dict | None:
        rec = devices_api.device_facts(self.conn, device, int(self.clock()))
        if rec is None:
            return None
        owners = rec["owners"]
        return {"fleet": rec["fleet"], "role": rec["role"], "node_key": None,
                "state": "active" if rec["lifecycle"] == "active" else "revoked", "online": rec["online"],
                "owners": list(owners), "owner": owners[0] if len(owners) == 1 else None,
                "assigned": rec["assigned"]}

    def sessions(self) -> list[dict]:
        return []

    def gateways(self, device: str) -> list[str]:
        rec = devices_api.device_record(self.conn, device)
        if rec is None:
            return []
        order = [d for d in devices_api.fleet_devices(self.conn, rec[0]) if d != device]
        self.shuffle(order)
        return order
