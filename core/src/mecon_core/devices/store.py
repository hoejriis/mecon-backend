"""The devices module's storage. Internal to the module.

Every function takes a connection. A function that writes runs inside the caller's write transaction (an operator
command's own ``BEGIN IMMEDIATE``, or a job of the file's writer), so a change and its audit entry commit together or
not at all. The schema holds the rules (``migrations``); a function here does not read first and write later to
enforce one. A refusal by the database is mapped to its code (``DevicesRefused.code``) from the trigger's message or
the constraint that failed.

Assignment audit entries and ``authorization_changed`` events are written by triggers. Fleet, role and device audit
entries are written here, in the same transaction, with the actor the caller names.
"""
from __future__ import annotations

import json
import secrets
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager

LOCAL_OPERATOR = "local operator"
SYSTEM = "system"
FLEET_ROLES = ("owner", "member")
DEVICE_ROLES = ("companion", "repeater")  # what `device add` registers; the schema also knows room_server, unknown
NAME_MAX = 64
SLOTS = 5

MESSAGES = {
    "not_found": "no such device",
    "fleet_not_found": "no such fleet",
    "account_not_found": "no such account",
    "device_revoked": "the device is revoked or lost",
    "device_active": "the device is active: its broker login is in use; revoke or remove the device first",
    "unsupported": "only a Companion can be assigned to a user",
    "user_not_in_fleet": "the account is not an owner or member of the device's fleet, or it is disabled",
    "device_assigned": "the device is assigned already; unassign it first",
    "assignment_limit": f"the account holds {SLOTS} devices already",
    "not_assigned": "the device is not assigned",
    "last_owner": "this is the fleet's last owner; grant another owner first",
    "member_assigned": "the account holds a device of this fleet; unassign it first",
    "not_in_fleet": "the account has no role in this fleet",
    "role_unchanged": "the account has this role in the fleet already",
    "invalid": "a name or label is 1 to 64 characters",
    "assignment_history": "an assignment is history: it cannot be deleted, and only a live one can end",
    "role_fixed": "a role row's fleet and account cannot change",
    "not_enrolled": "the device has not been enrolled: it has no node key",
    "client_id_collision": "another device's broker login would be the same",
    "no_password_source": "this command has no source for a broker password, so it cannot create a client",
    "broker_refused": "the broker administration refused",
    "offer_expired": "the offer has expired",
    "offer_answered": "the offer has been answered",
    "offer_withdrawn": "the offer has been withdrawn",
    "unavailable": "the change could not be written with its audit entry, so nothing was changed; try again",
}

# A constraint failure the triggers did not name: the code it stands for.
_CONSTRAINTS = {
    "UNIQUE constraint failed: devices_assignments.device_id": "device_assigned",
    "UNIQUE constraint failed: devices_assignments.account_id, devices_assignments.slot": "assignment_limit",
    "NOT NULL constraint failed: devices_assignments.slot": "assignment_limit",
}


class DevicesRefused(Exception):
    """A change the rules refuse. ``code`` is the contract's code (or a core-internal one); nothing was changed."""

    def __init__(self, code: str, detail: str = "") -> None:
        base = MESSAGES.get(code, code)
        super().__init__(f"{base}: {detail}" if detail else base)
        self.code = code


def refusal(e: sqlite3.DatabaseError) -> DevicesRefused | None:
    """The code of a refusal by the database: a trigger's ``RAISE`` message, or a known constraint. None for any
    other error, which the caller treats as the core being unavailable (and so as an audit that failed)."""
    msg = str(e)
    if msg in MESSAGES:
        return DevicesRefused(msg)
    if msg in _CONSTRAINTS:
        return DevicesRefused(_CONSTRAINTS[msg])
    return None


@contextmanager
def refusals() -> Iterator[None]:
    """Map a refusal by the database to ``DevicesRefused``; any other error is raised as it is."""
    try:
        yield
    except sqlite3.IntegrityError as e:
        r = refusal(e)
        if r is None:
            raise
        raise r from None


def new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(16)}"


def _name(value: str) -> str:
    v = value.strip()
    if not 1 <= len(v) <= NAME_MAX:
        raise DevicesRefused("invalid")
    return v


