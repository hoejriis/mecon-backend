"""An Instance Admin's two reads of one account (contracts/admin-api/v1):

    GET /api/admin/v1/diagnostics?account_id=   readAccountDiagnostics   the content-free records its app sent
    GET /api/admin/v1/requests?account_id=      readAccountRequests      the access lines of its requests, of the core and of
                                                                         this facade, in one list as ``readEvents``

Who may read is as for ``admin_events``: the lookup's ``admin`` area is checked here before the core is asked, and the core
decides again. The core also writes the audit entry of each read before it answers. So when it does not answer, nobody is
shown anything, not even this facade's own lines: 503 ``unavailable``, for a browser session too. An account that does not
exist is 404 ``not_found``.
"""
from __future__ import annotations

import asyncio
import re
from typing import Any, Awaitable, Callable

from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from .admin_events import admin, admin_route, merge, one, query, refusal
from .app import Refusal
from .logring import Ring, to_us
from .ports import Caller, CoreError, EventCore

DIAGNOSTICS = "/api/admin/v1/diagnostics"
REQUESTS = "/api/admin/v1/requests"
_AFTER = re.compile(r"dia-[0-9]{1,18}-[0-9]{1,18}", re.ASCII)


def _account(request: Request, *texts: str) -> dict[str, Any]:
    q = query(request, "account_id", *texts)
    if q["account_id"] is None:
        raise Refusal(422, "invalid_value", "account_id is missing")
    return q


def account_routes(authenticate: Callable[[Request, str], Awaitable[Caller]], core: EventCore, ring: Ring, *,
                   core_timeout_s: float) -> list[Route]:
    async def answered(call: Awaitable[dict[str, Any]]) -> dict[str, Any]:
        try:
            return await asyncio.wait_for(call, core_timeout_s)
        except CoreError as e:
            if e.code == "not_found":
                raise Refusal(404, "not_found", "no such account") from None
            refused = refusal(e)
            if refused is not None:
                raise refused from None
        except (asyncio.TimeoutError, ConnectionError, OSError):
            pass
        raise Refusal(503, "unavailable", "core unavailable", retryable=True)

    async def diagnostics(request: Request) -> Response:
        caller = await admin(authenticate, request)
        q = _account(request, "request_id")
        q["after"] = one(request, "after")
        if q["after"] is not None and not _AFTER.fullmatch(q["after"]):
            raise Refusal(422, "invalid_value", "after is not a cursor")
        return JSONResponse(await answered(core.account_diagnostics(caller, **q)))

    async def requests(request: Request) -> Response:
        caller = await admin(authenticate, request)
        q = _account(request, "request_id")
        theirs = await answered(core.account_requests(caller, **q))
        ours = ring.read(since_us=to_us(q["since"] or 0), request_id=q["request_id"], account=q["account_id"],
                         limit=q["limit"])
        return JSONResponse(merge(theirs, ours, since=q["since"], limit=q["limit"]))

    return [admin_route(DIAGNOSTICS, "readAccountDiagnostics", diagnostics),
            admin_route(REQUESTS, "readAccountRequests", requests)]
