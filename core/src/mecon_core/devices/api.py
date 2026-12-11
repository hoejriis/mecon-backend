"""The devices module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (fleets, fleet roles, devices, assignments, their audit log and the two views
  ``devices_v_principals`` and ``devices_v_fleet_principals``, the module's public SQL; and a device's presence). It
  depends on the identity and messaging steps. ``mecon-core check`` reports a fleet with no owner.
- ``routes``: reader-core ``listDevices``, the devices assigned to the caller, scoped in its query.
- ``commands``: the operator commands ``fleet create|grant|remove``, ``device add``, ``assign``, ``unassign`` and
  ``access audit``.
- ``record_device_status``: a ``device_status`` event for a device, for its assignee at the time it is read. Nothing in
  the core produces one yet (that is enrolment's, Issue #16); the tests use it.
- ``DevicesRefused``: what a command raises when the rules refuse it; ``code`` is the reason.
- ``device_record``, ``fleet_exists`` and ``fleet_devices``: a device's fleet and lifecycle, whether a fleet exists,
  and a fleet's devices, read now, for the tokens module's mint, live checks and cascades.
- ``device_facts``: a device's fleet, role, lifecycle, presence, fleet owners and assigned user, read now, for the
  jobs module's ``Authority`` and ``Reach`` ports.
- ``record_presence`` and ``PRESENCE_STALE_S``: a live status the Backend received for a device (contracts/broker/v1,
  "Presence"), and the age after which a device's own status no longer counts it online. The jobs module's broker
  transport records each live status it receives (``[broker]`` in the config); a retained copy is never recorded.
- ``presence``: the last live status held for a device (its broker, its source, its receipt time and whether it
  counts the device online now), for the jobs module's broker transport, which publishes a request only on the broker
  the device was last seen online on.
"""
from __future__ import annotations

import sqlite3

from ..messaging import api as messaging
from ..migrations import ModuleSpec
from . import commands
from .http import routes
from .migrations import STEPS
from .store import (DEVICE_ROLES, FLEET_ROLES, PRESENCE_STALE_S, DevicesRefused, device_exists, device_facts,
                    fleets_without_owner, live_holder, presence, record_presence)
from .store import fleet_exists as _fleet_exists


def check(conn: sqlite3.Connection) -> list[str]:
    """Consistency problems ``mecon-core check`` reports: a fleet with no owner."""
    return [f"fleet {f} has no owner" for f in fleets_without_owner(conn)]


def record_device_status(conn: sqlite3.Connection, device_id: str, now: int) -> int:
    """A ``device_status`` event whose audience is the device, recorded with its assignee now (``holder_id``): an
    account sees it only if it held the device when the event was recorded and still holds it when the log is read,
    nobody else. Runs in the caller's write transaction; returns the event's position."""
    if not device_exists(conn, device_id):
        raise DevicesRefused("not_found")
    held = live_holder(conn, device_id)
    return messaging.append(conn, "device_status", device_id, "device", device_id, now, holder_id=held)


def device_record(conn: sqlite3.Connection, device_id: str) -> tuple[str, str] | None:
    """(fleet id, lifecycle) of the device as the table holds it now, or None when there is no such device."""
    row = conn.execute("SELECT fleet_id, lifecycle FROM devices_devices WHERE device_id = ?", (device_id,)).fetchone()
    return None if row is None else (row[0], row[1])


def fleet_exists(conn: sqlite3.Connection, fleet_id: str) -> bool:
    return _fleet_exists(conn, fleet_id)


def fleet_devices(conn: sqlite3.Connection, fleet_id: str) -> list[str]:
    """The ids of the fleet's devices now, every lifecycle included."""
    return [r[0] for r in conn.execute("SELECT device_id FROM devices_devices WHERE fleet_id = ? ORDER BY device_id",
                                       (fleet_id,))]


MODULE = ModuleSpec("devices", STEPS, depends_on=("identity", "messaging"), check=check)

__all__ = ["MODULE", "routes", "commands", "DevicesRefused", "FLEET_ROLES", "DEVICE_ROLES", "check",
           "record_device_status", "device_record", "fleet_exists", "fleet_devices", "device_facts", "record_presence",
           "PRESENCE_STALE_S", "presence"]
