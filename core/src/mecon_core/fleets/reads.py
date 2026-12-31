"""The device-management fleet reads (contracts/device-management/v1), served as caller-scoped core operations:

    POST /device-management/fleets/list      listFleets         {caller}
    POST /device-management/fleets/accounts  listFleetAccounts  {caller, fleet_id}
    POST /device-management/capabilities     getCapabilities    {caller, device_id?}

Each is declared through ``access.core_operation``; who may see what is the resolver's decision on the capability
rows of the device-management profile (``fleets.list``, ``fleet.accounts``, ``device.read``), never a rule made here.

- ``listFleets``: the fleets the caller owns, by name and then id, each with its id, name, device count and owner
  count. Any signed-in account may ask; one that owns none (a member, a Device User, an Instance Admin who owns
  nothing) is answered an empty list, not a refusal. Being a member or an Instance Admin adds no fleet. An agent token
  without the ``fleet`` area is answered an empty list too, not a refusal (it owns nothing it may show).
- ``listFleetAccounts``: a Fleet Owner of the fleet reads the enabled owners and members, each as an account id and a
  display name and nothing else (no address, no role, no device). A member and an Instance Admin who does not own the
  fleet are 403 ``forbidden``; no relation, or no such fleet, is 404 ``not_found``.
- ``getCapabilities``: the devices the caller is the assignee of or a Fleet Owner toward, each with the principals held
  and every operation of the allowlist those principals allow, with whether it is ``available`` or ``unsupported``
  for that device (the device's role, its lifecycle and what it advertised when it enrolled); an operation this core
  does not serve (its capability row is not ``served``) is ``unsupported`` with ``UNSERVED_REASON`` and still
  ``allowed`` (the caller's principals allow it), and a feature none of whose operations is served is ``not_enabled``;
  the enrolment feature is available only while the enrolment routes are mounted. With ``device_id`` it
  answers for that device alone: no relation is 404, a relation that grants no operation (a member of its fleet, an
  Instance Admin who does not own it) is an entry with no operation.

An answer is ``{code, retryable}`` on a refusal; the facade adds the rest of the Reader API's error body. A fleet
that has no owner is not anyone's to list; ``listFleets`` logs that there are such fleets (``mecon-core check`` reports
them, too).
"""
from __future__ import annotations

import logging

from starlette.routing import Route

from .. import access
from ..devices import api as devices

LOG = logging.getLogger("mecon_core.fleets.reads")

DM = "/device-management"
LIST = "listFleets"
ACCOUNTS = "listFleetAccounts"
CAPABILITIES = "getCapabilities"

CONTRACT = "mecon-device-management/1.0.0-draft.20"
HEALTH_EVERY_DEFAULT_S = 86400  # no fleet has a policy of its own yet: every fleet is shown with the default
PRINCIPALS = ("assigned_user", "enrolee", "fleet_owner", "instance_admin")
FEATURES = ("enrolment", "assignment", "firmware_update", "health_read", "diagnostics_read", "log_read", "downgrade")
DOWNGRADE_REASON = "Installing an older release is not enabled in this version."
ROLES = ("companion", "repeater")  # the contract's ``Role``

# The operations a device answers for: the allowlist of the profile less enrolment and the fleet reads and changes.
NOT_OF_A_DEVICE = frozenset({"enrolment.create", "enrolment.complete", "enrolment.read", "fleets.list",
                             "fleet.inventory", "fleet.accounts", "fleet.health_policy"})
# What is read from the Backend's own records and stays open to a device whose credentials are revoked.
DIRECT = frozenset({"device.read", "releases.list", "audit.read", "config.read", "offers.list"})
READS = {"health.read": "health.read", "diagnostics.read": "diagnostics.read", "logs.read": "logs.read"}
ROLE_ONLY = frozenset({"device.assign", "device.unassign", "device.offer", "device.offer_withdraw"})  # Companions only
CONFIG = {"config.apply": ("config.apply", ROLES), "region.set": ("region.set", ("repeater",)),
          "power.saving": ("power.saving", ("repeater",))}
UPDATE_METHODS = ("update.ota", "update.serial_dfu")

UNSERVED_REASON = "This Backend does not serve this operation yet."
# The operations each feature stands on; a feature is ``available`` once any of them is served by this core.
FEATURE_OPERATIONS = {
    "enrolment": ("enrolment.create", "enrolment.complete", "enrolment.read"),
    "assignment": ("device.assign", "device.unassign"),
    "firmware_update": ("firmware.update", "releases.list"),
    "health_read": ("health.read",),
    "diagnostics_read": ("diagnostics.read",),
    "log_read": ("logs.read", "logtail.subscribe"),
}

