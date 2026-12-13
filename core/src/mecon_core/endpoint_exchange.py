"""The two session-exchange operations of endpoint discovery (``contracts/reader-core/v1`` draft 18, Issue #177), routes of
every core with ``[identity]``:

    POST /reader/endpoint-discovery/grant      issueEndpointGrant   {caller, audience_instance_id}   200 {grant}
    POST /reader/endpoint-discovery/exchange   acceptEndpointGrant  {grant, origin}                  200 {session, expires}

They are framework code, as ``access`` is: they join the federation module (the instance key, the catalogue, the grant's
own checks: ``federation.api``) and the identity module (the session, the replay record, the new session:
``Identity``), and import only those two public interfaces. Without ``[endpoints]`` (``discovery`` is None) each answers
404 ``not_found`` after the checks the transport owes (service token, schema, the caller of a grant).

**issueEndpointGrant** is a caller-scoped ``core_operation`` (capability ``endpoints.grant``: the caller's own account,
and no area, so no agent token reaches it: a token's caller reference is 404 ``not_found``). It signs a grant for the
caller's account naming ``audience_instance_id``, which is 422 ``invalid`` unless an instance of the catalogue, and 403
``authorization_stale`` while the instance is stale. The grant's ``session_exp`` is the end of the caller's own session,
which for an exchanged session is the end the exchange gave it: a chain never outlives the sign-in it started from.

**acceptEndpointGrant** is pre-session (the grant is the credential). In order: the service token (401), the body's schema
(422 ``malformed_request``), whether the core can answer (503), discovery configured (404), the Origin rule (403
``origin_rejected``: the exact allow-list of ``[identity] origins``; ``Sec-Fetch-Site`` is no alternative, and no
Origin is never allowed), then ``Discovery.check_grant`` (``foreign_deployment``, ``unknown_issuer``, ``bad_signature``,
``wrong_audience``, ``grant_expired``, all 403), then the identity module's one write (``grant_replayed`` 409,
``user_not_authorized`` 403, ``authorization_stale`` 403, else the session). The session is the ordinary session of a
sign-in, marked exchanged, ending at the earlier of the grant's ``session_exp`` and twelve hours after the exchange.

Nothing is logged here, and no exception text leaves: a grant, its ``jti`` and a session id appear in no log line.
"""
from __future__ import annotations

import json

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from . import access
from .errors import CoreUnavailable
from .federation import api as federation_api

GRANT_PATH = "/reader/endpoint-discovery/grant"
EXCHANGE_PATH = "/reader/endpoint-discovery/exchange"
CAPABILITY = "endpoints.grant"
NO_STORE = {"Cache-Control": "no-store"}
NOT_FOUND = {"code": "not_found", "retryable": False}


def grant_request(b: object) -> dict:
    if not isinstance(b, dict) or set(b) != {"caller", "audience_instance_id"}:
        raise access.Malformed()
    aud = b["audience_instance_id"]
    if not isinstance(aud, str) or not federation_api.INSTANCE_TEXT.fullmatch(aud):
        raise access.Malformed()
    return b


def exchange_request(b: object) -> dict:
    if not isinstance(b, dict) or set(b) != {"grant", "origin"}:
        raise access.Malformed()
    try:
        federation_api.grant_shape(b["grant"])
    except ValueError:
        raise access.Malformed() from None
    if b["origin"] is not None and (not isinstance(b["origin"], str) or len(b["origin"]) > 2048):
        raise access.Malformed()
    return b


def origin_listed(origin: str | None, allow: tuple[str, ...]) -> bool:
    """The exchange's Origin rule: the Origin, one trailing ``/`` removed, is on the allow-list. Unlike a login there is
    no ``Sec-Fetch-Site`` alternative, and a request with no Origin is refused."""
    if origin is None:
        return False
    return (origin[:-1] if origin.endswith("/") else origin) in allow


def routes(identity, discovery: "federation_api.Discovery | None") -> list[Route]:
    def json_answer(status: int, body: dict) -> JSONResponse:
        return JSONResponse(body, status_code=status, headers=NO_STORE)

    async def issue(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        if discovery is None:
            return 404, NOT_FOUND
        now = identity.now()
        end = await identity.session_end(allowed.account_id, body["caller"]["session_ref"])
        if end is None:  # the session ended between the resolver's check and this read
            return 403, {"code": "session_ended", "retryable": False}
        try:
            grant = discovery.issue_grant(allowed.account_id, body["audience_instance_id"], end, now)
        except federation_api.GrantRefused as r:
            if r.code == "unknown_audience":
                return 422, {"code": "invalid", "retryable": False}
            return 403, {"code": r.code, "retryable": False}
        return 200, {"grant": grant}

    grant_route = access.core_operation(identity, GRANT_PATH, "issueEndpointGrant", capability=CAPABILITY,
                                        request=grant_request, answer=issue)

    async def exchange(request: Request) -> JSONResponse:
        if not identity.service_token_ok(request.headers.get("authorization")):
            return json_answer(401, access.SERVICE_UNAUTHORIZED)
        try:
            body = exchange_request(json.loads(await request.body()))
        except (access.Malformed, ValueError, UnicodeDecodeError, RecursionError):
            return json_answer(422, access.MALFORMED)
        try:
            await identity.available()
            if discovery is None:
                return json_answer(404, NOT_FOUND)
            if not origin_listed(body["origin"], identity.cfg.origins):
                return json_answer(403, {"code": "origin_rejected", "retryable": False})
            grant = body["grant"]
            now = identity.now()
            try:
                discovery.check_grant(grant, now)
            except federation_api.GrantRefused as r:
                return json_answer(403, {"code": r.code, "retryable": False})
            status, out = await identity.accept_grant(
                grant["iss"], grant["jti"], grant["exp"], federation_api.GRANT_SKEW_S, grant["user"],
                grant["session_exp"], federation_api.EXCHANGED_MAX_S, discovery.stale(now))
        except CoreUnavailable:
            return JSONResponse(access.UNAVAILABLE, status_code=503, headers={**NO_STORE, "Retry-After": "1"})
        if status != 200:
            return json_answer(status, out)
        return json_answer(200, {"session": {"credential": out["credential"], "expires_at": out["expires_at"]},
                                 "expires": out["expires"]})

    return [grant_route, Route(EXCHANGE_PATH, exchange, methods=["POST"])]