def audit(conn: sqlite3.Connection, now: int, actor: str, action: str, *, fleet_id: str | None = None,
          device_id: str | None = None, account_id: str | None = None, assignment_id: str | None = None,
          enrolment_id: str | None = None, job_id: str | None = None, preview_id: str | None = None,
          offer_id: str | None = None, replaced_by_offer_id: str | None = None,
          from_fleet_id: str | None = None) -> int:
    """One audit entry, ids and the time only, in the caller's transaction. Returns its ``seq``."""
    cur = conn.execute("INSERT INTO devices_audit (at, actor, action, fleet_id, device_id, account_id, assignment_id, "
                       "enrolment_id, job_id, preview_id, offer_id, replaced_by_offer_id, from_fleet_id) "
                       "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                       (now, actor, action, fleet_id, device_id, account_id, assignment_id, enrolment_id, job_id,
                        preview_id, offer_id, replaced_by_offer_id, from_fleet_id))
    return int(cur.lastrowid)


# -- broker logins ------------------------------------------------------------------------------------------------

def record_broker_login(conn: sqlite3.Connection, device_id: str, login: str, state: str, now: int) -> None:
    """Record the state of a device's broker login (an upsert), in the caller's write transaction."""
    conn.execute("INSERT INTO devices_broker_logins (device_id, login, state, updated_at) VALUES (?, ?, ?, ?) "
                 "ON CONFLICT (device_id) DO UPDATE SET login = excluded.login, state = excluded.state, "
                 "updated_at = excluded.updated_at", (device_id, login, state, now))


def touch_broker_login(conn: sqlite3.Connection, device_id: str, now: int) -> None:
    """Move a still-pending login removal to the back of the retry order (its attempt failed), in the caller's write
    transaction. A row in any other state is left alone."""
    conn.execute("UPDATE devices_broker_logins SET updated_at = ? WHERE device_id = ? AND state = 'removal_pending'",
                 (now, device_id))


def broker_login_of(conn: sqlite3.Connection, device_id: str) -> str | None:
    """The login recorded for the device, in whatever state, or None."""
    row = conn.execute("SELECT login FROM devices_broker_logins WHERE device_id = ?", (device_id,)).fetchone()
    return None if row is None else row[0]


def devices_without_broker_login(conn: sqlite3.Connection) -> list[str]:
    """Active devices that are enrolled (have an identity) and have no login on record in state ``created``."""
    return [r[0] for r in conn.execute(
        "SELECT d.device_id FROM devices_devices d JOIN devices_identities i ON i.device_id = d.device_id "
        "WHERE d.lifecycle = 'active' AND NOT EXISTS (SELECT 1 FROM devices_broker_logins b "
        "WHERE b.device_id = d.device_id AND b.state = 'created') ORDER BY d.device_id")]


# -- fleets and roles ------------------------------------------------------------------------------------------------

def fleet_exists(conn: sqlite3.Connection, fleet_id: str) -> bool:
    return conn.execute("SELECT 1 FROM devices_fleets WHERE fleet_id = ?", (fleet_id,)).fetchone() is not None


def create_fleet(conn: sqlite3.Connection, name: str, owner_account_id: str, now: int,
                 actor: str = LOCAL_OPERATOR) -> str:
    """A fleet and its first owner, in one transaction (a fleet never exists without an owner)."""
    fleet_id = new_id("flt")
    conn.execute("INSERT INTO devices_fleets (fleet_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
                 (fleet_id, _name(name), now, now))
    conn.execute("INSERT INTO devices_fleet_roles (fleet_id, account_id, role, granted_at) VALUES (?, ?, 'owner', ?)",
                 (fleet_id, owner_account_id, now))
    audit(conn, now, actor, "fleet_created", fleet_id=fleet_id, account_id=owner_account_id)
    return fleet_id


def role_of(conn: sqlite3.Connection, fleet_id: str, account_id: str) -> str | None:
    row = conn.execute("SELECT role FROM devices_fleet_roles WHERE fleet_id = ? AND account_id = ?",
                       (fleet_id, account_id)).fetchone()
    return None if row is None else row[0]


def grant_role(conn: sqlite3.Connection, fleet_id: str, account_id: str, role: str, now: int,
               actor: str = LOCAL_OPERATOR) -> str:
    """Grant ``role`` (a new role row) or change an existing one. Returns ``granted`` or ``changed``. A demotion of
    the last owner is refused by the database (``last_owner``)."""
    if role not in FLEET_ROLES:
        raise ValueError(f"role must be one of {FLEET_ROLES}")
    if not fleet_exists(conn, fleet_id):
        raise DevicesRefused("fleet_not_found")
    held = role_of(conn, fleet_id, account_id)
    if held == role:
        raise DevicesRefused("role_unchanged")
    if held is None:
        with refusals():
            conn.execute("INSERT INTO devices_fleet_roles (fleet_id, account_id, role, granted_at) VALUES (?, ?, ?, ?)",
                         (fleet_id, account_id, role, now))
        action = "fleet_role_granted"
    else:
        with refusals():
            conn.execute("UPDATE devices_fleet_roles SET role = ?, granted_at = ? WHERE fleet_id = ? AND account_id = ?",
                         (role, now, fleet_id, account_id))
        action = "fleet_role_changed"
    audit(conn, now, actor, action, fleet_id=fleet_id, account_id=account_id)
    return action.rsplit("_", 1)[1]