R_CAPABILITY = "The device does not advertise that it can do this."
R_ROLE = "This operation does not apply to a device of this role."
R_VERSION = "The device has not reported the version it runs, so no release can be shown to be newer."
R_REVOKED = ("The device's credentials are revoked: nothing is sent to it. It comes back only as a new device, after a "
             "factory reset by cable and a new enrolment.")
R_CONSOLE = "The device does not list cli.run: the Console is unsupported until its firmware has the signed cli.run."
R_LOGTAIL = "The device does not list stream.logs: it has no live log to tail."


STATUS = {"unauthenticated": 401, "forbidden": 403, "not_found": 404}


def error(code: str) -> tuple[int, dict]:
    """The core's answer to a refusal: ``{code, retryable}``; the facade adds the rest of the Reader API's error body."""
    return STATUS[code], {"code": code, "retryable": False}


def _refused(r: access.Refused):
    """A session that ended is 401 ``unauthenticated``; no relation is 404 ``not_found``; a relation without the right
    is 403 ``forbidden``."""
    code = {"session_ended": "unauthenticated", "forbidden": "forbidden"}.get(r.reason, "not_found")
    return access.json_answer(*error(code))


def _optional_id(b: dict, name: str) -> None:
    if name in b and (not isinstance(b[name], str) or not 1 <= len(b[name]) <= 128):
        raise access.Malformed()


def _request(*required: str, optional: tuple[str, ...] = ()):
    def check(b: object) -> dict:
        if not isinstance(b, dict) or "caller" not in b or not set(b) <= {"caller", *required, *optional}:
            raise access.Malformed()
        for name in required:
            if name not in b:
                raise access.Malformed()
        for name in (*required, *optional):
            _optional_id(b, name)
        return b
    return check


def availability(operation: str, role: str, lifecycle: str, advertised: frozenset[str],
                 version: str | None) -> dict:
    """Whether ``operation`` is available for a device, or unsupported and why: the device's lifecycle, its role and
    what it advertised (the contract's ``dm-unsupported``, ``dm-capabilities``, ``dm-revoked``)."""
    if lifecycle != "active" and operation not in DIRECT and operation != "device.remove" \
            and not (operation == "device.report_lost" and lifecycle == "revoked"):
        return {"availability": "unsupported", "reason": R_REVOKED}
    if operation in READS:
        return _by(READS[operation] in advertised, R_CAPABILITY)
    if operation == "firmware.update":
        if version is None:
            return {"availability": "unsupported", "reason": R_VERSION}
        return _by(any(c in advertised for c in UPDATE_METHODS), R_CAPABILITY)
    if operation in ROLE_ONLY:
        return _by(role == "companion", R_ROLE)
    if operation in CONFIG:
        capability, roles = CONFIG[operation]
        if role not in roles:
            return {"availability": "unsupported", "reason": R_ROLE}
        return _by(capability in advertised, R_CAPABILITY)
    if operation == "device.reboot":
        return _by("reboot" in advertised, R_CAPABILITY)
    if operation == "console.run":
        return _by("cli.run" in advertised, R_CONSOLE)
    if operation == "logtail.subscribe":
        return _by("stream.logs" in advertised, R_LOGTAIL)
    return {"availability": "available"}


def _by(supported: bool, reason: str) -> dict:
    return {"availability": "available"} if supported else {"availability": "unsupported", "reason": reason}


def device_entry(facts: devices.DeviceFacts, granted: frozenset[str], admin: bool,
                 token: "access.tokens_api.AgentGrant | None" = None) -> dict:
    """One device's entry: the principals the caller holds toward it and the operations they allow. A device whose
    credentials are not accepted has no assignee. ``granted`` is what the resolver allowed; an Instance Admin holds
    ``instance_admin`` toward every device and no operation by it. An operation that writes is not ``allowed`` to an
    agent token of read access (the resolver's own rule, ``access.write_allowed``)."""
    held = set(granted)
    if facts.lifecycle != "active":
        held.discard("assigned_user")
    if admin:
        held.add("instance_admin")
    ops = []
    for row in access.CAPABILITIES.values():
        if row.source != "device-management" or row.name in NOT_OF_A_DEVICE or not row.allow & held:
            continue
        # Whatever the device could do, an operation this core does not serve is never offered as available.
        shown = availability(row.name, facts.role, facts.lifecycle, facts.advertised, facts.version) if row.served \
            else {"availability": "unsupported", "reason": UNSERVED_REASON}
        ops.append({"operation": row.name, "allowed": token is None or access.write_allowed(token, row), **shown})
    return {"device_id": facts.device_id, "fleet_id": facts.fleet_id, "role": facts.role,
            "principals": [p for p in PRINCIPALS if p in held],
            # The core holds no recovery state yet (no update leaves one to resume), so no device needs recovery here.
            "needs_recovery": False, "operations": ops}


