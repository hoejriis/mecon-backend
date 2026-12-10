"""The devices module's route: reader-core ``listDevices`` (contracts/reader-core/v1).

    POST /reader/devices/list     listDevices (capability ``devices.list``: the devices assigned to the caller)

Declared through ``access.core_operation``, so the service token, the body, the core's availability and the caller's
session are checked first. The list is scoped in its query by ``access.scope`` (the caller's live assignments, read
from the tables on this call) and paged by device id: one row more than ``limit`` tells whether a next page exists,
and ``next_cursor`` holds the last id the caller was shown, signed for this list and this account. A cursor that is
not this list's, not this caller's, or was changed is 422 ``invalid``, never the first page.

A device has no observations yet (they come with enrolment, Issue #16): ``reachability`` is ``unknown``,
``capability_evidence`` is empty, ``battery_pct`` is null and ``observed_at`` is the time its record last changed.
"""
from __future__ import annotations

import time

from starlette.routing import Route

from .. import access
from . import store

PATH = "/reader/devices/list"
LIST = "listDevices"
LIMIT_DEFAULT = 50


def iso(ts: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


def page_request(b: object) -> dict:
    """PageRequest: ``caller``, an optional ``cursor`` (1 to 512 characters) and ``limit`` (1 to 200)."""
    if not isinstance(b, dict) or "caller" not in b or not set(b) <= {"caller", "cursor", "limit"}:
        raise access.Malformed()
    if "cursor" in b and (not isinstance(b["cursor"], str) or not 1 <= len(b["cursor"]) <= access.CURSOR_MAX):
        raise access.Malformed()
    if "limit" in b and (isinstance(b["limit"], bool) or not isinstance(b["limit"], int) or not 1 <= b["limit"] <= 200):
        raise access.Malformed()
    return b


def device(row: tuple) -> dict:
    device_id, role, label, updated_at = row
    return {"id": device_id, "role": role, "label": label, "capability_evidence": {}, "battery_pct": None,
            "reachability": "unknown", "observed_at": iso(updated_at)}


def routes(identity, cursors: access.Cursors) -> list[Route]:
    async def answer(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        limit = body.get("limit", LIMIT_DEFAULT)
        try:
            after = cursors.decode(allowed, LIST, body["cursor"]) if "cursor" in body else ""
        except access.InvalidCursor:
            return 422, access.INVALID_CURSOR
        now = identity.now()

        def read(c):
            s = access.scope(c, allowed)
            return store.devices_page(c, s.sql, s.params, after, limit + 1)
        rows = await identity.read(read)
        shown = rows[:limit]
        nxt = cursors.encode(allowed, LIST, shown[-1][0]) if len(rows) > limit else None
        return 200, {"items": [device(r) for r in shown], "next_cursor": nxt, "as_of": iso(now)}

    return [access.core_operation(identity, PATH, LIST, capability="devices.list", request=page_request,
                                  answer=answer)]