def remove_role(conn: sqlite3.Connection, fleet_id: str, account_id: str, now: int,
                actor: str = LOCAL_OPERATOR) -> None:
    """Remove the account's role in the fleet. The database refuses the last owner (``last_owner``) and an account
    that holds a device of the fleet (``member_assigned``)."""
    if not fleet_exists(conn, fleet_id):
        raise DevicesRefused("fleet_not_found")
    with refusals():
        cur = conn.execute("DELETE FROM devices_fleet_roles WHERE fleet_id = ? AND account_id = ?",
                           (fleet_id, account_id))
    if cur.rowcount == 0:
        raise DevicesRefused("not_in_fleet")
    audit(conn, now, actor, "fleet_role_removed", fleet_id=fleet_id, account_id=account_id)


def fleets_without_owner(conn: sqlite3.Connection) -> list[str]:
    return [r[0] for r in conn.execute(
        "SELECT fleet_id FROM devices_fleets f WHERE NOT EXISTS "
        "(SELECT 1 FROM devices_fleet_roles r WHERE r.fleet_id = f.fleet_id AND r.role = 'owner') ORDER BY fleet_id")]


# -- devices and assignments -----------------------------------------------------------------------------------------

def add_device(conn: sqlite3.Connection, fleet_id: str, role: str, label: str, now: int,
               actor: str = LOCAL_OPERATOR) -> str:
    """A device record in the fleet: no node key, nothing enrolled or reachable."""
    if role not in DEVICE_ROLES:
        raise ValueError(f"role must be one of {DEVICE_ROLES}")
    if not fleet_exists(conn, fleet_id):
        raise DevicesRefused("fleet_not_found")
    device_id = new_id("dev")
    conn.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, created_at, updated_at) "
                 "VALUES (?, ?, ?, ?, ?, ?)", (device_id, fleet_id, role, _name(label), now, now))
    audit(conn, now, actor, "device_registered", fleet_id=fleet_id, device_id=device_id)
    return device_id


_ASSIGN = """
INSERT INTO devices_assignments (assignment_id, device_id, account_id, slot, started_at, started_by)
VALUES (?, ?, ?,
        (WITH slots(s) AS (VALUES (1), (2), (3), (4), (5))
         SELECT min(s) FROM slots WHERE s NOT IN
             (SELECT slot FROM devices_assignments WHERE account_id = ? AND ended_at IS NULL)),
        ?, ?)
"""


def assign(conn: sqlite3.Connection, device_id: str, account_id: str, now: int,
           actor: str = LOCAL_OPERATOR) -> tuple[str, int]:
    """Assign the device to the account, in the lowest free slot, in one statement. Returns (assignment id, slot).
    Every precondition is the database's: the trigger names the reason, the indexes are the guarantee."""
    assignment_id = new_id("asg")
    with refusals():
        conn.execute(_ASSIGN, (assignment_id, device_id, account_id, account_id, now, actor))
    slot = conn.execute("SELECT slot FROM devices_assignments WHERE assignment_id = ?", (assignment_id,)).fetchone()[0]
    return assignment_id, slot


def unassign(conn: sqlite3.Connection, device_id: str, now: int, actor: str = LOCAL_OPERATOR,
             reason: str = "unassigned") -> tuple[str, str]:
    """End the device's live assignment. Returns (assignment id, the account that held it)."""
    if not device_exists(conn, device_id):
        raise DevicesRefused("not_found")
    with refusals():
        row = conn.execute("UPDATE devices_assignments SET ended_at = ?, ended_by = ?, end_reason = ? "
                           "WHERE device_id = ? AND ended_at IS NULL RETURNING assignment_id, account_id",
                           (now, actor, reason, device_id)).fetchone()
    if row is None:
        raise DevicesRefused("not_assigned")
    return row[0], row[1]