def _served(operation: str, enrolment: bool) -> bool:
    row = access.CAPABILITIES.get(operation)
    if row is None or not row.served:
        return False
    return enrolment or not operation.startswith("enrolment.")  # enrolment is served only where its routes are mounted


def features(enrolment: bool) -> list[dict]:
    """The features of this version: ``available`` when this core serves one of the operations it stands on (the
    enrolment feature only while the enrolment routes are mounted), else ``not_enabled`` and why."""
    out = []
    for n in FEATURES:
        if n == "downgrade":
            out.append({"name": n, "state": "not_enabled", "reason": DOWNGRADE_REASON})
        elif any(_served(o, enrolment) for o in FEATURE_OPERATIONS[n]):
            out.append({"name": n, "state": "available"})
        else:
            out.append({"name": n, "state": "not_enabled", "reason": UNSERVED_REASON})
    return out


def read_routes(identity, enrolment: bool = False) -> list[Route]:
    """The fleet read routes. ``enrolment`` says whether the enrolment routes are mounted beside them (the
    ``enrolments`` of ``create_app``): the enrolment feature is reported available only then."""
    async def fleets(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        within = allowed.token.fleet_id if allowed.token is not None else None

        def read(c):
            return devices.owned_fleets(c, allowed.account_id, within), devices.fleets_without_owner(c)
        rows, ownerless = await identity.read(read)
        if ownerless:
            LOG.warning("%d fleet(s) have no owner: %s", len(ownerless), ", ".join(ownerless),
                        extra={"fleets": ", ".join(ownerless), "count": len(ownerless)})
        return 200, {"items": [{"fleet_id": f, "name": n, "device_count": d, "owner_count": o,
                                "health_policy": {"every_s": HEALTH_EVERY_DEFAULT_S}} for f, n, d, o in rows]}

    def fleets_refused(r: access.Refused):
        # An account that owns no fleet is not refused: it is told it owns none.
        if r.reason == "forbidden":
            return access.json_answer(200, {"items": []})
        return _refused(r)

    async def accounts(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        rows = await identity.read(lambda c: devices.fleet_accounts(c, body["fleet_id"]))
        return 200, {"items": [{"user_id": a, "display_name": n} for a, n in rows]}

    async def capabilities(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        ref = access.CallerRef(**body["caller"])
        now = identity.now()
        admin = allowed.instance_admin

        def read(c):
            owned = [f[0] for f in devices.owned_fleets(c, allowed.account_id,
                                                        allowed.token.fleet_id if allowed.token else None)]
            if "device_id" in body:
                try:
                    one = access.authorize(c, ref, "device.read", body["device_id"], now=now)
                    granted = one.principals
                except access.Refused as r:
                    if r.reason != "forbidden":  # a relation that grants nothing is told so; the rest is refused
                        raise
                    granted = frozenset()
                facts = devices.device_of(c, allowed.account_id, body["device_id"])
                held = granted - ({"assigned_user"} if facts.lifecycle != "active" else frozenset())
                if not held and not admin and "fleet_member" not in facts.held:
                    # A caller that holds nothing toward the device (an ex-assignee of a revoked one) is not told
                    # of it, as the list does not list it; a fleet member or an Instance Admin is, with no operation.
                    raise access.Refused("not_found")
                return owned, [(facts, granted)]
            s = access.scope(c, allowed)
            return owned, [(f, f.held & {"assigned_user", "fleet_owner"}) for f in
                           devices.devices_in(c, allowed.account_id, s.sql, s.params)]
        owned, found = await identity.read(read)
        entries = [device_entry(f, frozenset(g), admin, allowed.token) for f, g in found if f.role in ROLES]
        if "device_id" not in body:  # a device that is the caller's no longer (a revoked device's assignee) is not listed
            entries = [e for e in entries if {"assigned_user", "fleet_owner"} & set(e["principals"])]
        return 200, {"contract": CONTRACT, "caller": {"user_id": allowed.account_id, "is_admin": admin,
                                                         "owned_fleets": sorted(owned)},
                     "features": features(enrolment), "devices": entries}

    op = access.core_operation
    return [
        op(identity, f"{DM}/fleets/list", LIST, capability="fleets.list", request=_request(), answer=fleets,
           refuse=fleets_refused),
        op(identity, f"{DM}/fleets/accounts", ACCOUNTS, capability="fleet.accounts", request=_request("fleet_id"),
           answer=accounts, resource=lambda b: b["fleet_id"], refuse=_refused),
        op(identity, f"{DM}/capabilities", CAPABILITIES, capability="device.read",
           request=_request(optional=("device_id",)), answer=capabilities, refuse=_refused),
    ]
