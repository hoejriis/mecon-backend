"""``GET /api/admin/v1/events`` (contracts/admin-api/v1, ``readEvents``): the last log events of the core and of this facade.

Both keep their newest events in memory (``logring``). The answer merges the two, oldest first, and says for each service
whether it answered, since when it runs and from when it still holds every event. The reads of one account are in ``admin_account``; the rest of the Admin API is
not served.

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


def one(request: Request, name: str) -> str | None:
    values = request.query_params.getlist(name)
    if len(values) > 1:
        raise Refusal(422, "invalid_value", f"{name} is given more than once")
    return values[0] if values else None


def query(request: Request, *texts: str) -> dict[str, Any]:
    """``since``, ``limit`` and the named text parameters, each checked."""
    since, limit = one(request, "since"), one(request, "limit")
    if since is not None and not _SINCE.fullmatch(since):
        raise Refusal(422, "invalid_value", "since is not a time in seconds")
    if limit is not None and not (_LIMIT.fullmatch(limit) and 1 <= int(limit) <= LIMIT_MAX):
        raise Refusal(422, "invalid_value", f"limit is not a number from 1 to {LIMIT_MAX}")
    out: dict[str, Any] = {"since": float(since) if since is not None else None,
                           "limit": int(limit) if limit is not None else LIMIT_DEFAULT}
    for name in texts:
        value = one(request, name)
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


def refusal(e: CoreError) -> Refusal | None:
    """The answer to a refusal of the core's; ``None`` when the core did not answer."""
    if e.code == "session_ended":
        return Refusal(401, "unauthenticated", "no valid session", clear_cookie=True)
    if e.code == "forbidden":
        return Refusal(403, "forbidden", "not permitted")
    if e.code == "rate_limited":
        return Refusal(429, "rate_limited", "too many requests", retryable=True,
                       headers={"Retry-After": str(e.retry_after_s or 60)})
    return None


async def admin(authenticate: Callable[[Request, str], Awaitable[Caller]], request: Request) -> Caller:
    """The caller, when the lookup says it holds the ``admin`` area; the core decides again."""
    caller = await authenticate(request, "read")
    if caller.capabilities.get("admin") != "available":
        raise Refusal(403, "forbidden", "not permitted")
    return caller


def admin_route(path: str, operation: str, read: Callable[[Request], Awaitable[Response]]) -> Route:
    async def handler(request: Request) -> Response:
        rid = new_request_id()
        try:
            resp = await read(request)
        except Refusal as r:
            if is_bearer(request):
                r.clear_cookie = False  # a bearer has no cookie: nothing is cleared for it
            return error_response(rid, r)
        except Exception as exc:  # noqa: BLE001
            log.warning("unhandled error in %s: %s", operation, type(exc).__name__,
                        extra={"operation": operation, "request_id": rid, "error": type(exc).__name__})
            return error_response(rid, Refusal(503, "unavailable", "internal error", retryable=True))
        resp.headers["Cache-Control"] = "no-store"
        return resp

    return Route(path, handler, methods=["GET"], name=operation)


def event_routes(authenticate: Callable[[Request, str], Awaitable[Caller]], core: EventCore, ring: Ring, *,
                 core_timeout_s: float) -> list[Route]:
    async def from_core(caller: Caller, q: dict[str, Any]) -> dict[str, Any] | None:
        try:
            return await asyncio.wait_for(core.read_events(caller, **q), core_timeout_s)
        except CoreError as e:
            refused = refusal(e)
            if refused is not None:
                raise refused from None
        except (asyncio.TimeoutError, ConnectionError, OSError):
            pass
        if caller.credential == "agent_token":  # whether it names a fleet is the core's to say
            raise Refusal(503, "unavailable", "core unavailable", retryable=True)
        return None

    async def read(request: Request) -> Response:
        caller = await admin(authenticate, request)
        q = query(request, "device", "request_id")
        theirs = await from_core(caller, q)
        ours = ring.read(since_us=to_us(q["since"] or 0), device=q["device"], request_id=q["request_id"], limit=q["limit"])
        return JSONResponse(merge(theirs, ours, since=q["since"], limit=q["limit"]))

    return [admin_route(PATH, "readEvents", read)]
