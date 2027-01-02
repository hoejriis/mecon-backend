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
- ``read_routes``: device-management ``getDevice`` and ``listFleetDevices`` (``reads``), the caller's right decided by the
  resolver; what the core was never told is null.
- ``Enrolments`` and ``enrolment_routes``: enrolment (contracts/device-management/v1, ``enrolment``): open, bind,
  confirm, read and cancel, served when the app is given an ``Enrolments`` (the Deployment's record and this peer's
  id). An enrolled device's own id, node key and binding proof are stored once, at the confirmation.
- ``DynsecAdmin``, ``PahoTransport``, ``DeviceEnrolment``, ``AdminWriterRefused``, ``BrokerAdminError`` and
  ``generate_password``: the broker administration port (``broker_admin``; ``[broker_admin]`` in the config). A
  completed enrolment creates the device's broker login and role when ``Enrolments.broker_enrolment`` is set.
- ``broker_ensure_client`` and ``broker_sweep`` (``broker_ops``): repair an enrolled device's missing broker login (the
  same ``DeviceEnrolment.ensure`` step enrolment runs) and count the active enrolled devices with no login on record;
  ``record_broker_login`` and ``devices_without_broker_login`` are the record's store functions.
- ``import_fleet``, ``import_role``, ``import_device``, ``import_assignment``, ``import_revoke``, ``assignment_skip`` and
  ``clean_name``: what ``mecon-core import-backend`` writes and asks (actor ``backend import``), in the caller's write
  transaction; the schema's own rules refuse what they refuse.
- ``device_identity`` and ``topic_ids``: an enrolled device's own id on the broker topics (32 lowercase hex) and its
  node key, read now, for the jobs module's ``DeviceIds`` and ``Verifier``; ``open_signed_result``: a device's signed
  result opened with a node key (``proofs``).
- ``record_authority``, ``authority_record`` and ``deployment_record``: what a device last said it holds of the
  Deployment's authority, written and read, and that record taken from a signed result. The jobs module records it from
  an answer and decides from it which devices are behind.
- ``end_credentials`` and ``lifecycle_after``: a Fleet Owner's removal, revocation or report of loss of a device (its
  assignment ends, its lifecycle changes, its broker login is marked for removal, its pending offer is withdrawn, a removal takes it out of its fleet;
  one audit entry, and one for the offer), in the caller's write transaction, for the jobs module's device-management operations. A removed
  device is in no read of this module: ``device_record``, ``device_facts``, ``fleet_devices``, the reads and the
  principals views leave it out.
- ``move_device`` and ``may_hold``: a Fleet Owner's move of a device to another fleet (its fleet and revision change, its
  pending offer is withdrawn; one audit entry that names both fleets, and one for the offer), and whether an account may
  hold a device of a fleet, for the jobs module's ``device.move``.
