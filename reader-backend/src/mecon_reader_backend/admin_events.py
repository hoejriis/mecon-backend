"""``GET /api/admin/v1/events`` (contracts/admin-api/v1, ``readEvents``): the last log events of the core and of this facade.

Both keep their newest events in memory (``logring``). The answer merges the two, oldest first, and says for each service
whether it answered, since when it runs and from when it still holds every event. The rest of the Admin API is not served.

Who may read: an Instance Admin, with the session cookie, or with an agent token whose areas hold ``admin``. The lookup's
``admin`` area is checked here before the core is asked, and the core decides again on its own tables. The core also refuses
a token that names a fleet, which this facade cannot see: so when the core cannot answer, a token gets 503 and never the
facade's events alone. A browser session gets them, with the core shown ``unavailable``.

``next_since`` is the time the answer is complete through for both services: a reader that sends it as ``since`` next time
misses no event and sees none twice. It is null while the core cannot answer.
"""
from __future__ import annotations

import asyncio
import logging
import re
from typing import Any, Awaitable, Callable

from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from .app import Refusal, error_response, is_bearer
from .logring import Ring, to_us
from .ports import Caller, CoreError, EventCore
from .tokens import request_id as new_request_id

log = logging.getLogger("mecon_reader_backend.admin_events")

PATH = "/api/admin/v1/events"
LIMIT_DEFAULT = 200
LIMIT_MAX = 1000
TEXT_MAX = 128
_SINCE = re.compile(r"[0-9]{1,12}(\.[0-9]{1,6})?", re.ASCII)
_LIMIT = re.compile(r"[0-9]{1,4}", re.ASCII)


def _query(request: Request) -> dict[str, Any]:
    def one(name: str) -> str | None:
        values = request.query_params.getlist(name)
        if len(values) > 1:
            raise Refusal(422, "invalid_value", f"{name} is given more than once")
        return values[0] if values else None

    since, limit = one("since"), one("limit")
    if since is not None and not _SINCE.fullmatch(since):
        raise Refusal(422, "invalid_value", "since is not a time in seconds")
    if limit is not None and not (_LIMIT.fullmatch(limit) and 1 <= int(limit) <= LIMIT_MAX):
        raise Refusal(422, "invalid_value", f"limit is not a number from 1 to {LIMIT_MAX}")
    out: dict[str, Any] = {"since": float(since) if since is not None else None,
                           "limit": int(limit) if limit is not None else LIMIT_DEFAULT}
    for name in ("device", "request_id"):
        value = one(name)
        if value is not None and not 1 <= len(value) <= TEXT_MAX:
            raise Refusal(422, "invalid_value", f"{name} is not 1 to {TEXT_MAX} characters")
        out[name] = value
    return out


def merge(core: dict[str, Any] | None, facade: dict[str, Any], *, since: float | None, limit: int) -> dict[str, Any]:
    """The oldest ``limit`` events of the two answers up to the time both are complete through; one more when the two
    services logged at the same microsecond, since ``next_since`` could not name one of them alone."""
    answers = [("core", core), ("facade", facade)]
    cut = min(a["through"] for _, a in answers if a is not None)
    events = sorted(({"ts": e["ts"], "service": name, **{k: e[k] for k in ("level", "logger", "msg", "fields")}}
                     for name, a in answers if a is not None for e in a["events"] if e["ts"] <= cut),
                    key=lambda e: (e["ts"], e["service"]))
    if len(events) > limit:
        cut = events[limit - 1]["ts"]
        events = [e for e in events if e["ts"] <= cut]
    return {
        "events": events,
        "next_since": None if core is None else max(cut, since or 0),
        "sources": [{"service": name, "state": "unavailable" if a is None else "ok",
                     "started_at": a and a["started_at"], "held_from": a and a["held_from"]} for name, a in answers],
    }


def event_routes(authenticate: Callable[[Request, str], Awaitable[Caller]], core: EventCore, ring: Ring, *,
                 core_timeout_s: float) -> list[Route]:
    async def from_core(caller: Caller, q: dict[str, Any]) -> dict[str, Any] | None:
        try:
            return await asyncio.wait_for(core.read_events(caller, **q), core_timeout_s)
        except CoreError as e:
            if e.code == "session_ended":
                raise Refusal(401, "unauthenticated", "no valid session", clear_cookie=True) from None
            if e.code == "forbidden":
                raise Refusal(403, "forbidden", "not permitted") from None
            if e.code == "rate_limited":
                raise Refusal(429, "rate_limited", "too many requests", retryable=True,
                              headers={"Retry-After": str(e.retry_after_s or 60)}) from None
        except (asyncio.TimeoutError, ConnectionError, OSError):
            pass
        if caller.credential == "agent_token":  # whether it names a fleet is the core's to say
            raise Refusal(503, "unavailable", "core unavailable", retryable=True)
        return None

    async def read(request: Request) -> Response:
        caller = await authenticate(request, "read")
        if caller.capabilities.get("admin") != "available":
            raise Refusal(403, "forbidden", "not permitted")
        q = _query(request)
        theirs = await from_core(caller, q)
        ours = ring.read(since_us=to_us(q["since"] or 0), device=q["device"], request_id=q["request_id"], limit=q["limit"])
        return JSONResponse(merge(theirs, ours, since=q["since"], limit=q["limit"]))

    async def handler(request: Request) -> Response:
        rid = new_request_id()
        try:
            resp = await read(request)
        except Refusal as r:
            if is_bearer(request):
                r.clear_cookie = False  # a bearer has no cookie: nothing is cleared for it
            return error_response(rid, r)
        except Exception as exc:  # noqa: BLE001
            log.warning("unhandled error in readEvents: %s", type(exc).__name__,
                        extra={"operation": "readEvents", "request_id": rid, "error": type(exc).__name__})
            return error_response(rid, Refusal(503, "unavailable", "internal error", retryable=True))
        resp.headers["Cache-Control"] = "no-store"
        return resp

    return [Route(PATH, handler, methods=["GET"], name="readEvents")]
