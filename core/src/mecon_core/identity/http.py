"""The identity module's routes: contracts/session-lookup/v1 and the session operations of contracts/reader-core/v1.

    POST /lookup                  lookupCaller
    GET  /revocations             streamRevocations (SSE)
    POST /reader/login/start      startLogin
    POST /reader/login/poll       pollLogin
    POST /reader/login/approve    approveLogin (draft: the POST from a sign-in link's confirmation page)
    POST /reader/login/confirm    confirmLogin (draft: the asking Reader's code releases its session)
    POST /reader/logout           logout

Every route checks, in order: the service token (401 ``service_unauthorized``; nothing else is read), the body
against the operation's request schema (422, a fixed body that echoes nothing), whether the core can answer (503),
then the operation's own answer. These routes belong on the deployment's private network, never on the Proxy.
"""
from __future__ import annotations

import ipaddress
import json
from collections.abc import Awaitable, Callable

from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.routing import Route

from ..errors import CoreUnavailable
from . import store
from .service import Identity

NO_STORE = {"Cache-Control": "no-store"}
SERVICE_UNAUTHORIZED = {"code": "service_unauthorized"}
LOOKUP_MALFORMED = {"code": "malformed_request"}
LOOKUP_UNAVAILABLE = {"reason": "core_unavailable", "retryable": True}
CORE_MALFORMED = {"code": "malformed_request", "retryable": False}
CORE_UNAVAILABLE = {"code": "core_unavailable", "retryable": True}
RETRY_AFTER = {"Retry-After": "1"}


class Malformed(Exception):
    pass


def _json(status: int, body: dict, headers: dict | None = None) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers={**NO_STORE, **(headers or {})})


# -- request schemas ---------------------------------------------------------------------------------------------------

def _object(body: object, required: tuple[str, ...], optional: tuple[str, ...] = ()) -> dict:
    if not isinstance(body, dict):
        raise Malformed()
    if not set(required) <= set(body) or not set(body) <= set(required) | set(optional):
        raise Malformed()
    return body


def _string(v: object, lo: int, hi: int) -> str:
    if not isinstance(v, str) or not lo <= len(v) <= hi:
        raise Malformed()
    return v


def _nullable(v: object, hi: int) -> None:
    if v is not None:
        _string(v, 0, hi)


def _ip_literal(v: object) -> None:
    _string(v, 1, 64)
    if "%" in v:  # type: ignore[operator]  # a zone id is not part of the ipv6 format
        raise Malformed()
    try:
        ipaddress.ip_address(v)  # type: ignore[arg-type]
    except ValueError:
        raise Malformed() from None


def lookup_request(b: object) -> dict:
    b = _object(b, ("credential", "purpose", "origin", "sec_fetch_site"), ("csrf_token", "credential_kind"))
    if b.get("credential_kind", "cookie") not in ("cookie", "agent_token"):
        raise Malformed()
    _string(b["credential"], 1, 4096)
    if b["purpose"] not in ("read", "write", "stream", "session"):
        raise Malformed()
    _nullable(b["origin"], 2048)
    _nullable(b["sec_fetch_site"], 32)
    if "csrf_token" in b:
        _string(b["csrf_token"], 1, 512)
    return b


def login_start_request(b: object) -> dict:
    b = _object(b, ("email", "origin", "sec_fetch_site", "client_address"))
    _string(b["email"], 1, 254)
    try:
        store.normalize_address(b["email"])
    except store.IdentityRefused:
        raise Malformed() from None
    _nullable(b["origin"], 2048)
    _nullable(b["sec_fetch_site"], 32)
    _ip_literal(b["client_address"])
    return b


def login_poll_request(b: object) -> dict:
    b = _object(b, ("request_id", "client_address"))
    _string(b["request_id"], 16, 128)
    _ip_literal(b["client_address"])
    return b


def login_approve_request(b: object) -> dict:
    b = _object(b, ("token", "origin", "sec_fetch_site", "client_address"))
    _string(b["token"], 16, 128)
    _nullable(b["origin"], 2048)
    _nullable(b["sec_fetch_site"], 32)
    _ip_literal(b["client_address"])
    return b


def login_confirm_request(b: object) -> dict:
    b = _object(b, ("request_id", "code", "client_address"))
    _string(b["request_id"], 16, 128)
    _string(b["code"], 1, 32)
    _ip_literal(b["client_address"])
    return b


def caller_request(b: object) -> dict:
    b = _object(b, ("caller",))
    ref = _object(b["caller"], ("user_id", "session_ref"))
    _string(ref["user_id"], 1, 128)
    _string(ref["session_ref"], 1, 128)
    return b


# -- routes ------------------------------------------------------------------------------------------------------------

def routes(identity: Identity) -> list[Route]:
    def guarded(validate: Callable[[object], dict], malformed: dict, unavailable: dict,
                answer: Callable[[Request, dict], Awaitable[Response]]):
        async def handler(request: Request) -> Response:
            if not identity.service_token_ok(request.headers.get("authorization")):
                return _json(401, SERVICE_UNAUTHORIZED)
            try:
                body = validate(json.loads(await request.body()))
            except (Malformed, ValueError, UnicodeDecodeError):
                return _json(422, malformed)
            try:
                return await answer(request, body)
            except CoreUnavailable:
                return _json(503, unavailable, RETRY_AFTER)
        return handler

    def core_op(validate, fn):
        async def answer(_request: Request, body: dict) -> Response:
            status, out = await fn(body)
            return _json(status, out)
        return guarded(validate, CORE_MALFORMED, CORE_UNAVAILABLE, answer)

    async def lookup_answer(request: Request, body: dict) -> Response:
        status, out = await identity.lookup(body)
        if status == 200:
            request.state.account = out["user_id"]  # for the access line
        return _json(status, out)

    async def logout_answer(request: Request, body: dict) -> Response:
        request.state.account = body["caller"]["user_id"]
        return Response(status_code=await identity.logout(body), headers=NO_STORE)

    async def revocations(request: Request) -> Response:
        if not identity.service_token_ok(request.headers.get("authorization")):
            return _json(401, SERVICE_UNAUTHORIZED)
        stream = identity.revocations(request.is_disconnected)
        try:
            first = await stream.__anext__()  # the start of the feed reads the table: a core that cannot is a 503
        except CoreUnavailable:
            return _json(503, LOOKUP_UNAVAILABLE, RETRY_AFTER)

        async def body():
            yield first
            try:
                async for chunk in stream:
                    yield chunk
            except CoreUnavailable:
                return  # the feed ends; the facade treats it as down and subscribes again
        return StreamingResponse(body(), media_type="text/event-stream",
                                 headers={**NO_STORE, "X-Accel-Buffering": "no"})

    return [
        Route("/lookup", guarded(lookup_request, LOOKUP_MALFORMED, LOOKUP_UNAVAILABLE, lookup_answer),
              methods=["POST"]),
        Route("/revocations", revocations, methods=["GET"]),
        Route("/reader/login/start", core_op(login_start_request, identity.start_login), methods=["POST"]),
        Route("/reader/login/poll", core_op(login_poll_request, identity.poll_login), methods=["POST"]),
        Route("/reader/login/approve", core_op(login_approve_request, identity.approve_link), methods=["POST"]),
        Route("/reader/login/confirm", core_op(login_confirm_request, identity.confirm_login), methods=["POST"]),
        Route("/reader/logout", guarded(caller_request, CORE_MALFORMED, CORE_UNAVAILABLE, logout_answer),
              methods=["POST"]),
    ]
