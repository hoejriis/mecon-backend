"""The access-token routes (contracts/access-tokens/v1): mint, list and revoke, mounted in the Reader facade.

They take a browser session only: the Reader API's session cookie, and on the two writes its CSRF token and Origin,
checked by the session lookup as on every other write. A request that presents any `Authorization` header is refused
403 `token_cannot_mint` before anything else, the session lookup and the core included: no token mints, sees or ends a
token. The core checks the same again (`bearer_presented` is never sent true, because such a request never reaches
it, and a caller reference that is a token's is refused there too).

The facade judges nothing else: the mint request is passed to the core as the client sent it (a JSON object of at most
`MAX_BODY` bytes), and the core answers the class, the binding, the label, the fleet, the rate limit and the expiry in
the contract's order. The core's refusals `{code, retryable}` gain the facade's `message` and `request_id`. The mint's
answer carries the secret, once: the facade passes it to the client and keeps, caches and logs nothing of it.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import secrets
from typing import Any, Awaitable, Callable

from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from .app import Refusal, error_response
from .bodies import BodyTooLarge, read_body, scalar_values_only
from .ports import Caller, CoreError, TokenCore

log = logging.getLogger("mecon_reader_backend.tokens")

PREFIX = "/api/tokens/v1"
NO_STORE = {"Cache-Control": "no-store"}
MAX_BODY = 16 * 1024  # a mint request is a few hundred bytes; anything larger is refused unread
TOKEN_ID = re.compile(r"tok-[0-9]{1,60}")  # the contract's TokenId (^tok-[0-9]+$), bounded

# The statuses each operation declares in contracts/access-tokens/v1/openapi.yaml (tests/test_tokens_guards.py checks
# this table against the document).
DECLARED: dict[str, frozenset[int]] = {
    "mintToken": frozenset({201, 401, 403, 404, 422}),
    "listTokens": frozenset({200, 401, 403}),
    "revokeToken": frozenset({200, 401, 403, 404}),
}
# The contract's refusal codes the core answers, and their status. `unauthenticated` arrives as session_ended and
# `rate_limited` carries its own Retry-After (below); anything else is a core the facade cannot read: 503.
CODES = {"token_cannot_mint": 403, "forbidden": 403, "not_found": 404, "invalid_value": 422, "invalid_expiry": 422,
         "fleet_mismatch": 422}
MESSAGES = {"token_cannot_mint": "a token cannot mint, list or revoke tokens", "forbidden": "not permitted",
            "not_found": "not found", "invalid_value": "a value of the request is refused",
            "invalid_expiry": "the expiry is outside the class's bounds", "fleet_mismatch": "the device is not in that fleet"}


def request_id() -> str:
    """The contract's request id: `req-` and digits."""
    return "req-" + str(secrets.randbelow(10 ** 18))


def presents_token(request: Request) -> bool:
    """Any Authorization header: a bearer of any class, known or not, well formed or not."""
    return "authorization" in request.headers


def token_routes(authenticate: Callable[[Request, str], Awaitable[Caller]], core: TokenCore, *,
                 core_timeout_s: float) -> list[Route]:
    def refuse_presented_token(request: Request) -> None:
        # The first check, before the session lookup and the core: no token mints, sees or ends a token.
        if presents_token(request):
            raise Refusal(403, "token_cannot_mint", MESSAGES["token_cannot_mint"])

    async def call(aw: Awaitable[Any]) -> Any:
        try:
            return await asyncio.wait_for(aw, core_timeout_s)
        except CoreError as e:
            if e.code == "session_ended":
                # The session ended, or its account is not enabled: as a session that no longer resolves.
                raise Refusal(401, "unauthenticated", "no valid session", clear_cookie=True) from None
            if e.code == "rate_limited":
                raise Refusal(429, "rate_limited", "too many requests", retryable=True,
                              headers={"Retry-After": str(e.retry_after_s or 60)}) from None
            status = CODES.get(e.code)
            if status is None:
                if e.code not in ("core_unavailable", "unavailable"):
                    log.warning("the core answered a token operation with a code the contract does not declare")
                raise Refusal(503, "unavailable", "core unavailable", retryable=True) from None
            raise Refusal(status, e.code, MESSAGES.get(e.code, "refused")) from None
        except (asyncio.TimeoutError, ConnectionError, OSError):
            raise Refusal(503, "unavailable", "core unavailable", retryable=True) from None

    async def mint_body(request: Request) -> dict[str, Any]:
        try:
            raw = await read_body(request, MAX_BODY)
        except BodyTooLarge:  # this contract's own bound and answer
            raise Refusal(422, "invalid_value", "the request is too large") from None
        try:
            body = scalar_values_only(json.loads(raw))
        except (ValueError, UnicodeDecodeError, RecursionError):
            raise Refusal(422, "invalid_value", "the request is not JSON") from None
        if not isinstance(body, dict):
            raise Refusal(422, "invalid_value", "the request is not an object")
        return body

    def endpoint(op: str, fn: Callable[[Request], Awaitable[Response]]):
        async def handler(request: Request) -> Response:
            rid = request_id()
            try:
                resp = await fn(request)
            except Refusal as r:
                return error_response(rid, r)
            except Exception as exc:  # noqa: BLE001 - only the class: a body here may hold a secret
                log.warning("unhandled error in %s: %s", op, type(exc).__name__,
                            extra={"operation": op, "request_id": rid, "error": type(exc).__name__})
                return error_response(rid, Refusal(503, "unavailable", "internal error", retryable=True))
            resp.headers["Cache-Control"] = "no-store"
            return resp
        handler.__name__ = op
        return handler

    async def mint_token(request: Request) -> Response:
        refuse_presented_token(request)
        caller = await authenticate(request, "write")
        body = await mint_body(request)
        return JSONResponse(await call(core.mint_token(caller, body)), status_code=201)

    async def list_tokens(request: Request) -> Response:
        refuse_presented_token(request)
        caller = await authenticate(request, "read")
        return JSONResponse(await call(core.list_tokens(caller)))

    async def revoke_token(request: Request) -> Response:
        refuse_presented_token(request)
        caller = await authenticate(request, "write")
        token_id = request.path_params["token_id"]
        if not TOKEN_ID.fullmatch(token_id):
            raise Refusal(404, "not_found", MESSAGES["not_found"])  # the answer for a token that does not exist
        return JSONResponse(await call(core.revoke_token(caller, token_id)))

    table = [
        ("/tokens", "POST", "mintToken", mint_token),
        ("/tokens", "GET", "listTokens", list_tokens),
        ("/tokens/{token_id}/revoke", "POST", "revokeToken", revoke_token),
    ]
    return [Route(PREFIX + path, endpoint(op, fn), methods=[method], name=op) for path, method, op, fn in table]
