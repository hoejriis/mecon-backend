"""The capability resolver (core/README.md, "Devices and access"): the one place the core decides what a caller may do.

- ``CAPABILITIES``: each capability's resource kind, the principals allowed to use it, whether it can return
  content (message text, keys or another person's private data) and whether this core serves it yet.
- ``authorize(conn, ref, capability, resource_id)``: re-checks the caller's session against the tables, then the
  capability and the caller's principals toward the resource. Deny by default: an unknown or unserved capability is
  ``unavailable``; a relation without permission is ``forbidden``; no relation, or no such resource, is
  ``not_found``. A read error is ``CoreUnavailable``, never an allow. Only this module makes an ``Allowed``.
- ``scope(conn, allowed)``: the SQL subquery (and its parameters) a list joins, so a list is scoped in its query.
- ``areas(conn, account_id)``: the area capabilities ``/lookup`` reports. ``devices`` and ``events`` come from the same
  table and the same decision; ``fleet`` and ``admin`` are role facts of the account, read now (see ``areas``).
- ``Cursors``: list cursors, MACed under a key derived from ``identity.hmac_key_file`` and bound to the list and the
  account; a foreign or changed cursor is ``InvalidCursor`` (422 ``invalid``).
- ``core_operation``: how a caller-scoped route is declared. It checks the service token, the body, that the core
  can answer, then calls ``authorize`` and hands the ``Allowed`` to the operation.

An agent token (contracts/access-tokens/v1) is a second kind of caller: the session lookup answers its id as the
``session_ref``, and ``authorize`` re-checks the token live (``tokens.api.live_agent``) on every call that carries it,
then narrows the caller to the token's areas and access, and to its fleet when it names one.

It is framework code: of the modules it imports only ``identity.api`` and ``tokens.api``, and it reads the ``devices``
module only through that module's views (``devices_v_principals``, ``devices_v_fleet_principals``).
"""
from __future__ import annotations

import base64
import binascii
import dataclasses
import hashlib
import hmac
import json
import sqlite3
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal

from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from .config import read_secret_file
from .errors import CoreUnavailable
from .identity import api as identity_api
from .tokens import api as tokens_api

# -- the capability table -------------------------------------------------------------------------------------------

# ``self`` is the caller toward their own account. ``fleet_member`` is a relation and never a permission: no row
# allows it. An Instance Admin's relation to every device and fleet comes from the account flag, not a view row.
PRINCIPALS = frozenset({"assigned_user", "enrolee", "fleet_owner", "fleet_member", "instance_admin", "self"})
RESOURCE_KINDS = frozenset({"device", "fleet", "account", "enrolment", "instance"})  # instance: the whole instance


@dataclass(frozen=True)
class Capability:
    name: str
    resource: str             # device, fleet, account or enrolment
    allow: frozenset[str]     # the principals that may use it; empty allows no one
    content: bool             # can return message text, keys or another person's private data
    served: bool              # this core serves an operation behind it
    source: str               # where the row comes from: "core" or "device-management" (its profile.json)
    area: str | None = None   # the session-lookup area an agent token must hold to use it; None: no token may
    write: bool = False       # it changes something: an agent token needs ``write`` access, and the use is audited


def _rows(*rows: Capability) -> dict[str, Capability]:
    table = {}
    for r in rows:
        if r.name in table:
            raise ValueError(f"capability {r.name} is declared twice")
        if r.resource not in RESOURCE_KINDS or not r.allow <= PRINCIPALS:
            raise ValueError(f"capability {r.name}: unknown resource kind or principal")
        table[r.name] = r
    return table


# The device-management operations that change something; the others read.
_DM_WRITES = frozenset({
    "enrolment.create", "enrolment.complete", "firmware.update", "device.assign", "device.unassign", "config.apply",
    "region.set", "power.saving", "device.reboot", "device.move", "device.remove", "device.revoke",
    "device.report_lost", "console.run", "device.offer", "device.offer_withdraw", "fleet.health_policy",
})