def live_assignment(conn: sqlite3.Connection, device_id: str) -> dict | None:
    """The device's live assignment: its id, its account and ``seq``, the assignment table's own increasing row number
    (assignments are history and never deleted, so a later assignment always has a larger one), or None."""
    row = conn.execute("SELECT assignment_id, account_id, rowid FROM devices_assignments "
                       "WHERE device_id = ? AND ended_at IS NULL", (device_id,)).fetchone()
    return None if row is None else {"assignment_id": row[0], "account_id": row[1], "seq": row[2]}


# -- the end of a device's credentials ---------------------------------------------------------------------------------

LIFECYCLE_ACTIONS = {"revoke": "credentials_revoked", "lost": "device_reported_lost", "remove": "device_removed"}
# What a device's lifecycle may be when each change is made, and what it is afterwards (``None``: it stays as it is).
_FROM = {"revoke": ("active",), "lost": ("active", "revoked"), "remove": ("active", "revoked", "lost")}
_TO = {"revoke": "revoked", "lost": "lost", "remove": None}


def lifecycle_after(change: str, before: str) -> str:
    """The state of a device's credentials after a ``revoke``, a report that it is ``lost`` or its ``remove``: a
    removal revokes an active device and leaves a revoked or lost one as it is."""
    return before if _TO[change] is None and before != "active" else (_TO[change] or "revoked")


def end_credentials(conn: sqlite3.Connection, device_id: str, change: str, now: int, actor: str,
                    preview_id: str | None = None) -> dict:
    """A Fleet Owner's removal, revocation or report of loss of a device, in the caller's write transaction. The
    device's credentials end: its live assignment ends (``unassigned``, by ``actor``), its lifecycle becomes the
    ``lifecycle_after`` of the change, its broker login is marked for removal and, for a removal, the device leaves its
    fleet (``removed_at``). One audit entry (ids only: the fleet it was in, the device, the assignee whose
    authorization ended and the preview). The device's revision rises once: by the assignment's end, or by this change
    when it had no assignee. A device whose lifecycle does not allow the change, or that is removed already, is
    ``device_revoked`` or ``not_found``; nothing is changed then. Returns ``fleet``, ``before``, ``after``,
    ``assignee``, ``audit_seq`` and ``revision``."""
    if change not in _FROM:
        raise ValueError(f"change must be one of {tuple(_FROM)}")
    row = conn.execute("SELECT fleet_id, lifecycle, revision FROM devices_devices WHERE device_id = ? "
                       "AND removed_at IS NULL", (device_id,)).fetchone()
    if row is None:
        raise DevicesRefused("not_found")
    fleet, before, rev_before = row
    if before not in _FROM[change]:
        raise DevicesRefused("device_revoked")
    after = lifecycle_after(change, before)
    assignee = live_holder(conn, device_id)
    if assignee is not None:
        unassign(conn, device_id, now, actor)
    conn.execute("UPDATE devices_devices SET lifecycle = ?, removed_at = ?, updated_at = max(updated_at, ?) "
                 "WHERE device_id = ?", (after, now if change == "remove" else None, now, device_id))
    if revision(conn, device_id) == rev_before:  # no assignment ended: the change itself raises the revision
        bump_revision(conn, device_id, now)
    login = conn.execute("SELECT login FROM devices_broker_logins WHERE device_id = ? "
                         "AND state IN ('created', 'removal_pending')", (device_id,)).fetchone()
    if login is not None:
        record_broker_login(conn, device_id, login[0], "removal_pending", now)
    seq = audit(conn, now, actor, LIFECYCLE_ACTIONS[change], fleet_id=fleet, device_id=device_id, account_id=assignee,
                preview_id=preview_id)
    return {"fleet": fleet, "before": before, "after": after, "assignee": assignee, "audit_seq": seq,
            "revision": revision(conn, device_id)}


# -- a move to another fleet -------------------------------------------------------------------------------------------

def may_hold(conn: sqlite3.Connection, fleet_id: str, account_id: str) -> bool:
    """Whether the account may hold a device of the fleet: an active owner or member of it."""
    return conn.execute("SELECT 1 FROM devices_v_fleet_principals WHERE fleet_id = ? AND account_id = ?",
                        (fleet_id, account_id)).fetchone() is not None


