"""A device's broker login over its lifecycle (Issues #195 and #196): the core records each device's broker client
(``devices_broker_logins``), creates it for an enrolled device, removes it when the device is revoked or lost, and
retries a removal the broker did not take.

**Creation and repair.** ``ensure`` is the one step that gives an enrolled, active device its broker client: enrolment
runs it when it completes, and ``mecon-core broker ensure-client DEVICE`` runs it again to repair a device whose
enrolment committed but whose broker write did not happen (a crash between the two). It reads the broker first: a
client with the device's own id and role is left alone (a no-op that only records it), a missing one is created, and a
client id that another device holds is refused, naming it, before anything is created. A revoked or lost device and an
unknown one are refused. Two devices never share a client id: the database holds at most one live row per client id,
and the broker's own client is checked for another device's role. ``missing`` counts enrolled active devices without a
broker client and changes nothing. The login's password comes from ``password_for``; the core stores none of it.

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
from collections.abc import Callable
from dataclasses import dataclass, field

from ..db import transaction
from . import store
from .broker_admin import ROLE_PREFIX, BrokerAdmin, BrokerAdminError, DeviceEnrolment, role_name

LOG = logging.getLogger("mecon_core.devices.broker_logins")


@dataclass
class Removals:
    """What one ``remove_pending`` pass did: devices whose login is now removed, whose removal failed (the broker or
    the writer setting refused it; the row stays pending), and that were left alone (no port configured)."""
    removed: list[str] = field(default_factory=list)
    failed: dict[str, str] = field(default_factory=dict)  # device id -> the failure's code
    skipped: list[str] = field(default_factory=list)


class EnsureRefused(Exception):
    """``ensure`` refused: ``code`` is ``not_found``, ``device_revoked``, ``not_enrolled``, ``client_collision``,
    ``client_mismatch``, ``no_port``, ``no_password_source`` or ``broker_failed``; the message names the reason. Nothing was created."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class Plan:
    """What ``ensure`` will do for one device, read before the broker is asked."""
    device_id: str
    fleet_id: str
    device_uid: str
    node_key: str
    client_id: str
    recorded: bool  # the core already records this client as present