# The device-management operations this core serves: enrolment (``devices.enrolment``), the two reads of a device and
# of a fleet's devices and the list of a device's offers (``devices.reads``), the fleet reads (``fleets.reads``; ``device.read`` is also the row
# ``getCapabilities`` is decided on) and the changes that make no job: a device's removal, revocation and report of
# loss, its move to another fleet, an offer of it to an account or an address and the withdrawal of one (``jobs.dm``). The others are not yet.
_DM_SERVED = frozenset({"enrolment.create", "enrolment.complete", "enrolment.read", "device.read", "fleet.inventory",
                        "fleets.list", "fleet.accounts", "device.remove", "device.revoke", "device.report_lost",
                        "device.offer", "device.offer_withdraw", "offers.list", "device.move"})


def _dm(name: str, resource: str, *allow: str) -> Capability:
    """A device-management row (contracts/device-management/v1/profile.json, ``operations``), served once its
    operation is (``_DM_SERVED``). Its area is ``fleet``."""
    return Capability(name, resource, frozenset(allow), content=False, served=name in _DM_SERVED,
                      source="device-management", area="fleet", write=name in _DM_WRITES)


CAPABILITIES: dict[str, Capability] = _rows(
    # reader-core: the caller's own devices (listDevices) and events (readEvents, with the device rows of its feed).
    Capability("devices.list", "device", frozenset({"assigned_user"}), content=False, served=True, source="core",
               area="devices"),
    Capability("events.read", "account", frozenset({"self"}), content=False, served=True, source="core",
               area="events"),
    Capability("events.device_status", "device", frozenset({"assigned_user"}), content=False, served=True,
               source="core", area="events"),
    # reader-core: the message history of the caller's own devices (listConversations, getConversation, listMessages)
    # and the caller's read mark (markConversationRead). Message text: the assignee only. ``messaging.read`` also reads
    # the caller's own identities (listIdentities), with these devices as the Companions it names.
    Capability("messaging.read", "device", frozenset({"assigned_user"}), content=True, served=True, source="core",
               area="messaging"),
    Capability("messaging.mark_read", "device", frozenset({"assigned_user"}), content=True, served=True,
               source="core", area="messaging", write=True),
    # reader-core: a send as an identity carried by the caller's own device (createSendAttempt) and the state of the
    # caller's own attempts (getSendAttempt). The assignee only; an agent token needs the ``send`` area.
    Capability("messaging.send", "device", frozenset({"assigned_user"}), content=True, served=True, source="core",
               area="send", write=True),
    Capability("messaging.send_read", "device", frozenset({"assigned_user"}), content=True, served=True,
               source="core", area="send"),
    # access-tokens: mint, list and revoke, the caller's own act at a browser session. No area: no token reaches it.
    Capability("tokens.manage", "account", frozenset({"self"}), content=False, served=True, source="core"),
    # native coverage credentials (Reader API draft 22): the caller's own sources. The reads take an agent token with
    # the ``observations`` area; the writes mint, change and end a credential that writes data, so no token reaches
    # them (no area). Both are served only while the core's ``[coverage_sources]`` capability is on.
    Capability("coverage_sources.read", "account", frozenset({"self"}), content=False, served=True, source="core",
               area="observations"),
    Capability("coverage_sources.write", "account", frozenset({"self"}), content=False, served=True, source="core",
               write=True),
    # native push tokens (Reader API draft 28): the caller's own registrations, bound to the session. No area: an agent
    # token has no session, so no token reaches it.
    Capability("push_native.manage", "account", frozenset({"self"}), content=False, served=True, source="core"),
    # app diagnostics (Reader API draft 29): the caller's own session sends records about the app. No area: an agent token
    # has no session, so no token reaches it.
    Capability("diagnostics.submit", "account", frozenset({"self"}), content=False, served=True, source="core",
                write=True),
    # device assignment offers (reader-core draft 22): the offers made to the caller, and their answer. No area: an answer
    # is a person's own act, so no token reaches it. Served only while the core's ``[assignment_offers]`` is on.
    Capability("assignment_offers.read", "account", frozenset({"self"}), content=False, served=True, source="core"),
    Capability("assignment_offers.answer", "account", frozenset({"self"}), content=False, served=True, source="core",
               write=True),
    # endpoint discovery (reader-core draft 18): a grant for the caller's own session. A grant is a credential that makes a
    # session, so no area: no agent token reaches it.
    Capability("endpoints.grant", "account", frozenset({"self"}), content=False, served=True, source="core"),
    # offline leases: a lease for the caller's own session, and the public keys that verify leases. No area: a lease
    # outlives what authorized it, so no agent token reaches it.
    Capability("leases.issue", "account", frozenset({"self"}), content=False, served=True, source="core"),
    Capability("leases.keys", "account", frozenset({"self"}), content=False, served=True, source="core"),
    # device-management v1's job operations (jobs.dm): the change of a device a Fleet Owner previews and applies (every
    # operation the preview names is a Fleet Owner's in the profile's allowlist, so one row decides them all), and the
    # caller's own jobs. None is a row of the profile, so none is checked against it.
    Capability("device.change", "device", frozenset({"fleet_owner"}), content=False, served=True, source="core",
               area="fleet", write=True),
    # the fleet a device is moved to (``dm-move``): an owner of it alone, looked up as any fleet is.
    Capability("fleet.move_into", "fleet", frozenset({"fleet_owner"}), content=False, served=True, source="core",
               area="fleet", write=True),
    Capability("jobs.read", "account", frozenset({"self"}), content=False, served=True, source="core", area="fleet"),
    Capability("jobs.cancel", "account", frozenset({"self"}), content=False, served=True, source="core", area="fleet",
               write=True),
    # identity custody: the status view of a device's identity key custody (no key material in it). No area: no agent
    # token reaches it. Served only while the core has a ``[custody]``.
    Capability("custody.status", "device", frozenset({"assigned_user", "fleet_owner", "instance_admin"}),
               content=False, served=True, source="core"),
    # admin-api getBrokerStatus: the brokers this core is attached to, the Instance Admin's alone. The resource is the
    # instance: only the Instance Admin flag, read on this call, reaches it. An agent token needs the ``admin`` area,
    # and one that names a fleet is refused: the status is of the whole Deployment.
    Capability("brokers.read", "instance", frozenset({"instance_admin"}), content=False, served=True, source="core",
               area="admin"),
    # admin-api readEvents: the core's own last log events, the Instance Admin's alone. The resource is the instance: only
    # the Instance Admin flag, read on this call, reaches it. An agent token needs the ``admin`` area and no fleet.
    Capability("instance_events.read", "instance", frozenset({"instance_admin"}), content=False, served=True,
               source="core", area="admin"),
    # admin-api: the public observation sources, the Instance Admin's alone (listSources, createSource and the
    # source.pause and source.resume actions). The resource is the instance: only the Instance Admin flag, read on
    # this call, reaches it; a Fleet Owner or any other account is ``forbidden``. No area: no agent token reaches it.
    Capability("sources.read", "instance", frozenset({"instance_admin"}), content=False, served=True, source="core"),
    Capability("sources.write", "instance", frozenset({"instance_admin"}), content=False, served=True, source="core",
               write=True),
    # The Deployment's retention (admin-api getRetention; settings-scopes previewChanges and applyChanges on its two
    # keys): the Instance Admin's alone, by the same check. No area: no agent token reaches it.
    Capability("retention.read", "instance", frozenset({"instance_admin"}), content=False, served=True, source="core"),
    Capability("retention.write", "instance", frozenset({"instance_admin"}), content=False, served=True, source="core",
               write=True),
    # device-management v1, principal for principal as its profile's allowlist
    _dm("enrolment.create", "fleet", "fleet_owner"),
    _dm("enrolment.complete", "enrolment", "enrolee"),
    _dm("enrolment.read", "enrolment", "enrolee", "fleet_owner"),
    _dm("device.read", "device", "assigned_user", "fleet_owner"),
    _dm("releases.list", "device", "fleet_owner"),
    _dm("audit.read", "fleet", "fleet_owner"),
    _dm("health.read", "device", "assigned_user", "fleet_owner"),
    _dm("diagnostics.read", "device", "fleet_owner"),
    _dm("logs.read", "device", "fleet_owner"),
    _dm("firmware.update", "device", "fleet_owner"),
    _dm("device.assign", "device", "fleet_owner"),
    _dm("device.unassign", "device", "fleet_owner"),
    _dm("fleets.list", "account", "fleet_owner"),
    _dm("fleet.inventory", "fleet", "fleet_owner"),
    _dm("fleet.accounts", "fleet", "fleet_owner"),
    _dm("config.read", "device", "fleet_owner"),
    _dm("config.apply", "device", "fleet_owner"),
    _dm("region.set", "device", "fleet_owner"),
    _dm("power.saving", "device", "fleet_owner"),
    _dm("device.reboot", "device", "fleet_owner"),
    _dm("device.move", "device", "fleet_owner"),
    _dm("device.remove", "device", "fleet_owner"),
    _dm("device.revoke", "device", "fleet_owner"),
    _dm("device.report_lost", "device", "fleet_owner"),
    _dm("console.run", "device", "fleet_owner"),
    _dm("logtail.subscribe", "device", "fleet_owner"),
    _dm("device.offer", "device", "fleet_owner"),
    _dm("device.offer_withdraw", "device", "fleet_owner"),
    _dm("offers.list", "device", "fleet_owner"),
    _dm("fleet.health_policy", "fleet", "fleet_owner"),
)