def move(conn: sqlite3.Connection, device_id: str, fleet_id: str, now: int, actor: str,
         preview_id: str | None = None) -> dict:
    """A Fleet Owner's move of a device to ``fleet_id``, in the caller's write transaction: its fleet, its revision (once)
    and one audit entry that names both fleets. Its credentials, its presence and its assignment stay, so an assignee who
    may not hold a device of the destination is refused (``user_not_in_fleet``). A removed device, or one that is not
    there, is ``not_found``; one whose credentials ended is ``device_revoked``. Returns ``fleet`` (the one it left),
    ``audit_seq`` and ``revision``."""
    row = conn.execute("SELECT fleet_id, lifecycle FROM devices_devices WHERE device_id = ? AND removed_at IS NULL",
                       (device_id,)).fetchone()
    if row is None:
        raise DevicesRefused("not_found")
    if row[1] != "active":
        raise DevicesRefused("device_revoked")
    assignee = live_holder(conn, device_id)
    if assignee is not None and not may_hold(conn, fleet_id, assignee):
        raise DevicesRefused("user_not_in_fleet")
    conn.execute("UPDATE devices_devices SET fleet_id = ? WHERE device_id = ?", (fleet_id, device_id))
    rev = bump_revision(conn, device_id, now)
    seq = audit(conn, now, actor, "device_moved", fleet_id=fleet_id, from_fleet_id=row[0], device_id=device_id,
                preview_id=preview_id)
    return {"fleet": row[0], "audit_seq": seq, "revision": rev}


# -- the audit log ---------------------------------------------------------------------------------------------------

_AUDIT_COLS = ("seq", "at", "actor", "action", "fleet_id", "device_id", "account_id", "assignment_id",
               "enrolment_id", "job_id", "preview_id", "offer_id", "replaced_by_offer_id", "from_fleet_id")


def audit_entries(conn: sqlite3.Connection, *, fleet_id: str | None = None,
                  device_id: str | None = None) -> list[dict]:
    """The audit log in order, all of it or one fleet's or one device's: ids and times only. The entry of a move is
    in the log of the fleet the device left and of the one it joined (``dm-audit-read``)."""
    sql = f"SELECT {', '.join(_AUDIT_COLS)} FROM devices_audit"
    args: tuple = ()
    if fleet_id is not None:
        sql, args = sql + " WHERE fleet_id = ? OR from_fleet_id = ?", (fleet_id, fleet_id)
    elif device_id is not None:
        sql, args = sql + " WHERE device_id = ?", (device_id,)
    return [dict(zip(_AUDIT_COLS, r)) for r in conn.execute(sql + " ORDER BY seq", args)]


# -- caller-scoped reads ---------------------------------------------------------------------------------------------

def devices_page(conn: sqlite3.Connection, scope_sql: str, scope_params: tuple, after: str,
                 n: int) -> list[tuple]:
    """Up to ``n`` devices after the key ``after``, in key order, of those the scope subquery names: scoped in this
    query, never filtered afterwards, so a page is full whenever more devices in scope exist."""
    return conn.execute(
        "SELECT d.device_id, d.role, d.label, d.updated_at, d.lifecycle, i.device_id IS NOT NULL, e.hello "
        "FROM devices_devices d LEFT JOIN devices_identities i ON i.device_id = d.device_id "
        "LEFT JOIN devices_enrolments e ON e.enrolment_id = i.enrolment_id "
        f"WHERE d.removed_at IS NULL AND d.device_id IN ({scope_sql}) AND d.device_id > ? ORDER BY d.device_id LIMIT ?",
        (*scope_params, after, n)).fetchall()


def device_exists(conn: sqlite3.Connection, device_id: str) -> bool:
    """A device in a fleet: a removed device is in no answer."""
    return conn.execute("SELECT 1 FROM devices_devices WHERE device_id = ? AND removed_at IS NULL",
                        (device_id,)).fetchone() is not None


def live_holder(conn: sqlite3.Connection, device_id: str) -> str | None:
    """The account the device is assigned to now (a live assignment), or None."""
    row = conn.execute("SELECT account_id FROM devices_assignments WHERE device_id = ? AND ended_at IS NULL",
                       (device_id,)).fetchone()
    return None if row is None else row[0]


# -- presence and a device's facts -----------------------------------------------------------------------------------

PRESENCE_SOURCES = ("device", "connector")
# contracts/broker/v1, "Presence": a device republishes its live status every 300 s; with no live status for more than
# twice that it is offline. A Connector sends its status on connect and change only, so its status does not go stale;
# its will (``online: false``) ends it.
PRESENCE_STALE_S = 600


