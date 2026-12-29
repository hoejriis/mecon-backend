"""The operations module's routes: the Deployment's retention, as core operations the facade calls for a signed-in
caller. Internal, behind the service token, never on the Proxy allowlist.

    POST /operations/retention         getRetention     {caller}
    POST /operations/settings/preview  previewChanges   {caller, subject_id, body}             (scope ``deployment``)
    POST /operations/settings/apply    applyChanges     {caller, preview_id, key, body}

``subject_id`` is the Deployment's id (this core's ``instance_id``), ``key`` the request's ``Idempotency-Key`` as sent
(null when absent) and ``body`` its JSON body (null when absent). An answer is the contract's own body with 200, or
``{code, retryable}`` with the refusal's status (``settings.ERRORS``).

Each is declared through ``access.core_operation``. The capabilities ``retention.read`` and ``retention.write`` are the
Instance Admin's alone, read on this call: any other account is 403 ``forbidden`` before an id or a key is looked at,
and no agent token reaches them (no area).
"""
from __future__ import annotations

from starlette.routing import Route

from .. import access
from . import settings

READ = "retention.read"
WRITE = "retention.write"


def _request(*optional: str):
    def check(b: object) -> dict:
        if not isinstance(b, dict) or "caller" not in b or not set(b) <= {"caller", *optional}:
            raise access.Malformed()
        return b
    return check


def refused(r: access.Refused):
    """A caller without the Instance Admin flag (or an agent token) is 403 ``forbidden``; the rest is the resolver's."""
    if r.reason == "forbidden":
        return access.json_answer(403, {"code": "forbidden", "retryable": False})
    return access.refusal(r)


def routes(identity) -> list[Route]:
    async def write(fn) -> tuple[int, dict]:
        try:
            return 200, await identity.write(fn)
        except settings.Refusal as r:
            return r.status, {"code": r.code, "retryable": False}

    async def read(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        return 200, await identity.read(settings.retention)

    async def preview(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return await write(lambda c: settings.preview(c, allowed.account_id, body.get("subject_id"), body.get("body"),
                                                      now))

    async def apply(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return await write(lambda c: settings.apply(c, allowed.account_id, body.get("preview_id"), body.get("key"),
                                                    body.get("body"), now))

    def op(path, name, capability, request, answer):
        return access.core_operation(identity, path, name, capability=capability, request=request, answer=answer,
                                     refuse=refused)

    return [
        op("/operations/retention", "getRetention", READ, _request(), read),
        op("/operations/settings/preview", "previewChanges", WRITE, _request("subject_id", "body"), preview),
        op("/operations/settings/apply", "applyChanges", WRITE, _request("preview_id", "key", "body"), apply),
    ]