# The areas of session-lookup's ``capabilities`` and the capability behind each. An area with no capability is not
# served by this core. ``fleet`` and ``admin`` are optional members; the others the contract requires.
AREAS: dict[str, str | None] = {
    "devices": "devices.list",
    "messaging": None,
    "send": None,
    "events": "events.read",
    "observations": None,
    "fleet": None,   # a role fact (``ROLE_AREAS``), not a served capability
    "admin": None,   # a role fact (``ROLE_AREAS``), not a served capability
}

# The areas that report a role of the account, not a capability the core serves (reader-api ``capabilities.fleet`` and
# ``capabilities.admin``, session-lookup draft 4). They are advisory: nothing is authorized by them.
ROLE_AREAS = frozenset({"fleet", "admin"})

# -- the decision ---------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class CallerRef:
    """What the facade sends: reader-core's ``caller``."""
    user_id: str
    session_ref: str


@dataclass(frozen=True)
class Allowed:
    """A decision to allow. Made only inside this module."""
    account_id: str
    instance_admin: bool       # read from the accounts table on this call, never from a cache
    capability: str
    resource_id: str | None
    principals: frozenset[str]
    token: tokens_api.AgentGrant | None = None  # the agent token the caller presented, checked live on this call


Reason = Literal["session_ended", "not_found", "forbidden", "unavailable"]