def record_presence(conn: sqlite3.Connection, device_id: str, online: bool, source: str, broker: str,
                    now: int) -> str:
    """Record a live status the Backend received now, in the caller's write transaction. Returns ``recorded`` or
    ``ignored``: a status of a revoked or lost device (``dm-revoked``), one older than the one held, or an ``online: false`` from another broker than the one the device
    was last seen online on (a late offline from the old broker never overrides the new online). A retained copy is
    not a live status and is never passed here."""
    if source not in PRESENCE_SOURCES:
        raise ValueError(f"source must be one of {PRESENCE_SOURCES}")
    if not isinstance(broker, str) or not 1 <= len(broker) <= NAME_MAX:
        raise ValueError("a broker name is 1 to 64 characters")
    row = conn.execute("SELECT lifecycle FROM devices_devices WHERE device_id = ? AND removed_at IS NULL",
                       (device_id,)).fetchone()
    if row is None:
        raise DevicesRefused("not_found")
    if row[0] != "active":
        return "ignored"
    held = conn.execute("SELECT online, broker, live_at FROM devices_presence WHERE device_id = ?",
                        (device_id,)).fetchone()
    if held is not None:
        if now < held[2]:
            return "ignored"
        if not online and held[0] == 1 and held[1] != broker:
            return "ignored"
    conn.execute("INSERT INTO devices_presence (device_id, online, source, broker, live_at) VALUES (?, ?, ?, ?, ?) "
                 "ON CONFLICT (device_id) DO UPDATE SET online = excluded.online, source = excluded.source, "
                 "broker = excluded.broker, live_at = excluded.live_at",
                 (device_id, int(bool(online)), source, broker, now))
    return "recorded"


def record_authority(conn: sqlite3.Connection, device_id: str, record: dict, now: int) -> None:
    """What the device says it holds of the Deployment's authority, in the caller's write transaction: the latest word
    replaces the one before, a lower revision included (a device can be reset). ``record`` is ``state`` and, for a
    provisioned device, ``deployment_id``, ``authority_epoch`` and ``authority_revision``; the table refuses another
    shape."""
    if not device_exists(conn, device_id):
        raise DevicesRefused("not_found")
    conn.execute("INSERT INTO devices_authority (device_id, state, deployment_id, authority_epoch, authority_revision, "
                 "seen_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (device_id) DO UPDATE SET state = excluded.state, "
                 "deployment_id = excluded.deployment_id, authority_epoch = excluded.authority_epoch, "
                 "authority_revision = excluded.authority_revision, seen_at = excluded.seen_at",
                 (device_id, record["state"], record.get("deployment_id"), record.get("authority_epoch"),
                  record.get("authority_revision"), now))


def authority_record(conn: sqlite3.Connection, device_id: str) -> dict | None:
    """The record ``record_authority`` last wrote for the device, with ``seen_at``, or None when it was never read."""
    row = conn.execute("SELECT state, deployment_id, authority_epoch, authority_revision, seen_at FROM "
                       "devices_authority WHERE device_id = ?", (device_id,)).fetchone()
    return None if row is None else dict(zip(
        ("state", "deployment_id", "authority_epoch", "authority_revision", "seen_at"), row))


def end_sightings(conn: sqlite3.Connection, broker: str, now: int) -> int:
    """Every device last seen online on ``broker`` is offline now, in the caller's write transaction: what said so has
    ended. Returns how many."""
    return conn.execute("UPDATE devices_presence SET online = 0, live_at = max(live_at, ?) WHERE broker = ? AND online = 1",
                        (now, broker)).rowcount


def online_now(conn: sqlite3.Connection, device_id: str, now: int) -> bool:
    """The device's own link is up now: its last live status said online, and, for the firmware's own status, it
    arrived within ``PRESENCE_STALE_S``. No status at all is offline."""
    row = conn.execute("SELECT online, source, live_at FROM devices_presence WHERE device_id = ?",
                       (device_id,)).fetchone()
    if row is None or row[0] != 1:
        return False
    return row[1] == "connector" or now - row[2] <= PRESENCE_STALE_S


def presence(conn: sqlite3.Connection, device_id: str, now: int) -> dict | None:
    """The last live status held for the device, or None when there is none: ``online`` by the presence rule now,
    ``said_online`` (what the status said), ``source``, ``broker`` (the one it came on) and ``live_at``."""
    row = conn.execute("SELECT online, source, broker, live_at FROM devices_presence WHERE device_id = ?",
                       (device_id,)).fetchone()
    if row is None:
        return None
    return {"online": online_now(conn, device_id, now), "said_online": row[0] == 1, "source": row[1],
            "broker": row[2], "live_at": row[3]}


