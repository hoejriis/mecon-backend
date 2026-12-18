"""The custody routes, served when the app is given a ``Custody`` (``[custody]`` in the config):

    POST /custody/exports/accept   a Companion's export, as the body             200 {accepted, identity_id, state}
    POST /custody/status/read      {caller, device_id}                           200 the status view

**acceptExport** is pre-session: the export's own node-key signature is its credential, and the route is called by
whatever carries the export (a broker subscriber, a Connector, the Reader), which holds the service token. In order:
the service token (401), the body is JSON (422 ``malformed``), the core can answer (503), then ``Custody.accept_export``.
A refusal is a ``custody_refusal`` document (``schemas/custody.schema.json``): its code and nothing else, never any part
of the export. 200 only for an export accepted, or an accepted export delivered again.

**readStatus** is a caller-scoped ``core_operation`` (capability ``custody.status``: the device's assigned user, a
Fleet Owner of its fleet, an Instance Admin). It answers the status view of the device's newest custody, which has no
field that can carry key material, or 404 ``not_found`` when the device has none. An agent token never reaches it.
"""
from __future__ import annotations

import json

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .. import access
from ..errors import CoreUnavailable
from .service import Accepted, Custody

ACCEPT_PATH = "/custody/exports/accept"
STATUS_PATH = "/custody/status/read"
NO_STORE = {"Cache-Control": "no-store"}
STATUS = {"malformed": 422, "foreign_deployment": 403, "wrong_recipient": 403, "unknown_device": 404,
          "device_revoked": 403, "bad_signature": 403, "unknown_job": 404, "stale_assignment": 409,
          "replayed_nonce": 409, "custody_unavailable": 503, "seal_failed": 422, "key_mismatch": 422,
          "custody_exists": 409}


def _answer(status: int, body: dict) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers=NO_STORE)


def routes(identity, custody: Custody) -> list[Route]:
    async def accept(request: Request) -> JSONResponse:
        if not identity.service_token_ok(request.headers.get("authorization")):
            return _answer(401, access.SERVICE_UNAUTHORIZED)
        try:
            doc = json.loads(await request.body())
        except (ValueError, UnicodeDecodeError, RecursionError):
            return _answer(422, {"kind": "custody_refusal", "code": "malformed"})
        try:
            now = identity.now()
            out = await identity.write(lambda c: custody.accept_export(c, doc, now))
        except CoreUnavailable:
            return JSONResponse(access.UNAVAILABLE, status_code=503, headers={**NO_STORE, "Retry-After": "1"})
        if isinstance(out, Accepted):
            return _answer(200, {"accepted": True, "identity_id": out.identity_id, "state": out.state})
        return _answer(STATUS[out.code], {"kind": "custody_refusal", "code": out.code})

    def status_request(b: object) -> dict:
        if (not isinstance(b, dict) or "caller" not in b or set(b) != {"caller", "device_id"}
                or not isinstance(b["device_id"], str) or not 1 <= len(b["device_id"]) <= 64):
            raise access.Malformed()
        return b

    async def status(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        out = await identity.read(lambda c: custody.status(c, body["device_id"]))
        if out is None:
            return 404, {"code": "not_found", "retryable": False}
        return 200, out.view

    return [Route(ACCEPT_PATH, accept, methods=["POST"]),
            access.core_operation(identity, STATUS_PATH, "readCustodyStatus", capability="custody.status",
                                  request=status_request, answer=status, resource=lambda b: b["device_id"])]