class Refused(Exception):
    """A refusal. It carries a reason and nothing else."""

    def __init__(self, reason: Reason) -> None:
        super().__init__(reason)
        self.reason = reason


def _held(conn: sqlite3.Connection, who: identity_api.Standing, kind: str, resource_id: str) -> set[str]:
    """The principals the account holds toward the resource now. Missing and unrelated take the same query."""
    if kind == "device":
        held = {r[0] for r in conn.execute(
            "SELECT principal FROM devices_v_principals WHERE account_id = ? AND device_id = ?",
            (who.account_id, resource_id))}
        exists = "SELECT 1 FROM devices_v_principals WHERE device_id = ? LIMIT 1"
    elif kind == "fleet":
        held = {r[0] for r in conn.execute(
            "SELECT principal FROM devices_v_fleet_principals WHERE account_id = ? AND fleet_id = ?",
            (who.account_id, resource_id))}
        exists = "SELECT 1 FROM devices_v_fleet_principals WHERE fleet_id = ? LIMIT 1"
    elif kind == "account":
        if resource_id != who.account_id:
            return set()
        held = {"self"}
        if conn.execute("SELECT 1 FROM devices_v_fleet_principals WHERE account_id = ? AND principal = 'fleet_owner' "
                        "LIMIT 1", (who.account_id,)).fetchone():
            held.add("fleet_owner")
        exists = None
    else:  # a kind this core resolves nothing of yet (an enrolment): no relation
        return set()
    if who.instance_admin and (exists is None or conn.execute(exists, (resource_id,)).fetchone()):
        held.add("instance_admin")
    return held


