"""What ``GET /fleet-receivers`` (contracts/fleet-receivers/v1) asks of the devices module's tables: the receivers in the
instance owner's fleets, and the receivers in any fleet. Read only, in the caller's connection.

A receiver is named by its public key, the node key it enrolled with (``devices_identities.node_key``). Every device of
the core is in a fleet, so every enrolled device is in ``fleeted``, whatever its lifecycle: a revoked or lost device
stays a fleet's receiver, because leaving it out would make its hearings count as a fleet-less receiver's, which the
public map lists (the fail-open side). A device removed from its fleet stays in ``fleeted`` for the same reason, and
leaves ``own``: it is nobody's receiver any more. A device that never enrolled has no key and is in neither set.
``own`` is every receiver in a fleet whose owners include the instance's owner (an enabled account with the fleet's
``owner`` role), so ``own`` is a subset of ``fleeted``. The core stores no second (Companion) key for a receiver yet;
only node keys are listed.
"""
from __future__ import annotations

import hashlib
import sqlite3

from ..identity import api as identity_api

MAX_KEYS = 10_000          # each set (contract: maxItems)
MAX_ANSWER_BYTES = 2 * 1024 * 1024   # the whole answer (contract: "Bounds")


class OwnerUnknown(Exception):
    """The configured owner is not an enabled account of this core: the core cannot answer (503), never empty sets."""


def receiver_sets(conn: sqlite3.Connection, owner_account_id: str) -> tuple[list[str], list[str]]:
    """``(own, fleeted)``: each a sorted list of lower-case 64-digit keys, every receiver once. Raises ``OwnerUnknown``
    when ``owner_account_id`` is not an enabled account."""
    if identity_api.active_account(conn, owner_account_id) is None:
        raise OwnerUnknown()
    fleeted = sorted({k.lower() for (k,) in conn.execute(
        "SELECT i.node_key FROM devices_identities i JOIN devices_devices d ON d.device_id = i.device_id")})
    own = sorted({k.lower() for (k,) in conn.execute(
        "SELECT i.node_key FROM devices_identities i JOIN devices_devices d ON d.device_id = i.device_id "
        "WHERE d.removed_at IS NULL AND d.fleet_id IN (SELECT fleet_id FROM devices_v_fleet_principals "
        "WHERE account_id = ? AND principal = 'fleet_owner')", (owner_account_id,))})
    return own, fleeted


def version_of(own: list[str], fleeted: list[str]) -> str:
    """An opaque version that changes whenever either set changes: a hash of both sorted sets, kept apart."""
    h = hashlib.sha256()
    h.update(("own\n" + "\n".join(own) + "\nfleeted\n" + "\n".join(fleeted)).encode("ascii"))
    return h.hexdigest()