- ``device_capabilities`` (what the device advertised in the hello it enrolled with, or nothing), ``device_revision``
  and ``bump_revision`` (the device's revision, which every assignment and every Backend change to it raises), and
  ``record_audit`` (one audit entry, ids only, in the caller's transaction): for the jobs module's
  device-management operations.
- ``check_offer``, ``make_offer``, ``pending_offer``, ``open_offer``, ``withdraw_offer`` and ``OFFER_TTL_*`` (``offers``): an offer of a device to an
  account or an email address, for the jobs module's preview and apply of ``device.offer`` and
  ``device.offer_withdraw``; ``read_routes`` serves a device's offers
  (``listDeviceAssignmentOffers``).
- ``Enrolments.job`` and ``Enrolments.jobs``: an enrolment's job, as ``getJob`` and ``listJobs`` read it.
- ``usable_devices``: the active devices assigned to an account now, for the leases module.
- ``live_assignment``: a device's live assignment (id, account and an increasing sequence number), read now, for the
  custody module's identity jobs and the acceptance of an export.
"""
from __future__ import annotations

import sqlite3

from ..messaging import api as messaging
from ..migrations import ModuleSpec
from . import commands
from .broker_admin import (AdminWriterRefused, BrokerAdminError, DeviceEnrolment, DynsecAdmin, PahoTransport,
                           generate_password)
from .broker_admin import Transport as BrokerAdminTransport
from .broker_ops import ensure_client as broker_ensure_client
from .broker_ops import mark_login_removal as broker_mark_login_removal
from .broker_ops import remove_pending_logins as broker_remove_pending_logins
from .broker_ops import retire_login as broker_retire_login
from .broker_ops import sweep as broker_sweep
from .enrolment import Enrolments
from .fleet_reads import DeviceFacts, device_of, devices_in, fleet_accounts, owned_fleets
from .http import enrolment_routes, routes
from .offer_answers import routes as offer_routes
from .offers import TTL_DEFAULT_S as OFFER_TTL_DEFAULT_S
from .offers import TTL_MAX_S as OFFER_TTL_MAX_S
from .offers import TTL_MIN_S as OFFER_TTL_MIN_S
from .offers import check as check_offer
from .offers import make as make_offer
from .offers import end_credentials, open_offer
from .offers import move as move_device
from .offers import pending as pending_offer
from .offers import withdraw as withdraw_offer
from .proofs import deployment_record, open_signed_result
from .reads import read_routes
from .receivers import MAX_ANSWER_BYTES as RECEIVERS_MAX_BYTES
from .receivers import MAX_KEYS as RECEIVERS_MAX_KEYS
from .receivers import OwnerUnknown as ReceiversOwnerUnknown
from .receivers import receiver_sets, version_of as receivers_version
from .migrations import STEPS
from .store import (DEVICE_ROLES, FLEET_ROLES, IMPORT_DEVICE_ROLES, NAME_MAX, PRESENCE_STALE_S, DevicesRefused,
                    assignment_skip, audit as record_audit, authority_record, broker_login_of, bump_revision,
                    capabilities as device_capabilities, clean_name, device_exists, device_facts,
                    devices_without_broker_login, fleets_without_owner, import_assignment, import_device, import_fleet,
                    end_sightings, import_revoke, import_role, lifecycle_after, live_assignment, live_holder,
                    may_hold, presence,
                    record_authority, record_broker_login,
                    record_presence, revision as device_revision)
from .store import role_of as fleet_role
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
    """(fleet id, lifecycle) of the device as the table holds it now, or None when there is no such device (a device
    removed from its fleet is none)."""
    row = conn.execute("SELECT fleet_id, lifecycle FROM devices_devices WHERE device_id = ? AND removed_at IS NULL",
                       (device_id,)).fetchone()
    return None if row is None else (row[0], row[1])


def fleet_exists(conn: sqlite3.Connection, fleet_id: str) -> bool:
    return _fleet_exists(conn, fleet_id)


def fleet_devices(conn: sqlite3.Connection, fleet_id: str) -> list[str]:
    """The ids of the fleet's devices now, every lifecycle included, a removed device not."""
    return [r[0] for r in conn.execute("SELECT device_id FROM devices_devices WHERE fleet_id = ? "
                                       "AND removed_at IS NULL ORDER BY device_id", (fleet_id,))]


def device_identity(conn: sqlite3.Connection, device_id: str) -> dict | None:
    """What an enrolled device proved at its enrolment: ``device_uid`` (its own id on the broker topics) and
    ``node_key``, or None for a device with no enrolment on record."""
    row = conn.execute("SELECT device_uid, node_key FROM devices_identities WHERE device_id = ?",
                       (device_id,)).fetchone()
    return None if row is None else {"device_uid": row[0], "node_key": row[1]}


def topic_ids(conn: sqlite3.Connection) -> dict[str, str]:
    """Every enrolled device of the Deployment whose credentials are live (lifecycle ``active``): the core's device id
    to the device's own id on the broker topics."""
    return {r[0]: r[1] for r in conn.execute(
        "SELECT i.device_id, i.device_uid FROM devices_identities i JOIN devices_devices d ON d.device_id = i.device_id "
        "WHERE d.lifecycle = 'active' ORDER BY i.device_id")}


def usable_devices(conn: sqlite3.Connection, account_id: str) -> list[str]:
    """The ids of the devices assigned to the account now and not revoked or lost, in order: what an offline lease may
    name."""
    return [r[0] for r in conn.execute(
        "SELECT d.device_id FROM devices_devices d JOIN devices_assignments a ON a.device_id = d.device_id "
        "WHERE a.account_id = ? AND a.ended_at IS NULL AND d.lifecycle = 'active' ORDER BY d.device_id",
        (account_id,))]


MODULE = ModuleSpec("devices", STEPS, depends_on=("identity", "messaging"), check=check)

__all__ = ["MODULE", "routes", "offer_routes", "receiver_sets", "receivers_version", "ReceiversOwnerUnknown", "RECEIVERS_MAX_KEYS",
           "RECEIVERS_MAX_BYTES", "commands", "DevicesRefused", "FLEET_ROLES", "DEVICE_ROLES", "check",
           "record_device_status", "device_record", "fleet_exists", "fleet_devices", "device_facts", "record_presence", "end_sightings",
           "PRESENCE_STALE_S", "presence", "Enrolments", "enrolment_routes", "read_routes", "AdminWriterRefused",
           "BrokerAdminError", "DeviceEnrolment", "broker_ensure_client", "broker_sweep", "broker_mark_login_removal",
           "broker_remove_pending_logins", "broker_login_of", "broker_retire_login",
           "record_broker_login", "devices_without_broker_login", "DynsecAdmin", "PahoTransport", "BrokerAdminTransport",
           "generate_password", "device_identity", "topic_ids", "open_signed_result", "NAME_MAX",
           "IMPORT_DEVICE_ROLES", "assignment_skip", "clean_name", "fleet_role", "import_fleet", "import_role",
           "import_device", "import_revoke", "import_assignment", "DeviceFacts", "device_of", "devices_in",
           "fleet_accounts", "owned_fleets", "fleets_without_owner", "live_assignment", "device_capabilities",
           "device_revision", "bump_revision", "record_audit", "end_credentials", "lifecycle_after",
           "usable_devices", "check_offer", "make_offer", "pending_offer", "open_offer", "withdraw_offer",
           "OFFER_TTL_DEFAULT_S", "OFFER_TTL_MIN_S", "OFFER_TTL_MAX_S",
           "deployment_record", "record_authority", "authority_record"]
