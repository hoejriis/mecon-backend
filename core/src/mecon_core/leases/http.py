"""The leases module's routes: reader-core ``createLease`` and ``listLeaseKeys`` (contracts/reader-core/v1).

    POST /reader/leases/create   createLease     {caller}
    POST /reader/leases/keys     listLeaseKeys   {caller}

Declared through ``access.core_operation``. A core with no ``[leases]`` answers both 404 ``not_found``; one that
cannot sign answers ``createLease`` 503 ``lease_signing_unavailable`` and still lists its keys. A body with any other
member is 422: the caller can ask for nothing. The capabilities have no area, so an agent token reaches neither.
"""
from __future__ import annotations

from starlette.routing import Route

from .. import access
from ..identity import api as identity_api
from .issue import CannotSign, iso
from .store import served

SIGNING_UNAVAILABLE = {"code": "lease_signing_unavailable", "retryable": False}


def _request(b: object) -> dict:
    if not isinstance(b, dict) or set(b) != {"caller"}:
        raise access.Malformed()
    return b


def routes(identity) -> list[Route]:
    def offered(body: dict, ref: access.CallerRef) -> tuple[int, dict] | None:
        return (404, access.NOT_FOUND) if identity.leases is None else None

    async def create(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        leases, now = identity.leases, identity.now()

        def issue(c):
            c.execute("BEGIN")  # one snapshot for the whole lease; closing the connection ends it
            # Again, in the read that builds the lease: it stays valid for days, whatever ends after it is signed.
            if identity_api.live_caller(c, allowed.account_id, body["caller"]["session_ref"], now) is None:
                raise access.Refused("session_ended")
            return leases.issue(c, allowed.account_id, now)
        try:
            return 200, await identity.read(issue)
        except CannotSign:
            return 503, SIGNING_UNAVAILABLE

    async def keys(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        rows = await identity.read(lambda c: served(c, now))
        return 200, {"keys": [{"key_id": k, "algorithm": "Ed25519", "public_key": public, "status": state,
                               "not_before": iso(start), "not_after": None if end is None else iso(end)}
                              for k, public, state, start, end in rows], "as_of": iso(now)}

    return [access.core_operation(identity, "/reader/leases/create", "createLease", capability="leases.issue",
                                  request=_request, answer=create, before=offered),
            access.core_operation(identity, "/reader/leases/keys", "listLeaseKeys", capability="leases.keys",
                                  request=_request, answer=keys, before=offered)]
