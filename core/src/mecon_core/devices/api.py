"""The devices module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (fleets, fleet roles, devices, assignments, their audit log and the two views
  ``devices_v_principals`` and ``devices_v_fleet_principals``, the module's public SQL). It depends on the identity
  and messaging steps. ``mecon-core check`` reports a fleet with no owner.
- ``routes``: reader-core ``listDevices``, the devices assigned to the caller, scoped in its query.
- ``commands``: the operator commands ``fleet create|grant|remove``, ``device add``, ``assign``, ``unassign`` and
  ``access audit``.
- ``record_device_status``: a ``device_status`` event for a device, for its assignee at the time it is read. Nothing in
  the core produces one yet (that is enrolment's, Issue #16); the tests use it.
- ``DevicesRefused``: what a command raises when the rules refuse it; ``code`` is the reason.
"""
from __future__ import annotations

import sqlite3

from ..messaging import api as messaging
from ..migrations import ModuleSpec
from . import commands
from .http import routes
from .migrations import STEPS
from .store import DEVICE_ROLES, FLEET_ROLES, DevicesRefused, device_exists, fleets_without_owner, live_holder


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


MODULE = ModuleSpec("devices", STEPS, depends_on=("identity", "messaging"), check=check)

__all__ = ["MODULE", "routes", "commands", "DevicesRefused", "FLEET_ROLES", "DEVICE_ROLES", "check",
           "record_device_status"]
