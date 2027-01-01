"""The device-management reads (contracts/device-management/v1): ``getDevice``, ``listFleetDevices`` and
``listDeviceAssignmentOffers``.

    POST /device-management/devices/read   getDevice                    {caller, device_id}
    POST /device-management/fleets/devices listFleetDevices             {caller, fleet_id, cursor?, limit?}
    POST /device-management/offers/list    listDeviceAssignmentOffers   {caller, device_id}

Each is declared through ``access.core_operation``; the resolver decides (``device.read``: the device's assigned user
or a Fleet Owner of its fleet; ``fleet.inventory``: a Fleet Owner of the fleet; ``offers.list``: a Fleet Owner
of the device's fleet, whatever the device's lifecycle). No relation, or no such device or
fleet, is 404 ``not_found``; a relation without the right (a member of the fleet who is not the assignee, an Instance
Admin who does not own it) is 403 ``forbidden``. A ``limit`` or ``cursor`` that is not valid is 422 ``invalid_value``,
judged only after the caller is known to own the fleet.

What this core holds of a device is its fleet, role, lifecycle, record revision, assignee, what the device said of itself
when it enrolled (``hardware`` and ``firmware_version``, each named in ``reported`` as an unsigned claim) and the last
live status it received (``store.presence``). Everything else of the contract's view is a fact it has never been told,
and is shown as such: ``health``, ``update``, ``name``, ``battery``, ``uptime`` and ``packets`` are null, and nothing is
estimated. A device that never enrolled reported nothing. A device that never sent a live status is offline, with ``since`` the
time its record was made, and ``last_heard_at`` null. No item carries a message, a key, a secret or a location: the
view is built from the columns named here and nothing else.

The cursor is the last device id of the page, as the contract's cases pass it; it only moves the start of the page
inside the caller's own fleet.
"""
from __future__ import annotations

import json

from starlette.routing import Route

from .. import access
from . import offers, store
from .enrolment import ID, error
from .http import DM, _refused

LIMIT_DEFAULT = 50
LIMIT_MAX = 200
HARDWARE_UNKNOWN = "unknown"  # for a device that never enrolled, so never named its board


def presence_of(facts: dict, held: dict | None, created_at: int) -> dict:
    """The contract's ``Presence``: online by the presence rule, a device whose credentials are not accepted is never
    online. ``since`` is the time of the last live status held (the core does not record when a state began), or, for a
    device never heard, the time its record was made."""
    online = facts["online"] and facts["lifecycle"] == "active"
    return {"state": "online" if online else "offline", "reason": None, "mode": None,
            "since": held["live_at"] if held is not None else created_at}


def device_view(conn, device_id: str, now: int) -> dict | None:
    return _view(conn, device_id, now)[0]


def _view(conn, device_id: str, now: int) -> tuple[dict | None, dict | None]:
    """The device's view and its held presence, read once for both."""
    facts = store.device_facts(conn, device_id, now)
    row = store.device_row(conn, device_id)
    if facts is None or row is None:
        return None, None
    revision, created_at = row
    held = store.presence(conn, device_id, now)
    pres = presence_of(facts, held, created_at)
    hello = store.enrolled_hello(conn, device_id)
    said = json.loads(hello) if hello else {}
    version = store.said_version(hello)
    claims = {"hardware": said.get("hardware"), "firmware_version": version, "capabilities": said.get("capabilities")}
    return {"device_id": device_id, "fleet_id": facts["fleet"], "role": facts["role"], "hardware": claims["hardware"] or HARDWARE_UNKNOWN,
            "reported": [k for k, v in claims.items() if v is not None], "assigned_user_id": facts["assigned"],
            "firmware_version": version,
            "online": pres["state"] == "online", "needs_recovery": False, "lifecycle": facts["lifecycle"],
            "identity_sync": "none", "update": None, "health": None, "presence": pres, "device_rev": revision}, held


def inventory_item(conn, device_id: str, now: int) -> dict | None:
    view, held = _view(conn, device_id, now)
    if view is None:
        return None
    return {**view, "name": None, "last_heard_at": None if held is None else held["live_at"], "battery": None,
            "uptime": None, "packets": None}


def _device_request(b: object) -> dict:
    if not isinstance(b, dict) or "caller" not in b or not set(b) <= {"caller", "device_id"}:
        raise access.Malformed()
    if not isinstance(b.get("device_id"), str) or not 1 <= len(b["device_id"]) <= 128:
        raise access.Malformed()
    return b


def _inventory_request(b: object) -> dict:
    """The envelope only: ``cursor`` and ``limit`` are judged after the caller's right (``invalid_value``)."""
    if not isinstance(b, dict) or "caller" not in b or not set(b) <= {"caller", "fleet_id", "cursor", "limit"}:
        raise access.Malformed()
    if not isinstance(b.get("fleet_id"), str) or not 1 <= len(b["fleet_id"]) <= 128:
        raise access.Malformed()
    return b


def read_routes(identity) -> list[Route]:
    async def device(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        view = await identity.read(lambda c: device_view(c, body["device_id"], now))
        return error("not_found") if view is None else (200, view)

    async def offered(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        items = await identity.read(lambda c: offers.of_device(c, body["device_id"], now))
        return 200, {"device_id": body["device_id"], "items": items}

    async def inventory(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        limit, cursor = body.get("limit", LIMIT_DEFAULT), body.get("cursor", "")
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= LIMIT_MAX:
            return error("invalid_value")
        if not isinstance(cursor, str) or (cursor != "" and ID.fullmatch(cursor) is None):
            return error("invalid_value")
        now = identity.now()

        def read(c):
            ids = store.fleet_device_ids(c, body["fleet_id"], cursor, limit + 1)
            items = [i for i in (inventory_item(c, d, now) for d in ids[:limit]) if i is not None]
            return items, ids[limit - 1] if len(ids) > limit else None
        items, next_cursor = await identity.read(read)
        return 200, {"items": items, "next_cursor": next_cursor}

    op = access.core_operation
    return [
        op(identity, f"{DM}/devices/read", "getDevice", capability="device.read", request=_device_request,
           answer=device, resource=lambda b: b["device_id"], refuse=_refused),
        op(identity, f"{DM}/fleets/devices", "listFleetDevices", capability="fleet.inventory",
           request=_inventory_request, answer=inventory, resource=lambda b: b["fleet_id"], refuse=_refused),
        op(identity, f"{DM}/offers/list", "listDeviceAssignmentOffers", capability="offers.list",
           request=_device_request, answer=offered, resource=lambda b: b["device_id"], refuse=_refused),
    ]
