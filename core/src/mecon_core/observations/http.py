"""The observations module's routes: the admin-api public observation sources, as core operations the facade calls for
a signed-in caller. Internal, behind the service token, never on the Proxy allowlist.

    POST /observations/sources/list    listSources    {caller}
    POST /observations/sources/create  createSource   {caller, key, body}
    POST /observations/sources/action  runAction      {caller, key, body}   (source.pause, source.resume)

``key`` is the request's ``Idempotency-Key`` as sent (null when absent) and ``body`` its JSON body as sent (null when it
is not JSON). An answer is the admin-api's own body with its status (200, 201), or ``{code, retryable}`` with the
refusal's (``sources.ERRORS``).

Each is declared through ``access.core_operation``: the service token, the request's shape and that the core can answer
come first, then the session (403 ``session_ended``), then the caller's Instance Admin flag, read on this call: any
other account, a Fleet Owner included, is 403 ``forbidden``, and no agent token reaches either route (the capabilities
``sources.read`` and ``sources.write`` have no area). A registration and its audit entry commit in one transaction.
"""
from __future__ import annotations

import secrets

from starlette.routing import Route

from .. import access
from . import sources

READ = "sources.read"
WRITE = "sources.write"


def error(code: str) -> tuple[int, dict]:
    return sources.ERRORS[code], {"code": code, "retryable": False}


def new_id() -> str:
    """A source id within the contract's ``Id`` (``^[A-Za-z0-9._-]{1,64}$``): ``src_`` and 16 hex digits."""
    return "src_" + secrets.token_hex(8)


def _request(*optional: str):
    def check(b: object) -> dict:
        if not isinstance(b, dict) or "caller" not in b or not set(b) <= {"caller", *optional}:
            raise access.Malformed()
        return b
    return check


def refused(r: access.Refused):
    """An ended session is 403 ``session_ended``; a caller without the Instance Admin flag (or an agent token) is 403
    ``forbidden``; anything else is the resolver's own answer."""
    if r.reason == "forbidden":
        return access.json_answer(403, {"code": "forbidden", "retryable": False})
    return access.refusal(r)


def routes(identity) -> list[Route]:
    async def listing(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return 200, await identity.read(lambda c: sources.list_sources(c, now))

    async def create(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        try:
            return 201, await identity.write(
                lambda c: sources.create(c, allowed.account_id, body.get("key"), body.get("body"), now, new_id))
        except sources.Refusal as r:
            return error(r.code)

    async def action(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        try:
            return 200, await identity.write(
                lambda c: sources.run_action(c, allowed.account_id, body.get("key"), body.get("body"), now))
        except sources.Refusal as r:
            return error(r.code)

    def op(path, name, capability, request, answer):
        return access.core_operation(identity, path, name, capability=capability, request=request, answer=answer,
                                     refuse=refused)

    return [
        op("/observations/sources/list", "listSources", READ, _request(), listing),
        op("/observations/sources/create", "createSource", WRITE, _request("key", "body"), create),
        op("/observations/sources/action", "runAction", WRITE, _request("key", "body"), action),
    ]