def reachability(held: dict | None, lifecycle: str) -> str:
    """The Reader API's word for a held presence (``presence``): ``unknown`` when no live status was ever received,
    ``stale`` when the last one said online and no longer counts, else what it said. A device whose credentials are not
    accepted is ``offline`` once heard, as it is never online."""
    if held is None:
        return "unknown"
    if not held["said_online"] or lifecycle != "active":
        return "offline"
    return "online" if held["online"] else "stale"


def said_version(hello: str | None) -> str | None:
    """The firmware version of a ``hello`` as the device reported it when it enrolled, or None when it named none."""
    version = json.loads(hello).get("firmware_version") if hello else None
    return version if isinstance(version, str) and version else None


def enrolled_hello(conn: sqlite3.Connection, device_id: str) -> str | None:
    """What the device said of itself at its enrolment (its ``hello``, as JSON), or None for one not enrolled."""
    row = conn.execute("SELECT e.hello FROM devices_identities i JOIN devices_enrolments e ON e.enrolment_id = "
                       "i.enrolment_id WHERE i.device_id = ?", (device_id,)).fetchone()
    return None if row is None else row[0]


def device_facts(conn: sqlite3.Connection, device_id: str, now: int) -> dict | None:
    """What the device is now, read in one place: its ``fleet``, ``role`` and ``lifecycle`` from its record,
    ``online`` by the presence rule, the fleet's ``owners`` and its ``assigned`` user (active accounts only, through
    the module's principals view), ``broker_login`` (None, or the state of its broker login: ``created``,
    ``removal_pending`` or ``removed``), or None when there is no such device."""
    row = conn.execute("SELECT fleet_id, role, lifecycle FROM devices_devices WHERE device_id = ? "
                       "AND removed_at IS NULL", (device_id,)).fetchone()
    if row is None:
        return None
    owners = [r[0] for r in conn.execute(
        "SELECT account_id FROM devices_v_fleet_principals WHERE fleet_id = ? AND principal = 'fleet_owner' "
        "ORDER BY account_id", (row[0],))]
    held = conn.execute("SELECT account_id FROM devices_v_principals WHERE device_id = ? AND principal = "
                        "'assigned_user'", (device_id,)).fetchone()
    login = conn.execute("SELECT state FROM devices_broker_logins WHERE device_id = ?", (device_id,)).fetchone()
    return {"fleet": row[0], "role": row[1], "lifecycle": row[2], "online": online_now(conn, device_id, now),
            "owners": owners, "assigned": None if held is None else held[0],
            "broker_login": None if login is None else login[0]}


def device_row(conn: sqlite3.Connection, device_id: str) -> tuple[int, int] | None:
    """(revision, created_at) of the device's record now, or None when there is no such device."""
    return conn.execute("SELECT revision, created_at FROM devices_devices WHERE device_id = ? AND removed_at IS NULL",
                        (device_id,)).fetchone()


def fleet_device_ids(conn: sqlite3.Connection, fleet_id: str, after: str, n: int) -> list[str]:
    """Up to ``n`` ids of the fleet's devices after ``after``, in id order (by code unit). The fleet is in the query,
    so a page never holds a device of another fleet; a device added between two pages is on the page its id falls on."""
    return [r[0] for r in conn.execute(
        "SELECT device_id FROM devices_devices WHERE fleet_id = ? AND removed_at IS NULL AND device_id > ? "
        "ORDER BY device_id LIMIT ?",
        (fleet_id, after, n))]


def capabilities(conn: sqlite3.Connection, device_id: str) -> list[str]:
    """What the device advertised in the hello it enrolled with (its capability names, in the order it listed them),
    or an empty list for a device with no completed enrolment on record: nothing it did not say is assumed."""
    row = conn.execute("SELECT hello FROM devices_enrolments WHERE device_id = ? AND state = 'completed' "
                       "ORDER BY seq DESC LIMIT 1", (device_id,)).fetchone()
    if row is None or row[0] is None:
        return []
    try:
        caps = json.loads(row[0]).get("capabilities")
    except (ValueError, AttributeError):
        return []
    return [c for c in caps if isinstance(c, str)] if isinstance(caps, list) else []


def revision(conn: sqlite3.Connection, device_id: str) -> int | None:
    """The device's revision as its record holds it now (raised by every assignment start and end, and by
    ``bump_revision``), or None when there is no such device."""
    row = conn.execute("SELECT revision FROM devices_devices WHERE device_id = ?", (device_id,)).fetchone()
    return None if row is None else int(row[0])