def _decide(conn: sqlite3.Connection, who: identity_api.Standing, row: Capability,
            resource_id: str | None) -> Allowed:
    if not row.allow:
        raise Refused("not_found")
    if row.resource == "instance":
        # The instance has no row to find: the caller holds ``instance_admin`` toward it exactly while its Instance Admin
        # flag is set (``who`` reads it on this call), and an account without it is refused ``forbidden``, never shown
        # a list. Checked before the list path below, which trusts ``scope`` to narrow and would otherwise allow it.
        granted = row.allow & ({"instance_admin"} if who.instance_admin else set())
        if not granted:
            raise Refused("forbidden")
        return Allowed(who.account_id, who.instance_admin, row.name, None, frozenset(granted))
    if resource_id is None and row.resource == "account":
        resource_id = who.account_id  # the caller's own account
    if resource_id is None:
        # A list: the caller may ask, and ``scope`` keeps it to the rows the allowed principals reach.
        return Allowed(who.account_id, who.instance_admin, row.name, None, row.allow)
    held = _held(conn, who, row.resource, resource_id)
    granted = held & row.allow
    if granted:
        return Allowed(who.account_id, who.instance_admin, row.name, resource_id, frozenset(granted))
    if held:
        raise Refused("forbidden")
    raise Refused("not_found")


def write_allowed(grant: tokens_api.AgentGrant, row: Capability) -> bool:
    """Whether an agent token's access reaches ``row``: a row that writes needs ``write`` access."""
    return not row.write or grant.access == "write"


def _narrow(conn: sqlite3.Connection, grant: tokens_api.AgentGrant, row: Capability, resource_id: str | None) -> None:
    """An agent token reaches only its areas (``forbidden`` outside them), writes only with ``write`` access, and,
    when it names a fleet, no resource outside that fleet (``not_found``) and not the whole instance (``forbidden``)."""
    if row.area is None or row.area not in grant.areas:
        raise Refused("forbidden")
    if not write_allowed(grant, row):
        raise Refused("forbidden")
    if grant.fleet_id is not None and row.resource == "instance":
        raise Refused("forbidden")  # the whole instance is outside any one fleet
    if grant.fleet_id is None or resource_id is None:
        return
    if row.resource == "device" and not tokens_api.device_in_fleet(conn, resource_id, grant.fleet_id):
        raise Refused("not_found")
    if row.resource == "fleet" and resource_id != grant.fleet_id:
        raise Refused("not_found")


def authorize(conn: sqlite3.Connection, ref: CallerRef, capability: str, resource_id: str | None = None, *,
              now: int | None = None) -> Allowed:
    """Allow ``ref`` to use ``capability`` on ``resource_id`` (None for a list), or raise ``Refused``.

    The session is re-checked against the tables on every call (``session_ended``), then the capability
    (``unavailable`` when it is unknown or not served), then the caller's principals (``forbidden`` for a relation
    without permission, ``not_found`` for none). A read error raises ``CoreUnavailable``."""
    now = int(time.time()) if now is None else now
    try:
        who = identity_api.live_caller(conn, ref.user_id, ref.session_ref, now)
        grant = None
        if who is None and tokens_api.is_token_ref(ref.session_ref):
            grant = tokens_api.live_agent(conn, ref.user_id, ref.session_ref, now)
            if grant is not None:
                who = identity_api.active_account(conn, grant.account_id)
        if who is None:
            raise Refused("session_ended")
        row = CAPABILITIES.get(capability)
        if row is None or not row.served:
            raise Refused("unavailable")
        if grant is not None:
            _narrow(conn, grant, row, resource_id)
        allowed = _decide(conn, who, row, resource_id)
        return dataclasses.replace(allowed, token=grant) if grant is not None else allowed
    except sqlite3.Error as e:
        raise CoreUnavailable(f"the access tables cannot be read ({type(e).__name__})") from None


