"""The two reader-core operations of endpoint discovery (``contracts/reader-core/v1``, ``endpointCatalogue`` and
``endpointIdentity``), routes of every core with ``[identity]``. With ``[endpoints]`` they serve; without it (``discovery`` is None) each
answers 401 to a missing or wrong service token and then 404 ``not_found`` with the contract's JSON refusal body (the
contract's ``not_configured``: nothing is signed), which the facade's adapter reads as "not configured" and not as a
malformed answer. Both are pre-session: the facade's service token, no caller reference.

    POST /reader/endpoint-discovery/catalogue   {"form": "public" | "full"}      200 {"catalogue": <signed document>}
    POST /reader/endpoint-discovery/identity    {"nonce", "host"}                200 {"identity": <signed document>}

In order: the service token (401 ``service_unauthorized``), the body against the request schema, exactly its members
(422 ``malformed_request``), then the operation. An identity request for a host this instance does not serve is **404
``not_found``**, the refusal a core with no discovery gives and the one reader-core uses for a thing the caller may not
have, so the answer says nothing about which hosts exist; nothing is signed. The core decides nothing about who may have
the full form: that is the facade's (rule ``cat-forms``).
"""
from __future__ import annotations

import json
from collections.abc import Callable

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .discovery import FORMS, HOST_TEXT, NONCE_TEXT, Discovery

NO_STORE = {"Cache-Control": "no-store"}
CATALOGUE_PATH = "/reader/endpoint-discovery/catalogue"
IDENTITY_PATH = "/reader/endpoint-discovery/identity"
NOT_FOUND = {"code": "not_found", "retryable": False}


class _Malformed(Exception):
    pass


def _catalogue_request(b: object) -> str:
    if not isinstance(b, dict) or set(b) != {"form"} or b["form"] not in FORMS:
        raise _Malformed()
    return b["form"]


def _identity_request(b: object) -> tuple[str, str]:
    if not isinstance(b, dict) or set(b) != {"nonce", "host"}:
        raise _Malformed()
    nonce, host = b["nonce"], b["host"]
    if not isinstance(nonce, str) or not NONCE_TEXT.fullmatch(nonce) or not isinstance(host, str) \
            or not HOST_TEXT.fullmatch(host):
        raise _Malformed()
    return nonce, host


def routes(token_ok: Callable[[str | None], bool], discovery: Discovery | None) -> list[Route]:
    def json_answer(status: int, body: dict) -> JSONResponse:
        return JSONResponse(body, status_code=status, headers=NO_STORE)

    async def body_of(request: Request, parse):
        try:
            return parse(json.loads(await request.body()))
        except (_Malformed, ValueError, UnicodeDecodeError, RecursionError):
            return None

    async def catalogue(request: Request) -> JSONResponse:
        if not token_ok(request.headers.get("authorization")):
            return json_answer(401, {"code": "service_unauthorized"})
        if discovery is None:
            return json_answer(404, NOT_FOUND)
        form = await body_of(request, _catalogue_request)
        if form is None:
            return json_answer(422, {"code": "malformed_request", "retryable": False})
        return json_answer(200, {"catalogue": discovery.catalogue(form)})

    async def identity(request: Request) -> JSONResponse:
        if not token_ok(request.headers.get("authorization")):
            return json_answer(401, {"code": "service_unauthorized"})
        if discovery is None:
            return json_answer(404, NOT_FOUND)
        asked = await body_of(request, _identity_request)
        if asked is None:
            return json_answer(422, {"code": "malformed_request", "retryable": False})
        doc = discovery.identity(*asked)
        if doc is None:
            return json_answer(404, NOT_FOUND)
        return json_answer(200, {"identity": doc})

    return [Route(CATALOGUE_PATH, catalogue, methods=["POST"]), Route(IDENTITY_PATH, identity, methods=["POST"])]
