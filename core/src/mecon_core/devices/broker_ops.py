"""Broker administration operations on enrolled devices: repair a device's missing broker login, count the gap, and
remove the login of a revoked or removed device.

A device is enrolled in one transaction and its broker client is created in a second step after it. A stop between the
two leaves an enrolled, active device with no login. ``ensure_client`` is the one step both the enrolment and the
repair run (``DeviceEnrolment.ensure``), and it records the login in ``devices_broker_logins``; ``sweep`` counts the
active enrolled devices that have no login on record and changes nothing.

Removal is two steps so that revoking a device never waits on the broker: ``mark_login_removal`` (in the caller's own
write transaction) sets the device's login ``removal_pending`` and names it; the broker is called afterwards, outside
any transaction, by ``remove_pending_logins`` (every pending login, also run periodically) or ``retire_login`` (one
device). A login the broker could not delete stays ``removal_pending`` and is retried; ``removed`` is written only
when the client and its role are gone. A ``created`` login whose device is no longer active (a revocation that landed
between ``ensure_client``'s read and its write) is treated like a pending one.

``read(fn)`` and ``write(fn)`` run ``fn(connection)`` as a read and as one write transaction. The broker is called
outside any transaction.
"""
from __future__ import annotations

import logging
from collections.abc import Callable

from .broker_admin import BrokerAdminError, DeviceEnrolment
from .store import DevicesRefused, audit, devices_without_broker_login, record_broker_login, touch_broker_login

LOG = logging.getLogger(__name__)
# Failure codes that mean the broker itself could not be reached, so a retry round stops rather than wait out one
# timeout per row (the enrolment path shares the transport).
UNREACHABLE = ("transport", "timeout")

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


def mark_login_removal(conn, device_id: str, now: int) -> str | None:
    """In the caller's write transaction: a login in state ``created`` or ``removal_pending`` becomes (or stays)
    ``removal_pending`` and is returned, kept on its row; no row, or a ``removed`` one, returns None (nothing to
    remove). Never raises for a device that is not there."""
    row = conn.execute("SELECT login FROM devices_broker_logins WHERE device_id = ? "
                       "AND state IN ('created', 'removal_pending')", (device_id,)).fetchone()
    if row is None:
        return None
    record_broker_login(conn, device_id, row[0], "removal_pending", now)
    return row[0]


def _require_writer(hook: DeviceEnrolment) -> None:
    """A removal on a core without ``writer = true`` is refused by name (``broker_refused: not_admin_writer``), not
    left "pending": the port would refuse every delete and the login would never clear here."""
    admin = getattr(hook, "admin", None)
    if admin is not None and not admin.writer:
        raise DevicesRefused("broker_refused", "not_admin_writer: this core does not write to the broker")


def _remove_one(read: Callable, write: Callable, hook: DeviceEnrolment, device_id: str, login: str, now: int,
                actor: str) -> str:
    """One removal attempt for a ``removal_pending`` login, outside any transaction. ``"removed"`` when the client and
    role are gone (``removed`` and the audit entry are written in one write). Otherwise the row stays pending, logged
    once, and moves to the back of the retry order: ``"unreachable"`` when the broker could not be reached (a round
    stops there: every further request would wait out the same timeout), ``"pending"`` for any other failure."""
    ident = read(lambda c: c.execute("SELECT device_uid, node_key FROM devices_identities WHERE device_id = ?",
                                     (device_id,)).fetchone())
    outcome = "pending"
    if ident is not None:
        try:
            remove = getattr(hook, "remove_login", None)
            code = remove(ident[0], ident[1]) if remove is not None else \
                ("removed" if hook.removed(ident[0], ident[1]) else "failed")
            outcome = "removed" if code == "removed" else "unreachable" if code in UNREACHABLE else "pending"
        except Exception:  # noqa: BLE001 - the hook never raises; a broker problem is never the caller's
            LOG.warning("broker login %s of device %s: removal raised", login, device_id, exc_info=True,
                        extra={"device": device_id, "login": login})
    if outcome != "removed":
        LOG.warning("broker login %s of device %s stays removal_pending", login, device_id,
                    extra={"device": device_id, "login": login, "outcome": outcome})
        write(lambda c: touch_broker_login(c, device_id, now))
        return outcome

    def record(c):
        record_broker_login(c, device_id, login, "removed", now)
        audit(c, now, actor, "broker_login_removed", device_id=device_id)

    write(record)
    return "removed"


def remove_pending_logins(read: Callable, write: Callable, hook: DeviceEnrolment, now: int, actor: str, *,
                          limit: int = 50, stop: Callable[[], bool] | None = None) -> dict:
    """Outside any transaction: first mark every ``created`` login of a device that is no longer active as pending,
    then try to remove up to ``limit`` ``removal_pending`` logins, least recently tried first (a failed attempt moves
    its row to the back, so a row that always fails cannot hold the head of the queue). The round stops at the first
    broker that cannot be reached, and when ``stop()`` (a shutting-down core) says so. Returns ``removed`` (this run)
    and ``pending`` (still pending after it)."""

    _require_writer(hook)

    def pick(c):
        for (d,) in c.execute("SELECT b.device_id FROM devices_broker_logins b JOIN devices_devices v "
                              "ON v.device_id = b.device_id WHERE b.state = 'created' "
                              "AND v.lifecycle != 'active'").fetchall():
            mark_login_removal(c, d, now)
        return c.execute("SELECT device_id, login FROM devices_broker_logins WHERE state = 'removal_pending' "
                         "ORDER BY updated_at, device_id LIMIT ?", (limit,)).fetchall()

    removed = 0
    for device_id, login in write(pick):
        if stop is not None and stop():
            break
        outcome = _remove_one(read, write, hook, device_id, login, now, actor)
        if outcome == "removed":
            removed += 1
        elif outcome == "unreachable":
            LOG.warning("broker login removal: the broker is unreachable, the round stops",
                        extra={"device": device_id, "login": login})
            break
    pending = read(lambda c: c.execute("SELECT count(*) FROM devices_broker_logins "
                                       "WHERE state = 'removal_pending'").fetchone()[0])
    return {"removed": removed, "pending": pending}


def retire_login(read: Callable, write: Callable, hook: DeviceEnrolment, device_id: str, now: int,
                 actor: str) -> str:
    """The whole removal for one device, for a caller outside a transaction: ``"none"`` when there is no login to
    remove (no row, or already removed: the broker is not called), ``"removed"`` or ``"removal_pending"``. A broker
    problem never raises: the login stays pending for the periodic retry, so a revocation is never blocked on it.
    An active device is refused (``device_active``): deleting its login would lock a live device out, so the device
    is revoked or removed first, and the revocation marks the login inside its own transaction. A core that does not
    write to the broker is refused too (``broker_refused``)."""
    _require_writer(hook)

    def mark(c):
        row = c.execute("SELECT lifecycle FROM devices_devices WHERE device_id = ?", (device_id,)).fetchone()
        if row is not None and row[0] == "active":
            raise DevicesRefused("device_active", device_id)
        return mark_login_removal(c, device_id, now)

    login = write(mark)
    if login is None:
        return "none"
    return "removed" if _remove_one(read, write, hook, device_id, login, now, actor) == "removed" else "removal_pending"