@dataclass(frozen=True)
class Scope:
    """An SQL subquery of the ids a list may show, and its parameters, for ``x.id IN (<sql>)``."""
    sql: str
    params: tuple


_NOTHING = Scope("SELECT NULL WHERE 0", ())


def scope(conn: sqlite3.Connection, allowed: Allowed) -> Scope:
    """The rows of ``allowed``'s resource kind the caller reaches through its allowed principals, as a subquery."""
    row = CAPABILITIES[allowed.capability]
    if row.resource == "account":
        return Scope("SELECT ?", (allowed.account_id,)) if "self" in allowed.principals else _NOTHING
    if row.resource == "device":
        view, key = "devices_v_principals", "device_id"
    elif row.resource == "fleet":
        view, key = "devices_v_fleet_principals", "fleet_id"
    else:
        return _NOTHING
    # An agent token that names a fleet narrows every list to that fleet.
    fleet = allowed.token.fleet_id if allowed.token is not None else None
    within, within_params = (" AND fleet_id = ?", (fleet,)) if fleet is not None else ("", ())
    if "instance_admin" in allowed.principals and allowed.instance_admin:
        return Scope(f"SELECT {key} FROM {view} WHERE 1{within}", within_params)
    names = sorted(allowed.principals - {"instance_admin", "self"})
    if not names:
        return _NOTHING
    marks = ", ".join("?" * len(names))
    return Scope(f"SELECT {key} FROM {view} WHERE account_id = ? AND principal IN ({marks}){within}",
                 (allowed.account_id, *names, *within_params))


def areas(conn: sqlite3.Connection, account_id: str) -> dict[str, str]:
    """``/lookup``'s ``capabilities``. A capability area is ``available`` only when the core serves its capability and
    the resolver allows it for this account now. ``fleet`` and ``admin`` are role facts, read on this call with no
    cache: ``fleet`` is ``available`` when the account holds ``fleet_owner`` on at least one fleet (an empty fleet
    counts: ``devices_v_fleet_principals`` is built from the fleet-role table, not from devices), ``admin`` when the
    account is an Instance Admin now. Both are advisory and authorize nothing. An account that is not active, or
    unknown, gets every area ``unavailable``."""
    try:
        who = identity_api.active_account(conn, account_id)
        out = {}
        for area, name in AREAS.items():
            row = CAPABILITIES.get(name) if name else None
            ok = False
            if who is not None and area == "admin":
                ok = who.instance_admin
            elif who is not None and area == "fleet":
                ok = conn.execute("SELECT 1 FROM devices_v_fleet_principals WHERE account_id = ? AND "
                                  "principal = 'fleet_owner' LIMIT 1", (who.account_id,)).fetchone() is not None
            elif who is not None and row is not None and row.served:
                try:
                    _decide(conn, who, row, None)
                    ok = True
                except Refused:
                    pass
            out[area] = "available" if ok else "unavailable"
        return out
    except sqlite3.Error as e:
        raise CoreUnavailable(f"the access tables cannot be read ({type(e).__name__})") from None


def area_available(conn: sqlite3.Connection, allowed: Allowed, area: str) -> bool:
    """Whether ``/lookup`` answers ``available`` for this area to this caller now, an agent token's own areas included."""
    return areas(conn, allowed.account_id)[area] == "available" and (allowed.token is None or area in allowed.token.areas)


