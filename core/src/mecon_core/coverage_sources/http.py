"""The coverage sources module's routes: the seven operations of the Reader API's "Native coverage credentials" (draft 22),
as core operations the facade calls for a signed-in caller. Internal, behind the service token, never on the Proxy
allowlist.

    POST /coverage-sources/list      listCoverageSources     {caller}
    POST /coverage-sources/create    createCoverageSource    {caller, key, body}
    POST /coverage-sources/get       getCoverageSource       {caller, source_id}
    POST /coverage-sources/consent   recordCoverageConsent   {caller, source_id, body}
    POST /coverage-sources/withdraw  withdrawCoverageConsent {caller, source_id, body}
    POST /coverage-sources/rotate    rotateCoverageCredential {caller, source_id, key}
    POST /coverage-sources/revoke    revokeCoverageCredential {caller, source_id, credential_id}

``key`` is the request's ``Idempotency-Key`` as sent (null when absent), ``body`` its JSON body as sent (null when it
is not JSON) and ``source_id`` and ``credential_id`` its path members as sent: the core judges them in the contract's
order (``native-order``), so a malformed body for another account's source is still ``not_found``. An answer is the
Reader API's own body with its status (200, 201), or ``{code, retryable}`` with the refusal's.

Each is declared through ``access.core_operation``: the service token, the request's shape and that the core can answer
come first. Then, with the capability off (``[coverage_sources]`` ``enabled = false``, or no such table), 404. Then the
session (403 ``session_ended``). A write is refused 403 ``forbidden`` for an agent token (no token writes
a credential, a consent or a source); the reads take a token whose areas include ``observations``. Every operation
then runs in one transaction.
"""
from __future__ import annotations

from starlette.routing import Route

from .. import access
from . import store

READ = "coverage_sources.read"
WRITE = "coverage_sources.write"


def error(code: str) -> tuple[int, dict]:
    return store.ERRORS[code], {"code": code, "retryable": False}


def _base(b: object, extra: frozenset[str]) -> dict:
    if not isinstance(b, dict) or "caller" not in b or not set(b) <= {"caller"} | extra:
        raise access.Malformed()
    return b


def _text(b: dict, name: str) -> None:
    if name in b and not (isinstance(b[name], str) and len(b[name]) <= 1024):
        raise access.Malformed()


def _request(*members: str, optional: tuple[str, ...] = ()):
    def check(b: object) -> dict:
        b = _base(b, frozenset(members) | frozenset(optional))
        if not set(members) <= set(b):
            raise access.Malformed()
        for m in (*members, *optional):
            if m in ("body",):
                continue
            if m == "key" and b.get("key") is None:
                continue
            _text(b, m)
        return b
    return check


def disabled(identity):
    """The capability off: every operation is 404 ``not_found``, the answer for a route that does not exist."""
    def before(body: dict, ref: access.CallerRef) -> tuple[int, dict] | None:
        return None if identity.coverage_sources else error("not_found")
    return before


def refused(r: access.Refused):
    """A refusal of the resolver: an ended session is 403 ``session_ended`` (reader-core's answer); an agent token on
    a write is 403 ``forbidden``; anything else is the same 404."""
    if r.reason == "forbidden":
        return access.json_answer(*error("forbidden"))
    return access.refusal(r)


def routes(identity) -> list[Route]:
    async def read(fn):
        try:
            return await identity.read(fn)
        except store.Refusal as r:
            return error(r.code)

    async def write(fn):
        try:
            return await identity.write(fn)
        except store.Refusal as r:
            return error(r.code)

    async def listing(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return 200, await identity.read(lambda c: store.listing(c, allowed.account_id, now))

    async def get(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return await read(lambda c: (200, store.get(c, allowed.account_id, body["source_id"], now)))

    async def create(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return await write(lambda c: store.create(c, allowed.account_id, body.get("key"), body.get("body"), now))

    async def consent(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return await write(lambda c: store.record_consent(c, allowed.account_id, body["source_id"],
                                                          body.get("body"), now))

    async def withdraw(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return await write(lambda c: store.withdraw_consent(c, allowed.account_id, body["source_id"],
                                                            body.get("body"), now))

    async def rotate(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return await write(lambda c: store.rotate(c, allowed.account_id, body["source_id"], body.get("key"), now))

    async def revoke(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return await write(lambda c: store.revoke(c, allowed.account_id, body["source_id"], body["credential_id"], now))

    def op(path, name, capability, request, answer):
        return access.core_operation(identity, path, name, capability=capability, request=request, answer=answer,
                                     before=disabled(identity), refuse=refused)

    return [
        op("/coverage-sources/list", "listCoverageSources", READ, _request(), listing),
        op("/coverage-sources/create", "createCoverageSource", WRITE, _request(optional=("key", "body")), create),
        op("/coverage-sources/get", "getCoverageSource", READ, _request("source_id"), get),
        op("/coverage-sources/consent", "recordCoverageConsent", WRITE,
           _request("source_id", optional=("body",)), consent),
        op("/coverage-sources/withdraw", "withdrawCoverageConsent", WRITE,
           _request("source_id", optional=("body",)), withdraw),
        op("/coverage-sources/rotate", "rotateCoverageCredential", WRITE,
           _request("source_id", optional=("key",)), rotate),
        op("/coverage-sources/revoke", "revokeCoverageCredential", WRITE,
           _request("source_id", "credential_id"), revoke),
    ]
