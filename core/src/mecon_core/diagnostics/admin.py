"""What an Instance Admin reads of one account (contracts/admin-api/v1): core operations the facade calls for a signed-in
caller. Internal, behind the service token, never on the Proxy allowlist.

    POST /admin/diagnostics   readAccountDiagnostics   {caller, account_id, since, request_id, after, limit}
                              200 {records, next_after}
    POST /admin/requests      readAccountRequests      {caller, account_id, since, request_id, limit}
                              200 {started_at, held_from, through, events}: this core's own access lines, for the facade to
                              merge with its own

Both are declared through ``access.core_operation`` with the capability ``account_diagnostics.read``: the caller's Instance
Admin flag is read on the call, any other account is 403 ``forbidden``, and an agent token needs the ``admin`` area and no
fleet. Only then is the account looked at: 404 ``not_found`` when there is none.

**The audit entry comes first.** The caller is decided again, and the entry written, in one write transaction. When it does
not commit the answer is 503 and nothing is shown. A refused read writes no entry.
"""
from __future__ import annotations

import re

from starlette.routing import Route

from .. import access
from ..events import refused
from ..identity import api as identity_api
from ..logring import Ring, to_us
from . import store

CAPABILITY = "account_diagnostics.read"
_CURSOR = re.compile(r"dia-([0-9]{1,18})-([0-9]{1,18})", re.ASCII)


class _NoAccount(Exception):
    pass


def _text(v: object) -> bool:
    return isinstance(v, str) and 1 <= len(v) <= 128


def _request(*extra: str):
    keys = {"caller", "account_id", "since", "request_id", "limit", *extra}

    def check(b: object) -> dict:
        if not isinstance(b, dict) or set(b) != keys or not _text(b["account_id"]):
            raise access.Malformed()
        if b["request_id"] is not None and not _text(b["request_id"]):
            raise access.Malformed()
        since, limit = b["since"], b["limit"]
        if since is not None and (type(since) not in (int, float) or not 0 <= since < 1e12):
            raise access.Malformed()
        if type(limit) is not int or not 1 <= limit <= store.READ_MAX:
            raise access.Malformed()
        after = b.get("after")
        if after is not None and not (isinstance(after, str) and _CURSOR.fullmatch(after)):
            raise access.Malformed()
        return b
    return check


def admin_routes(identity, ring: Ring) -> list[Route]:
    async def audited(body: dict, action: str, read=lambda conn, now: None):
        """Write the entry and return what ``read`` finds in the same transaction."""
        now = identity.now()
        ref = access.CallerRef(body["caller"]["user_id"], body["caller"]["session_ref"])

        def write(c):
            allowed = access.authorize(c, ref, CAPABILITY, now=now)
            if identity_api.address(c, body["account_id"]) is None:
                raise _NoAccount()
            store.audit(c, now, allowed.account_id, action, body["account_id"])
            return read(c, now)
        return await identity.write(write)

    async def diagnostics(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        after = body["after"] and tuple(map(int, _CURSOR.fullmatch(body["after"]).groups()))
        try:
            return 200, await audited(body, "diagnostics_read", lambda c, now: store.read(
                c, body["account_id"], now, since=body["since"], request_id=body["request_id"], after=after,
                limit=body["limit"]))
        except _NoAccount:
            return 404, {"code": "not_found", "retryable": False}

    async def requests(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        try:
            await audited(body, "requests_read")
        except _NoAccount:
            return 404, {"code": "not_found", "retryable": False}
        return 200, ring.read(since_us=to_us(body["since"] or 0), request_id=body["request_id"],
                              account=body["account_id"], limit=body["limit"])

    def op(path, name, request, answer):
        return access.core_operation(identity, path, name, capability=CAPABILITY, request=request, answer=answer,
                                     refuse=refused)

    return [op("/admin/diagnostics", "readAccountDiagnostics", _request("after"), diagnostics),
            op("/admin/requests", "readAccountRequests", _request(), requests)]