def agent_caller(conn: sqlite3.Connection, secret: str,
                 now: int) -> tuple[tokens_api.AgentGrant, dict[str, str]] | None:
    """``/lookup`` of an agent token (session-lookup draft 9): the live token and its account's areas, every area
    outside the token's ``forbidden``; None when the token is not live (one answer: ``unknown``). Read now, with no
    cache. The role areas keep the same rule: a token reports ``admin`` or ``fleet`` as the account's role only when
    the token holds that area, and ``forbidden`` otherwise; an area the token holds never reports more than the account
    is now (a token is live only while its minter is an Instance Admin)."""
    try:
        grant = tokens_api.agent_by_secret(conn, secret, now)
        if grant is None:
            return None
        caps = areas(conn, grant.account_id)
        return grant, {a: (v if a in grant.areas else "forbidden") for a, v in caps.items()}
    except sqlite3.Error as e:
        raise CoreUnavailable(f"the access tables cannot be read ({type(e).__name__})") from None


def token_used(conn: sqlite3.Connection, grant: tokens_api.AgentGrant, now: int, *,
               write_area: str | None = None) -> None:
    """Record an accepted use of an agent token, in a write job: ``last_used_at`` (at most once a minute) and, for a
    write, its audit entry with the token id beside the account and the area."""
    if write_area is not None:
        tokens_api.audit_write(conn, grant.token_id, write_area, now)
    if grant.stale:
        tokens_api.touch(conn, grant.token_id, now)


# -- cursors --------------------------------------------------------------------------------------------------------

CURSOR_MAX = 512
INVALID_CURSOR = {"code": "invalid", "retryable": False}


class InvalidCursor(Exception):
    """A cursor that is not this list's, not this caller's, or was changed. Answered 422 ``invalid``."""


def cursor_key(master: bytes) -> bytes:
    """The cursor key, derived from the key in ``identity.hmac_key_file``: it never signs the identity module's
    values, nor they its."""
    return hmac.new(master, b"mecon-core access cursor", hashlib.sha256).digest()


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


def _unb64(s: str) -> bytes:
    if not s or not all(c.isalnum() or c in "-_" for c in s):
        raise InvalidCursor()
    try:
        return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
    except (binascii.Error, ValueError):
        raise InvalidCursor() from None


class Cursors:
    """Opaque list cursors: base64url of ``{list, last_key}`` and an HMAC-SHA256 over the list name, the caller's
    account id and that payload. A cursor holds only the last key the caller was shown."""

    def __init__(self, key: bytes) -> None:
        self._key = key

    @classmethod
    def from_file(cls, hmac_key_file: str) -> "Cursors":
        return cls(cursor_key(read_secret_file(hmac_key_file, what="identity.hmac_key_file", min_bytes=32)))

    def _mac(self, list_name: str, account_id: str, payload: str) -> bytes:
        msg = b"\x00".join((b"cursor", list_name.encode("utf-8"), account_id.encode("utf-8"), payload.encode("ascii")))
        return hmac.new(self._key, msg, hashlib.sha256).digest()

    def encode(self, allowed: Allowed, list_name: str, last_key: str) -> str:
        payload = _b64(json.dumps({"list": list_name, "last_key": last_key}, separators=(",", ":")).encode("utf-8"))
        out = f"{payload}.{_b64(self._mac(list_name, allowed.account_id, payload))}"
        if len(out) > CURSOR_MAX:
            raise ValueError("a cursor would be longer than 512 characters")
        return out

    def decode(self, allowed: Allowed, list_name: str, cursor: str) -> str:
        """The last key ``cursor`` holds, or ``InvalidCursor``: never the first page in its place."""
        if not isinstance(cursor, str) or len(cursor) > CURSOR_MAX or cursor.count(".") != 1:
            raise InvalidCursor()
        payload, mac = cursor.split(".")
        presented = _unb64(mac)
        _unb64(payload)
        if not hmac.compare_digest(self._mac(list_name, allowed.account_id, payload), presented):
            raise InvalidCursor()
        try:
            body = json.loads(_unb64(payload))
        except ValueError:
            raise InvalidCursor() from None
        if not isinstance(body, dict) or set(body) != {"list", "last_key"} or not isinstance(body["last_key"], str):
            raise InvalidCursor()
        return body["last_key"]


# -- caller-scoped routes -------------------------------------------------------------------------------------------

