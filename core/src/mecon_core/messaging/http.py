"""The messaging module's route: reader-core ``readEvents`` (contracts/reader-core/v1, "Events").

    POST /reader/events/read      readEvents (capability ``events.read``)

Declared through ``access.core_operation``, so the service token, the body, the core's availability and the caller's
session are checked first. Then the cursor: null starts from now; one this core never issued, or one whose rows have
been pruned, is 410 ``cursor_expired``. The read is a long poll: each round re-checks the session and reads the
caller's scope from the tables (``events.read`` for the caller's own account, ``events.device_status`` for the devices
assigned to the caller now), filters the log in its query (a device's status only when the caller also held the
device when it was recorded), and answers as soon as a round finds an event, or with an
empty batch once ``wait_s`` has passed. A batch holds at most one envelope per (kind, resource), the newest.
"""
from __future__ import annotations

import asyncio
import math
import time

from starlette.routing import Route

from .. import access
from . import store

PATH = "/reader/events/read"
WAIT_MAX_S = 25
CURSOR_EXPIRED = {"code": "cursor_expired", "retryable": False}


def iso(ts: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


def events_request(b: object) -> dict:
    """EventsRequest: ``caller``, ``cursor`` (null, or 1 to 512 characters) and ``wait_s`` (0 to 25), nothing else."""
    if not isinstance(b, dict) or set(b) != {"caller", "cursor", "wait_s"}:
        raise access.Malformed()
    c = b["cursor"]
    if c is not None and (not isinstance(c, str) or not 1 <= len(c) <= access.CURSOR_MAX):
        raise access.Malformed()
    w = b["wait_s"]
    if isinstance(w, bool) or not isinstance(w, (int, float)) or not math.isfinite(w) or not 0 <= w <= WAIT_MAX_S:
        raise access.Malformed()
    return b


def envelope(e: store.Event) -> dict:
    return {"event_id": store.cursor_of(e.seq), "kind": e.kind, "occurred_at": iso(e.occurred_at),
            "resource_id": e.resource_id, "version": e.version}


def routes(identity, *, poll_s: float = 0.5) -> list[Route]:
    async def answer(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        ref = access.CallerRef(body["caller"]["user_id"], body["caller"]["session_ref"])
        cursor = body["cursor"]
        after = await identity.read(lambda c: store.newest(c) if cursor is None else store.position(c, cursor))
        if after is None:
            return 410, CURSOR_EXPIRED
        loop = asyncio.get_running_loop()
        deadline = loop.time() + float(body["wait_s"])
        while True:
            now = identity.now()

            def one_round(c, after=after, now=now):
                # The session and the scope as the tables hold them now, on every round of the poll.
                mine = access.authorize(c, ref, "events.read", now=now)
                devices = access.scope(c, access.authorize(c, ref, "events.device_status", now=now))
                upto = store.newest(c)
                return store.read_after(c, after, upto, mine.account_id, devices.sql, devices.params), upto

            rows, upto = await identity.read(one_round)
            if rows or loop.time() >= deadline:
                last = rows[-1].seq if len(rows) == store.BATCH_MAX else upto
                return 200, {"events": [envelope(e) for e in store.coalesce(rows)], "cursor": store.cursor_of(last)}
            after = upto
            await asyncio.sleep(max(0.0, min(poll_s, deadline - loop.time())))

    return [access.core_operation(identity, PATH, "readEvents", capability="events.read", request=events_request,
                                  answer=answer)]
