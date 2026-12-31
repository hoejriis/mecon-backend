"""``POST /admin/events``: the core's own last log events (``logring``), for the facade's ``GET /api/admin/v1/events``
(contracts/admin-api/v1, ``readEvents``). Internal, behind the service token, never on the Proxy allowlist.

    {caller, since, device, request_id, limit}   200 {started_at, held_from, through, events}

Declared through ``access.core_operation`` with the capability ``instance_events.read``: the caller's Instance Admin flag is
read on this call, and any other account is 403 ``forbidden``. An agent token needs the ``admin`` area; one that names a
fleet is refused, because the events are the whole instance's and cannot be narrowed to a fleet. ``since``, ``device`` and
``request_id`` are null when not asked for.
"""
from __future__ import annotations

from starlette.routing import Route

from . import access
from .logring import Ring, to_us

PATH = "/admin/events"
CAPABILITY = "instance_events.read"
LIMIT_MAX = 1000
_KEYS = frozenset({"caller", "since", "device", "request_id", "limit"})


def _text(v: object) -> bool:
    return v is None or isinstance(v, str) and 1 <= len(v) <= 128


def _number(v: object) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def events_request(b: object) -> dict:
    if not isinstance(b, dict) or set(b) != _KEYS or not _text(b["device"]) or not _text(b["request_id"]):
        raise access.Malformed()
    if b["since"] is not None and not (_number(b["since"]) and 0 <= b["since"] < 1e12):
        raise access.Malformed()
    if not isinstance(b["limit"], int) or isinstance(b["limit"], bool) or not 1 <= b["limit"] <= LIMIT_MAX:
        raise access.Malformed()
    return b


def refused(r: access.Refused):
    """``forbidden`` is said as such: the instance is no secret, so there is no existence to hide."""
    if r.reason == "forbidden":
        return access.json_answer(403, {"code": "forbidden", "retryable": False})
    return access.refusal(r)


def route(identity, ring: Ring) -> Route:
    async def read(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        return 200, ring.read(since_us=to_us(body["since"] or 0), device=body["device"], request_id=body["request_id"],
                              limit=body["limit"])

    return access.core_operation(identity, PATH, "readInstanceEvents", capability=CAPABILITY, request=events_request,
                                 answer=read, refuse=refused)
