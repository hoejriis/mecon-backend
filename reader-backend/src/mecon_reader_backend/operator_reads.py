"""The reads an operator's tool makes, mounted in the Reader facade: the jobs and the enrolments of the device management
contract (contracts/device-management/v1) and the broker status of the Admin API (contracts/admin-api/v1).

A browser session or an agent token reads them. ``ROUTES`` gives each route one area of the access tokens contract, and
only that one opens it: an agent token without the area is 403 ``forbidden`` with the core not asked, and the core checks
the area again. No other area stands in for it, ``admin`` for ``fleet`` included. What the caller then sees is the core's
decision: the account's own jobs, the enrolments it may read, and the broker status for an Instance Admin alone.

They are reads: nothing here previews, applies, cancels or enrols, and those operations are not served.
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
from .operator_read_schemas import OPERATIONS
from .ports import Caller, CoreError, OperatorReadsCore
from .tokens import request_id

log = logging.getLogger("mecon_reader_backend.operator_reads")

# Each operation and the one area an agent token needs for it.
ROUTES: dict[str, str] = {
    "listJobs": "fleet",
    "getJob": "fleet",
    "listEnrolments": "fleet",
    "getEnrolment": "fleet",
    "getBrokerStatus": "admin",
}
# The id in each path, by its contract's pattern (bounded): any other is an id that does not exist.
IDS = {"job_id": re.compile(r"job-[0-9]{1,60}"), "enrolment_id": re.compile(r"enr-[0-9]{1,60}")}
DEVICE_ID = re.compile(r"(?!\.{1,2}\Z)[A-Za-z0-9._-]{1,64}")
# The refusals of the core that reach the client with their code; anything else is a core the facade cannot read: 503.
CODES = {"forbidden": (403, "not permitted"), "not_found": (404, "not found")}


def operator_read_routes(authenticate: Callable[[Request, str], Awaitable[Caller]], core: OperatorReadsCore, *,
                         core_timeout_s: float) -> list[Route]:
    async def ask(op: str, caller: Caller, args: dict[str, str]) -> dict[str, Any]:
        try:
            return await asyncio.wait_for(core.read(op, caller, args), core_timeout_s)
        except CoreError as e:
            if e.code == "session_ended":
                raise Refusal(401, "unauthenticated", "no valid session", clear_cookie=True) from None
            if e.code == "rate_limited":
                raise Refusal(429, "rate_limited", "too many requests", retryable=True,
                              headers={"Retry-After": str(e.retry_after_s or 60)}) from None
            if e.code in CODES:
                status, message = CODES[e.code]
                raise Refusal(status, e.code, message) from None
            raise Refusal(503, "unavailable", "core unavailable", retryable=True) from None
        except (asyncio.TimeoutError, ConnectionError, OSError):
            raise Refusal(503, "unavailable", "core unavailable", retryable=True) from None

    async def answer(op: str, request: Request) -> Response:
        caller = await authenticate(request, "read")
        if caller.credential == "agent_token" and caller.capabilities.get(ROUTES[op], "forbidden") == "forbidden":
            raise Refusal(403, "forbidden", "the token does not have this route's area")
        args = dict(request.path_params)
        for name, value in args.items():
            if not IDS[name].fullmatch(value):
                raise Refusal(404, "not_found", "not found")  # the answer for one that does not exist
        device_id = request.query_params.get("device_id") if op == "listJobs" else None
        if device_id is not None:
            if not DEVICE_ID.fullmatch(device_id):
                return JSONResponse({"jobs": []})  # no device has that id, so no job is for it
            args["device_id"] = device_id
        return JSONResponse(await ask(op, caller, args))

    def endpoint(op: str):
        async def handler(request: Request) -> Response:
            rid = request_id()
            try:
                resp = await answer(op, request)
            except Refusal as r:
                if is_bearer(request):
                    r.clear_cookie = False  # a bearer has no cookie: nothing is cleared for it
                return error_response(rid, r)
            except Exception as exc:  # noqa: BLE001 - only the class
                log.warning("unhandled error in %s: %s", op, type(exc).__name__)
                return error_response(rid, Refusal(503, "unavailable", "internal error", retryable=True))
            resp.headers["Cache-Control"] = "no-store"
            return resp
        handler.__name__ = op
        return handler

    return [Route(OPERATIONS[op]["path"], endpoint(op), methods=[OPERATIONS[op]["method"]], name=op) for op in ROUTES]
