"""A device's broker login over its lifecycle (Issues #195 and #196): the core records each device's broker client
(``devices_broker_logins``), removes it when the device is revoked or lost, and retries a removal the broker did not
take.

**Revocation.** ``revoke`` ends the device's credentials in one transaction (``store.revoke_device``): the lifecycle,
the audit entry and, for an enrolled device, the broker login marked ``removal_pending`` with an audit entry naming the
client. The removal itself is asked of the broker port after that commit, so revocation is never blocked on the
broker: a broker that is down, or a core that is not the admin writer, leaves the row ``removal_pending``. The row is
the record of the pending removal and the device's status shows it (``broker_login`` in ``device_facts``).

**Retry.** ``remove_pending`` asks the port again for every ``removal_pending`` row. It runs after every revocation
(so a second revocation of the same device, a no-op for the device, also retries) and from ``mecon-core broker
retry-removals``, which a timer or cron job may run at any interval. A removal the broker answers ``not_found`` (the
client and role are gone already) counts as done. Each outcome is recorded in its own transaction: ``removed`` with an
audit entry naming the client, or the attempt count and the failure's code.
"""
from __future__ import annotations

import logging
import sqlite3
from dataclasses import dataclass, field

from ..db import transaction
from . import store
from .broker_admin import BrokerAdmin, BrokerAdminError, DeviceEnrolment

LOG = logging.getLogger("mecon_core.devices.broker_logins")


@dataclass
class Removals:
    """What one ``remove_pending`` pass did: devices whose login is now removed, whose removal failed (the broker or
    the writer setting refused it; the row stays pending), and that were left alone (no port configured)."""
    removed: list[str] = field(default_factory=list)
    failed: dict[str, str] = field(default_factory=dict)  # device id -> the failure's code
    skipped: list[str] = field(default_factory=list)


class BrokerLogins:
    """The core's side of device broker logins. ``admin`` is the broker administration port, or None when the core
    administers no broker (a pending removal then waits for a core that has one)."""

    def __init__(self, admin: BrokerAdmin | None, log: logging.Logger = LOG) -> None:
        self.admin, self.log = admin, log

    # -- removal --------------------------------------------------------------------------------------------------

    def revoke(self, conn: sqlite3.Connection, device_id: str, now: int, actor: str = store.LOCAL_OPERATOR,
               lifecycle: str = "revoked") -> tuple[dict, Removals]:
        """Revoke (or, with ``lifecycle="lost"``, report lost) the device and take its broker login away. Returns
        the lifecycle change (see ``store.revoke_device``) and the removal pass. Never raises for the broker."""
        try:
            with transaction(conn):
                change = store.revoke_device(conn, device_id, now, actor, lifecycle)
        except sqlite3.IntegrityError as e:
            raise (store.refusal(e) or store.DevicesRefused("unavailable")) from None
        except sqlite3.DatabaseError:
            raise store.DevicesRefused("unavailable") from None
        return change, self.remove_pending(conn, now)

    def pending(self, conn: sqlite3.Connection) -> list[tuple[str, str, str, str | None]]:
        """(device id, client id, the device's own id on the topics, its fleet) of every login whose removal is
        pending."""
        return [(r[0], r[1], r[2], r[3]) for r in conn.execute(
            "SELECT l.device_id, l.client_id, i.device_uid, d.fleet_id FROM devices_broker_logins l "
            "JOIN devices_identities i ON i.device_id = l.device_id JOIN devices_devices d ON d.device_id = l.device_id "
            "WHERE l.state = 'removal_pending' ORDER BY l.device_id")]

    def remove_pending(self, conn: sqlite3.Connection, now: int) -> Removals:
        out = Removals()
        for device_id, client_id, uid, fleet_id in self.pending(conn):
            if self.admin is None:
                out.skipped.append(device_id)
                continue
            try:
                try:
                    self.admin.delete_device(uid, client_id)
                except BrokerAdminError as e:
                    if e.code != "not_found":
                        raise
                    # neither the client nor its role exists: the removal has been done
            except BrokerAdminError as e:
                out.failed[device_id] = e.code
                self.log.error("broker client %s: removal failed (%s); it stays pending", client_id, e.code)
                self._record(conn, device_id, "UPDATE devices_broker_logins SET attempts = attempts + 1, "
                             "last_error = ?, updated_at = ? WHERE device_id = ? AND state = 'removal_pending'",
                             (e.code, now, device_id))
                continue
            except Exception as e:  # noqa: BLE001 - a broker that misbehaves must not stop the others or the revocation
                out.failed[device_id] = type(e).__name__
                self.log.error("broker client %s: removal failed (%s); it stays pending", client_id, type(e).__name__)
                continue
            self._removed(conn, device_id, client_id, fleet_id, now)
            out.removed.append(device_id)
        return out

    @staticmethod
    def _record(conn: sqlite3.Connection, device_id: str, sql: str, args: tuple) -> None:
        try:
            with transaction(conn):
                conn.execute(sql, args)
        except sqlite3.DatabaseError:
            LOG.error("device %s: a broker login outcome could not be recorded", device_id)

    @staticmethod
    def _removed(conn: sqlite3.Connection, device_id: str, client_id: str, fleet_id: str | None, now: int) -> None:
        """Record the removal: the row ``removed`` and an audit entry naming the client. If this cannot be written the
        row stays pending and the next pass finds the broker's ``not_found``."""
        try:
            with transaction(conn):
                done = conn.execute("UPDATE devices_broker_logins SET state = 'removed', last_error = NULL, "
                                    "updated_at = ? WHERE device_id = ? AND state = 'removal_pending'",
                                    (now, device_id)).rowcount
                if done:
                    store.audit(conn, now, store.LOCAL_OPERATOR, "broker_client_removed", fleet_id=fleet_id,
                                device_id=device_id, client_id=client_id)
        except sqlite3.DatabaseError:
            LOG.error("device %s: a broker login removal could not be recorded", device_id)


__all__ = ["BrokerLogins", "Removals", "DeviceEnrolment"]
