"""What the fleet reads (``fleets.reads``: ``listFleets``, ``listFleetAccounts``, ``getCapabilities``) ask of the
devices module's tables. Read only, in the caller's connection; the decisions (who may see what) are the capability
resolver's, not made here: a function that takes an account id asks what that account holds now, and a scope it is
handed is the resolver's own (``access.scope``).
"""
from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass

from ..identity import api as identity_api


def owned_fleets(conn: sqlite3.Connection, account_id: str, within: str | None = None) -> list[tuple]:
    """The fleets ``account_id`` owns now (an enabled account's owner role), as ``(fleet_id, name, device_count,
    owner_count)`` ordered by name and then id; with ``within``, that fleet only (an agent token's fleet)."""
    fleet = " AND fleet_id = ?" if within is not None else ""
    rows = conn.execute(
        "SELECT f.fleet_id, f.name, (SELECT count(*) FROM devices_devices d WHERE d.fleet_id = f.fleet_id AND d.removed_at IS NULL), "
        "(SELECT count(*) FROM devices_v_fleet_principals o WHERE o.fleet_id = f.fleet_id "
        "AND o.principal = 'fleet_owner') FROM devices_fleets f WHERE f.fleet_id IN (SELECT fleet_id FROM "
        "devices_v_fleet_principals WHERE account_id = ? AND principal = 'fleet_owner'" + fleet + ") "
        "ORDER BY f.fleet_id DESC", (account_id, *(() if within is None else (within,)))).fetchall()
    return sorted(rows, key=lambda r: (r[1], r[0]))  # read in no particular order: the sort decides


def fleet_accounts(conn: sqlite3.Connection, fleet_id: str) -> list[tuple[str, str]]:
    """The enabled owners and members of a fleet, each once, as ``(account_id, name)`` ordered by name and then id;
    an account with no display name is shown by its id. A name that is the account's address (what the identity module
    stores when none is given) is no name: an address is never shown."""
    out = []
    for (account_id,) in conn.execute("SELECT DISTINCT account_id FROM devices_v_fleet_principals WHERE fleet_id = ? "
                                      "ORDER BY account_id DESC", (fleet_id,)).fetchall():
        name = (identity_api.display_name(conn, account_id) or "").strip()
        address = (identity_api.address(conn, account_id) or "").strip().lower()
        out.append((account_id, account_id if not name or name.lower() == address else name))
    return sorted(out, key=lambda a: (a[1], a[0]))


@dataclass(frozen=True)
class DeviceFacts:
    """A device as ``getCapabilities`` needs it: its record, what the caller holds toward it (the module's principals
    view: ``assigned_user``, ``fleet_owner``, ``fleet_member``) and what the device said of itself when it enrolled."""
    device_id: str
    fleet_id: str
    role: str
    lifecycle: str
    held: frozenset[str]
    advertised: frozenset[str]   # the capabilities of its ``hello``; empty for a device that advertised none
    version: str | None          # the firmware version of its ``hello``; None when it reported none


_COLUMNS = ("SELECT d.device_id, d.fleet_id, d.role, d.lifecycle, e.hello FROM devices_devices d "
            "LEFT JOIN devices_identities i ON i.device_id = d.device_id "
            "LEFT JOIN devices_enrolments e ON e.enrolment_id = i.enrolment_id ")


def _facts(conn: sqlite3.Connection, account_id: str, row: tuple) -> DeviceFacts:
    device_id, fleet_id, role, lifecycle, hello = row
    held = frozenset(r[0] for r in conn.execute(
        "SELECT principal FROM devices_v_principals WHERE account_id = ? AND device_id = ?", (account_id, device_id)))
    said = json.loads(hello) if hello else {}
    caps = said.get("capabilities")
    version = said.get("firmware_version")
    return DeviceFacts(device_id, fleet_id, role, lifecycle, held,
                       frozenset(c for c in caps if isinstance(c, str)) if isinstance(caps, list) else frozenset(),
                       version if isinstance(version, str) and version else None)


def devices_in(conn: sqlite3.Connection, account_id: str, scope_sql: str, scope_params: tuple) -> list[DeviceFacts]:
    """The devices of a scope (``access.scope``), by device id."""
    rows = conn.execute(_COLUMNS + f"WHERE d.removed_at IS NULL AND d.device_id IN ({scope_sql}) ORDER BY d.device_id",
                        scope_params)
    return [_facts(conn, account_id, r) for r in rows.fetchall()]


def device_of(conn: sqlite3.Connection, account_id: str, device_id: str) -> DeviceFacts | None:
    row = conn.execute(_COLUMNS + "WHERE d.removed_at IS NULL AND d.device_id = ?", (device_id,)).fetchone()
    return None if row is None else _facts(conn, account_id, row)
