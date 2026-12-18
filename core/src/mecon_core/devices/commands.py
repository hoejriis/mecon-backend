"""The devices module's operator commands: ``fleet create|grant|remove``, ``device add``, ``assign``, ``unassign`` and
``access audit``.

They run on the host, on the instance's own data directory, beside a serving process or without one, like the
identity commands: each change is one ``BEGIN IMMEDIATE`` transaction on a connection of its own, with its audit
entry (actor ``local operator``) in the same transaction, so a change whose entry cannot be written does not happen.
They are not routes and do not go through the capability resolver. ``ACCOUNT`` is an account id or its current
address; fleets and devices are named by their ids.

``device revoke`` ends a device's credentials (``--lost``: reports it lost) and removes its broker login in the same
operation; ``broker retry-removals`` asks the broker again for every removal still pending; ``broker ensure-client``
creates the broker client of an enrolled, active device that has none (the repair after a stop between the enrolment
and the broker write); ``broker missing`` counts the enrolled devices that have none (``broker_logins``).

``device add`` makes a record only: the device has no node key, nothing is enrolled, and it cannot be reached. It
exists until enrolment is built.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Callable
from dataclasses import dataclass
from typing import TypeVar

from ..db import transaction
from ..identity import api as identity_api
from . import store
from .broker_logins import BrokerLogins, Removals
from .store import DevicesRefused

T = TypeVar("T")


@dataclass(frozen=True)
class Outcome:
    message: str            # what the operator reads (stderr)
    value: str | None = None  # the new id, printed on stdout


def _run(conn: sqlite3.Connection, fn: Callable[[sqlite3.Connection], T]) -> T:
    """``fn`` in one ``BEGIN IMMEDIATE`` transaction. A refusal comes back as ``DevicesRefused``; any other database
    error (the audit entry could not be written, for one) rolls everything back and is refused as ``unavailable``."""
    try:
        with transaction(conn):
            return fn(conn)
    except identity_api.IdentityRefused as e:
        raise DevicesRefused("account_not_found") from e
    except sqlite3.IntegrityError as e:
        r = store.refusal(e)
        raise (r or DevicesRefused("unavailable")) from None
    except sqlite3.DatabaseError:
        raise DevicesRefused("unavailable") from None


def fleet_create(conn: sqlite3.Connection, name: str, owner: str, now: int) -> Outcome:
    def job(c):
        acct = identity_api.find_account(c, owner)
        return store.create_fleet(c, name, acct, now), acct
    fleet_id, acct = _run(conn, job)
    return Outcome(f"created fleet {fleet_id} with owner {acct}", fleet_id)


def fleet_grant(conn: sqlite3.Connection, fleet_id: str, account: str, role: str, now: int) -> Outcome:
    def job(c):
        acct = identity_api.find_account(c, account)
        return store.grant_role(c, fleet_id, acct, role, now), acct
    what, acct = _run(conn, job)
    return Outcome(f"{what} {role} of fleet {fleet_id} for {acct}")


def fleet_remove(conn: sqlite3.Connection, fleet_id: str, account: str, now: int) -> Outcome:
    def job(c):
        acct = identity_api.find_account(c, account)
        store.remove_role(c, fleet_id, acct, now)
        return acct
    acct = _run(conn, job)
    return Outcome(f"removed {acct} from fleet {fleet_id}")


def device_add(conn: sqlite3.Connection, fleet_id: str, role: str, label: str, now: int) -> Outcome:
    device_id = _run(conn, lambda c: store.add_device(c, fleet_id, role, label, now))
    return Outcome(f"added {role} {device_id} to fleet {fleet_id}: a record only, with no node key; it is not "
                   f"enrolled and cannot be reached", device_id)


def assign(conn: sqlite3.Connection, device_id: str, account: str, now: int) -> Outcome:
    def job(c):
        acct = identity_api.find_account(c, account)
        return store.assign(c, device_id, acct, now), acct
    (assignment_id, slot), acct = _run(conn, job)
    return Outcome(f"assigned {device_id} to {acct} (assignment {assignment_id}, slot {slot} of {store.SLOTS})",
                   assignment_id)


def unassign(conn: sqlite3.Connection, device_id: str, now: int) -> Outcome:
    assignment_id, acct = _run(conn, lambda c: store.unassign(c, device_id, now))
    return Outcome(f"unassigned {device_id} from {acct} (assignment {assignment_id} ended)", assignment_id)


def access_audit(conn: sqlite3.Connection, *, fleet_id: str | None = None,
                 device_id: str | None = None) -> list[dict]:
    """The devices audit log: ids and times only."""
    return store.audit_entries(conn, fleet_id=fleet_id, device_id=device_id)


def _removals_text(r: Removals) -> str:
    if not (r.removed or r.failed or r.skipped):
        return "no broker login removal is pending"
    parts = []
    if r.removed:
        parts.append(f"broker login removed for {len(r.removed)} device(s)")
    if r.failed:
        parts.append(f"removal failed for {len(r.failed)} device(s) and stays pending ("
                     + ", ".join(sorted(set(r.failed.values()))) + ")")
    if r.skipped:
        parts.append(f"{len(r.skipped)} removal(s) pending: this core administers no broker")
    return "; ".join(parts)


def device_revoke(conn: sqlite3.Connection, logins: BrokerLogins, device_id: str, now: int, *,
                  lost: bool = False, also: Callable[[sqlite3.Connection], object] | None = None) -> Outcome:
    """Revoke the device (or report it lost) and remove its broker login. The revocation does not wait for the broker:
    a removal that cannot be done now is reported as pending and retried. A device that is not active is left alone
    (not an error)."""
    change, removals = logins.revoke(conn, device_id, now, lifecycle="lost" if lost else "revoked", also=also)
    word = "lost" if lost else "revoked"
    head = (f"{device_id} is {word}" if change["changed"] else f"{device_id} is not active already: nothing changed")
    return Outcome(f"{head}; {_removals_text(removals)}", device_id)


def broker_retry_removals(conn: sqlite3.Connection, logins: BrokerLogins, now: int) -> Outcome:
    removals = logins.remove_pending(conn, now)
    return Outcome(_removals_text(removals), str(len(removals.removed)))


def broker_ensure_client(conn: sqlite3.Connection, logins: BrokerLogins, device_id: str, now: int) -> Outcome:
    """Give the enrolled, active device its broker client, or leave it as it is when it has it (a no-op). A refusal
    (``EnsureRefused``) names the reason and creates nothing."""
    outcome = logins.ensure(conn, device_id, now)
    verb = "created" if outcome == "created" else "exists already: nothing changed"
    return Outcome(f"broker client of {device_id} {verb}", device_id)


def broker_missing(conn: sqlite3.Connection, logins: BrokerLogins) -> Outcome:
    """The count of enrolled, active devices with no broker client (nothing is created)."""
    n = logins.missing(conn)
    note = f" ({n['unchecked']} could not be checked against the broker)" if n["unchecked"] else ""
    return Outcome(f"{n['missing']} enrolled device(s) without a broker client{note}", str(n["missing"]))
