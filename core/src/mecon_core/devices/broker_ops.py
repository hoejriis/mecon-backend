"""Broker administration operations on enrolled devices: repair a device's missing broker login and count the gap.

A device is enrolled in one transaction and its broker client is created in a second step after it. A stop between the
two leaves an enrolled, active device with no login. ``ensure_client`` is the one step both the enrolment and the
repair run (``DeviceEnrolment.ensure``), and it records the login in ``devices_broker_logins``; ``sweep`` counts the
active enrolled devices that have no login on record and changes nothing.

``read(fn)`` and ``write(fn)`` run ``fn(connection)`` as a read and as one write transaction. The broker is called
outside any transaction.
"""
from __future__ import annotations

from collections.abc import Callable

from .broker_admin import BrokerAdminError, DeviceEnrolment
from .store import DevicesRefused, audit, devices_without_broker_login, record_broker_login

_BROKER_SIDE = ("no_password_source", "client_id_collision")  # refusals with a name of their own


def ensure_client(read: Callable, write: Callable, hook: DeviceEnrolment, device_id: str, now: int,
                  actor: str) -> dict:
    """Create the enrolled, active device's broker client when it is missing; do nothing when it exists with the
    device's own role. Refused (``DevicesRefused``, nothing created or recorded): an unknown device, one that is not
    enrolled or not active, a node key whose login another device's key shares, a login the broker holds with other
    roles, no password source when a client must be created, or any other refusal of the broker administration."""

    def look(c):
        row = c.execute("SELECT d.lifecycle, i.device_uid, i.node_key FROM devices_devices d "
                        "LEFT JOIN devices_identities i ON i.device_id = d.device_id WHERE d.device_id = ?",
                        (device_id,)).fetchone()
        if row is None:
            raise DevicesRefused("not_found")
        lifecycle, uid, key = row
        if uid is None:
            raise DevicesRefused("not_enrolled")
        if lifecycle != "active":
            raise DevicesRefused("device_revoked")
        other = c.execute("SELECT device_id FROM devices_identities WHERE device_id != ? AND substr(node_key, 1, 8) = ? "
                          "ORDER BY device_id LIMIT 1", (device_id, key[:8])).fetchone()
        if other is not None:
            raise DevicesRefused("client_id_collision", f"device {other[0]} has the same login")
        return uid, key

    uid, key = read(look)
    try:
        result = hook.ensure(uid, key)
    except BrokerAdminError as e:
        message = str(e)[len(e.code) + 2:]  # the text after "<code>: ", if any
        if e.code in _BROKER_SIDE:
            raise DevicesRefused(e.code, detail=message) from None
        raise DevicesRefused("broker_refused", detail=e.code + (": " + message if message else "")) from None
    login = hook.login_of(key)

    def record(c):
        record_broker_login(c, device_id, login, "created", now)
        if result == "created":
            audit(c, now, actor, "broker_client_created", device_id=device_id)

    write(record)
    return {"result": result, "login": login, "device_id": device_id}


def sweep(read: Callable) -> int:
    """How many active enrolled devices have no broker login on record. Counts only."""
    return len(read(devices_without_broker_login))
