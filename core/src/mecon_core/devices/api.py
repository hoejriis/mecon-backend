"""The devices module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (fleets, fleet roles, devices, assignments, their audit log and the two views
  ``devices_v_principals`` and ``devices_v_fleet_principals``, the module's public SQL). It depends on the identity
  and messaging steps. ``mecon-core check`` reports a fleet with no owner.
- ``commands``: the operator commands ``fleet create|grant|remove``, ``device add``, ``assign``, ``unassign`` and
  ``access audit``.
- ``DevicesRefused``: what a command raises when the rules refuse it; ``code`` is the reason.
"""
from __future__ import annotations

import sqlite3

from ..migrations import ModuleSpec
from . import commands
from .migrations import STEPS
from .store import DEVICE_ROLES, FLEET_ROLES, DevicesRefused, fleets_without_owner


def check(conn: sqlite3.Connection) -> list[str]:
    """Consistency problems ``mecon-core check`` reports: a fleet with no owner."""
    return [f"fleet {f} has no owner" for f in fleets_without_owner(conn)]


MODULE = ModuleSpec("devices", STEPS, depends_on=("identity", "messaging"), check=check)

__all__ = ["MODULE", "commands", "DevicesRefused", "FLEET_ROLES", "DEVICE_ROLES", "check"]
