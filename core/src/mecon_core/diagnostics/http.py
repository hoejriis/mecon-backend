"""The diagnostics module's one route: ``submitDiagnostics`` (Reader API draft 29, ``POST /diagnostics``), the core
operation the facade calls for a signed-in caller. Internal, behind the service token, never on the Proxy allowlist.

    POST /diagnostics/submit   submitDiagnostics   {caller, body}

``body`` is the request's JSON body. The facade has bounded its bytes (413 over 64 KiB), which cannot be counted again
here; the core judges the rest: 200 ``{accepted}``, 422 ``invalid``, or 429 ``throttled`` with ``retry_after_s``. The
session is checked again in the transaction that writes (403 ``session_ended``). An agent token has no session and the
capability no area, so it is refused by the resolver. No operation reads the records back yet (Issue #442).
"""
from __future__ import annotations

from starlette.routing import Route

from .. import access
from ..identity import api as identity_api
from . import store

CAPABILITY = "diagnostics.submit"


def _request(b: object) -> dict:
    if not isinstance(b, dict) or set(b) != {"caller", "body"}:
        raise access.Malformed()
    return b


def routes(identity) -> list[Route]:
    async def submit(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        ref = body["caller"]["session_ref"]
        now = identity.now()

        def write(c):
            if identity_api.live_caller(c, allowed.account_id, ref, now) is None:
                raise access.Refused("session_ended")
            return store.add(c, allowed.account_id, ref, rows, now)
        try:
            rows = store.check(body["body"])
            return 200, {"accepted": await identity.write(write)}
        except store.Invalid:
            return 422, {"code": "invalid", "retryable": False}
        except store.Throttled as t:
            return 429, {"code": "throttled", "retryable": True, "retry_after_s": t.retry_after_s}

    return [access.core_operation(identity, "/diagnostics/submit", "submitDiagnostics", capability=CAPABILITY,
                                  request=_request, answer=submit)]