def bump_revision(conn: sqlite3.Connection, device_id: str, now: int) -> int:
    """A change the Backend made to the device that its readers must see as one: its revision rises by one."""
    conn.execute("UPDATE devices_devices SET revision = revision + 1, updated_at = max(updated_at, ?) "
                 "WHERE device_id = ?", (now, device_id))
    return int(revision(conn, device_id))


# -- the Backend import ------------------------------------------------------------------------------------------

IMPORT_ACTOR = "backend import"
IMPORT_DEVICE_ROLES = ("companion", "repeater", "room_server", "unknown")


def clean_name(value: str) -> str | None:
    """A fleet name or device label as the core keeps it (trimmed, 1 to ``NAME_MAX`` characters), or None."""
    v = value.strip()
    return v if 1 <= len(v) <= NAME_MAX else None


def import_fleet(conn: sqlite3.Connection, name: str, owner_account_id: str, created_at: int, now: int) -> str:
    """A fleet with its first owner, kept with the time the source created it; its audit entry is at ``now``."""
    fleet_id = create_fleet(conn, name, owner_account_id, now, actor=IMPORT_ACTOR)
    conn.execute("UPDATE devices_fleets SET created_at = ?, updated_at = ? WHERE fleet_id = ?",
                 (created_at, created_at, fleet_id))
    conn.execute("UPDATE devices_fleet_roles SET granted_at = ? WHERE fleet_id = ? AND account_id = ?",
                 (created_at, fleet_id, owner_account_id))
    return fleet_id


def import_role(conn: sqlite3.Connection, fleet_id: str, account_id: str, role: str, since: int, now: int) -> bool:
    """The account's role in the fleet. A role held already (whichever it is) is kept: False. True when granted."""
    if role_of(conn, fleet_id, account_id) is not None:
        return False
    grant_role(conn, fleet_id, account_id, role, now, actor=IMPORT_ACTOR)
    conn.execute("UPDATE devices_fleet_roles SET granted_at = ? WHERE fleet_id = ? AND account_id = ?",
                 (since, fleet_id, account_id))
    return True


def import_device(conn: sqlite3.Connection, fleet_id: str, role: str, label: str, created_at: int, now: int) -> str:
    """A device record (``active``; the caller revokes it after its assignments are replayed), no node key."""
    if role not in IMPORT_DEVICE_ROLES:
        raise ValueError(f"role must be one of {IMPORT_DEVICE_ROLES}")
    if not fleet_exists(conn, fleet_id):
        raise DevicesRefused("fleet_not_found")
    device_id = new_id("dev")
    conn.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, created_at, updated_at) "
                 "VALUES (?, ?, ?, ?, ?, ?)", (device_id, fleet_id, role, _name(label), created_at, created_at))
    audit(conn, now, IMPORT_ACTOR, "device_registered", fleet_id=fleet_id, device_id=device_id)
    return device_id


def import_revoke(conn: sqlite3.Connection, device_id: str) -> None:
    """Mark an imported device ``revoked``. Its assignments stay as they are."""
    conn.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (device_id,))


def assignment_skip(conn: sqlite3.Connection, device_id: str, account_id: str) -> str | None:
    """Why an imported assignment cannot be replayed (the trigger's own reasons), or None when it can."""
    row = conn.execute("SELECT fleet_id, role, lifecycle FROM devices_devices WHERE device_id = ?",
                       (device_id,)).fetchone()
    if row is None:
        return "not_found"
    if row[2] != "active":
        return "device_revoked"
    if row[1] != "companion":
        return "unsupported"
    if role_of(conn, row[0], account_id) is None:
        return "user_not_in_fleet"
    return None


def import_assignment(conn: sqlite3.Connection, device_id: str, account_id: str, started_at: int, started_by: str,
                      ended_at: int | None, ended_by: str | None) -> str:
    """An assignment as the source had it: started, and ended at once when the source's was revoked, in the lowest
    free slot. The database's own rules refuse it (``DevicesRefused``), the five-device limit included."""
    assignment_id = new_id("asg")
    with refusals():
        conn.execute(_ASSIGN, (assignment_id, device_id, account_id, account_id, started_at, started_by))
        if ended_at is not None:
            conn.execute("UPDATE devices_assignments SET ended_at = ?, ended_by = ?, end_reason = 'unassigned' "
                         "WHERE assignment_id = ?", (ended_at, ended_by or IMPORT_ACTOR, assignment_id))
    return assignment_id