NO_STORE = {"Cache-Control": "no-store"}
SERVICE_UNAUTHORIZED = {"code": "service_unauthorized"}
MALFORMED = {"code": "malformed_request", "retryable": False}
UNAVAILABLE = {"code": "core_unavailable", "retryable": True}
SESSION_ENDED = {"code": "session_ended", "retryable": False}
NOT_FOUND = {"code": "not_found", "retryable": False}


class Malformed(Exception):
    """A request body that breaks its operation's schema (422 ``malformed_request``)."""


def _json(status: int, body: dict, headers: dict | None = None) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers={**NO_STORE, **(headers or {})})


json_answer = _json


def _caller(body: dict) -> CallerRef:
    c = body.get("caller")
    if not isinstance(c, dict) or set(c) != {"user_id", "session_ref"}:
        raise Malformed()
    for v in c.values():
        if not isinstance(v, str) or not 1 <= len(v) <= 128:
            raise Malformed()
    return CallerRef(c["user_id"], c["session_ref"])


def refusal(r: Refused) -> JSONResponse:
    """reader-core's answer to a refusal: ``session_ended`` is 403; ``not_found``, ``forbidden`` and ``unavailable``
    are the same 404, so no call is an existence oracle."""
    if r.reason == "session_ended":
        return _json(403, SESSION_ENDED)
    return _json(404, NOT_FOUND)


Answer = Callable[[Allowed, dict], Awaitable[tuple[int, "dict | None"]]]  # None: an answer with no body (204)


Before = Callable[[dict, CallerRef], "tuple[int, dict] | None"]


def core_operation(identity, path: str, operation: str, *, capability: str, request: Callable[[object], dict],
                   answer: Answer, resource: Callable[[dict], str | None] | None = None, before: Before | None = None,
                   refuse: Callable[[Refused], JSONResponse] = refusal) -> Route:
    """A caller-scoped route. In order: the service token (401), the body against ``request`` and the ``caller``
    member (422), ``before`` (an operation's own first check, e.g. the tokens routes' refusal of a presented bearer),
    whether the core can answer (503), then ``authorize`` (``refuse``: reader-core's 403 ``session_ended`` or the
    same 404), then, for a caller that is an agent token, its per-minute limit (429 ``rate_limited``) and the record
    of its use (``last_used_at``, and for a write capability the audit entry, before the operation runs, so no write
    is unaudited), and only then ``answer(allowed, body)``. The route is marked, so a test can tell it from any
    other."""
    write_area = CAPABILITIES[capability].area if capability in CAPABILITIES and CAPABILITIES[capability].write \
        else None

    async def endpoint(req: Request) -> JSONResponse:
        if not identity.service_token_ok(req.headers.get("authorization")):
            return _json(401, SERVICE_UNAUTHORIZED)
        try:
            body = request(json.loads(await req.body()))
            ref = _caller(body)
            req.state.account = ref.user_id  # for the access line
            resource_id = resource(body) if resource is not None else None
        except (Malformed, ValueError, UnicodeDecodeError, KeyError, TypeError):
            return _json(422, MALFORMED)
        if before is not None:
            early = before(body, ref)
            if early is not None:
                return _json(*early)
        try:
            now = identity.now()
            allowed = await identity.read(lambda c: authorize(c, ref, capability, resource_id, now=now))
            grant = allowed.token
            if grant is not None:
                wait = identity.agent_rates.hit(grant.token_id, grant.rate_limit_per_min, now)
                if wait:
                    return _json(429, {"code": "rate_limited", "retryable": True, "retry_after_s": wait},
                                 {"Retry-After": str(wait)})
                if grant.stale or write_area is not None:
                    await identity.write(lambda c: token_used(c, grant, now, write_area=write_area))
            status, out = await answer(allowed, body)
        except Refused as r:
            return refuse(r)
        except CoreUnavailable:
            return _json(503, UNAVAILABLE, {"Retry-After": "1"})
        if out is None:
            return Response(status_code=status, headers=NO_STORE)
        return _json(status, out)

    endpoint.core_operation = (operation, capability)  # type: ignore[attr-defined]
    return Route(path, endpoint, methods=["POST"])