class BrokerLogins:
    """The core's side of device broker logins. ``admin`` is the broker administration port, or None when the core
    administers no broker (a pending removal then waits for a core that has one, and ``ensure`` is refused).
    ``password_for(device_uid, node_key)`` supplies a new login's password, the source enrolment uses; with none
    configured a login is never created (``no_password_source``), because a password nobody can give the device is of
    no use to it. Removal needs no password."""

    def __init__(self, admin: BrokerAdmin | None, password_for: Callable[[str, str], str] | None = None,
                 log: logging.Logger = LOG) -> None:
        self.admin, self.password_for, self.log = admin, password_for, log

    # -- creation and repair ----------------------------------------------------------------------------------------

    @staticmethod
    def plan(conn: sqlite3.Connection, device_id: str) -> Plan:
        """Read the device and decide whether it may have a broker client. Refuses an unknown device, a device that is
        not active, a device with no enrolment, and a client id another device holds."""
        row = conn.execute("SELECT d.fleet_id, d.lifecycle, i.device_uid, i.node_key FROM devices_devices d "
                           "LEFT JOIN devices_identities i ON i.device_id = d.device_id WHERE d.device_id = ?",
                           (device_id,)).fetchone()
        if row is None:
            raise EnsureRefused("not_found", f"no such device: {device_id}")
        if row[1] != "active":
            raise EnsureRefused("device_revoked", f"{device_id} is revoked or lost: it gets no broker client")
        if row[2] is None:
            raise EnsureRefused("not_enrolled", f"{device_id} has no enrolment on record: it gets no broker client")
        client_id = DeviceEnrolment.login_of(row[3])
        other = conn.execute("SELECT device_id FROM devices_broker_logins WHERE client_id = ? AND device_id != ? "
                             "AND state != 'removed'", (client_id, device_id)).fetchone()
        if other is not None:
            raise EnsureRefused("client_collision", f"broker client id {client_id} is held by another device "
                                                    f"({other[0]}); nothing was created for {device_id}")
        held = conn.execute("SELECT 1 FROM devices_broker_logins WHERE device_id = ? AND client_id = ? "
                            "AND state = 'present'", (device_id, client_id)).fetchone()
        return Plan(device_id, row[0], row[2], row[3], client_id, held is not None)

    def act(self, plan: Plan) -> str:
        """The broker side: ``exists`` when the broker holds the device's own client already (nothing is written), or
        ``created`` after creating it. Refuses a client id another device holds and a client of that name that is
        not this device's."""
        if self.admin is None:
            raise EnsureRefused("no_port", "this core administers no broker ([broker_admin] is not configured)")
        try:
            found = self.admin.get_device(plan.device_uid, plan.client_id)
            if found is not None:
                roles = [r for r in found.get("roles") or [] if isinstance(r, str)]
                foreign = [r for r in roles if r.startswith(ROLE_PREFIX) and r != role_name(plan.device_uid)]
                if foreign:
                    raise EnsureRefused("client_collision", f"broker client id {plan.client_id} is held by another "
                                                            f"device (role {foreign[0]}); nothing was created for "
                                                            f"{plan.device_id}")
                if found.get("client_id") != plan.client_id or role_name(plan.device_uid) not in roles:
                    raise EnsureRefused("client_mismatch", f"broker client {plan.client_id} exists but is not this "
                                                           f"device's (id or role differs); nothing was changed")
                return "exists"
            if self.password_for is None:
                raise EnsureRefused("no_password_source", "no password source is configured for new broker logins "
                                                          "(the one enrolment uses); nothing was created")
            self.admin.create_device(plan.device_uid, plan.client_id, self.password_for(plan.device_uid, plan.node_key))
        except BrokerAdminError as e:
            raise EnsureRefused("broker_failed", f"the broker did not take it ({e.code}); nothing is recorded") from None
        return "created"

    @staticmethod
    def record(conn: sqlite3.Connection, plan: Plan, outcome: str, now: int) -> None:
        """Record the client as present, in the caller's write transaction, with an audit entry naming it when it was
        created (``broker_client_created``) or found and newly recorded (``broker_client_recorded``). A client id
        another device holds is refused by the database (``client_collision``)."""
        if plan.recorded and outcome == "exists":
            return
        try:
            conn.execute("INSERT INTO devices_broker_logins (device_id, client_id, state, updated_at) "
                         "VALUES (?, ?, 'present', ?) ON CONFLICT (device_id) DO UPDATE SET client_id = excluded.client_id, "
                         "state = 'present', attempts = 0, last_error = NULL, updated_at = excluded.updated_at",
                         (plan.device_id, plan.client_id, now))
        except sqlite3.IntegrityError:
            raise EnsureRefused("client_collision", f"broker client id {plan.client_id} is held by another device") \
                from None
        store.audit(conn, now, store.LOCAL_OPERATOR,
                    "broker_client_created" if outcome == "created" else "broker_client_recorded",
                    fleet_id=plan.fleet_id, device_id=plan.device_id, client_id=plan.client_id)

    def ensure(self, conn: sqlite3.Connection, device_id: str, now: int) -> str:
        """Give the enrolled, active device its broker client if it has none; ``created`` or ``exists`` (a no-op). The
        same step enrolment runs. Then asks again for any pending removal. Raises ``EnsureRefused``."""
        plan = self.plan(conn, device_id)
        outcome = self.act(plan)
        try:
            with transaction(conn):
                self.record(conn, plan, outcome, now)
        except sqlite3.DatabaseError:
            raise EnsureRefused("broker_failed", "the client could not be recorded; run the command again") from None
        self.remove_pending(conn, now)
        return outcome

    def missing(self, conn: sqlite3.Connection) -> dict:
        """Enrolled, active devices the core does not record a broker client for, and, when the port can be read,
        only those the broker does not hold either. ``missing`` is their count, ``unchecked`` the devices the broker
        could not be asked about (they are counted in ``missing`` too). Changes nothing."""
        rows = conn.execute(
            "SELECT i.device_id, i.device_uid, i.node_key FROM devices_identities i JOIN devices_devices d "
            "ON d.device_id = i.device_id WHERE d.lifecycle = 'active' AND NOT EXISTS (SELECT 1 FROM "
            "devices_broker_logins l WHERE l.device_id = i.device_id AND l.state = 'present') ORDER BY i.device_id"
        ).fetchall()
        missing = unchecked = 0
        for _device_id, uid, key in rows:
            if self.admin is not None:
                try:
                    found = self.admin.get_device(uid, DeviceEnrolment.login_of(key))
                except BrokerAdminError:
                    unchecked += 1
                else:
                    if found is not None and role_name(uid) in (found.get("roles") or []):
                        continue
            else:
                unchecked += 1
            missing += 1
        return {"missing": missing, "unchecked": unchecked}

    # -- removal --------------------------------------------------------------------------------------------------

    def revoke(self, conn: sqlite3.Connection, device_id: str, now: int, actor: str = store.LOCAL_OPERATOR,
               lifecycle: str = "revoked",
               also: Callable[[sqlite3.Connection], object] | None = None) -> tuple[dict, Removals]:
        """Revoke (or, with ``lifecycle="lost"``, report lost) the device and take its broker login away. Returns
        the lifecycle change (see ``store.revoke_device``) and the removal pass. Never raises for the broker.
        ``also(conn)`` runs in the revocation's own transaction, a repeated revocation's included, so what the caller
        ends beside the device (its access tokens, which another module owns) commits with it or not at all."""
        try:
            with transaction(conn):
                change = store.revoke_device(conn, device_id, now, actor, lifecycle)
                if also is not None:
                    also(conn)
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


__all__ = ["BrokerLogins", "Removals", "EnsureRefused", "Plan"]
