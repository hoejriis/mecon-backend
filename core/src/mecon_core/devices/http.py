"""The devices module's route: reader-core ``listDevices`` (contracts/reader-core/v1).

    POST /reader/devices/list     listDevices (capability ``devices.list``: the devices assigned to the caller)

Declared through ``access.core_operation``, so the service token, the body, the core's availability and the caller's
session are checked first. The list is scoped in its query by ``access.scope`` (the caller's live assignments, read
from the tables on this call) and paged by device id: one row more than ``limit`` tells whether a next page exists,
and ``next_cursor`` holds the last id the caller was shown, signed for this list and this account. A cursor that is
not this list's, not this caller's, or was changed is 422 ``invalid``, never the first page.

``reachability`` and ``last_seen`` are the last live status the core holds for the device (``store.presence``), read on
the call; ``firmware_version`` is what the device reported when it enrolled and ``enrolment_state`` whether it did. The
core is told no battery level: ``battery_pct`` is null and ``capability_evidence`` empty. ``observed_at`` is the time
the device's record last changed.
"""
from __future__ import annotations

import logging

import time

from starlette.concurrency import run_in_threadpool
from starlette.routing import Route

from .. import access
from . import store
from .enrolment import Refused, error

PATH = "/reader/devices/list"
LIST = "listDevices"
LIMIT_DEFAULT = 50


LOG = logging.getLogger("mecon_core.devices.http")

def iso(ts: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


def page_request(b: object) -> dict:
    """PageRequest: ``caller``, an optional ``cursor`` (1 to 512 characters) and ``limit`` (1 to 200)."""
    if not isinstance(b, dict) or "caller" not in b or not set(b) <= {"caller", "cursor", "limit"}:
        raise access.Malformed()
    if "cursor" in b and (not isinstance(b["cursor"], str) or not 1 <= len(b["cursor"]) <= access.CURSOR_MAX):
        raise access.Malformed()
    if "limit" in b and (isinstance(b["limit"], bool) or not isinstance(b["limit"], int) or not 1 <= b["limit"] <= 200):
        raise access.Malformed()
    return b


def device(row: tuple, held: dict | None) -> dict:
    device_id, role, label, updated_at, lifecycle, enrolled, hello = row
    return {"id": device_id, "role": role, "label": label, "capability_evidence": {}, "battery_pct": None,
            "reachability": store.reachability(held, lifecycle),
            "last_seen": None if held is None else iso(held["live_at"]),
            "firmware_version": store.said_version(hello), "enrolment_state": "enrolled" if enrolled else "not_enrolled",
            "observed_at": iso(updated_at)}


def routes(identity, cursors: access.Cursors) -> list[Route]:
    async def answer(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        limit = body.get("limit", LIMIT_DEFAULT)
        try:
            after = cursors.decode(allowed, LIST, body["cursor"]) if "cursor" in body else ""
        except access.InvalidCursor:
            return 422, access.INVALID_CURSOR
        now = identity.now()

        def read(c):
            s = access.scope(c, allowed)
            return [(r, store.presence(c, r[0], now)) for r in store.devices_page(c, s.sql, s.params, after, limit + 1)]
        rows = await identity.read(read)
        shown = rows[:limit]
        nxt = cursors.encode(allowed, LIST, shown[-1][0][0]) if len(rows) > limit else None
        return 200, {"items": [device(*r) for r in shown], "next_cursor": nxt, "as_of": iso(now)}

    return [access.core_operation(identity, PATH, LIST, capability="devices.list", request=page_request,
                                  answer=answer)]


# -- enrolment (contracts/device-management/v1) ----------------------------------------------------------------------
#
#     POST /device-management/enrolments/create   createEnrolment   {caller, fleet_id, idempotency_key, request}
#     POST /device-management/enrolments/read     getEnrolment      {caller, enrolment_id}
#     POST /device-management/enrolments/bind     bindEnrolment     {caller, enrolment_id, request}
#     POST /device-management/enrolments/confirm  confirmEnrolment  {caller, enrolment_id, request}
#     POST /device-management/enrolments/cancel   cancelJob         {caller, job_id}    (an enrolment's job only)
#
# Each is declared through ``access.core_operation``: the service token, the envelope and the core's availability,
# then the caller's session (401 ``unauthenticated``). ``createEnrolment`` is decided by the resolver on the fleet
# (``enrolment.create``: no relation is 404 ``not_found``, a relation without owning it 403 ``forbidden``); a request
# without an ``Idempotency-Key`` is 400 ``bad_request`` before that. The other four are decided by the enrolment's own
# rule (``enrolment.Enrolments``), which names whom an enrolment is visible to; the resolver checks the session (and
# an agent token's area, access and fleet). The request itself (``request``) is judged by the operation, in the
# contract's order, never by the envelope check. An answer is ``{code, retryable}``; the facade adds the rest.

DM = "/device-management"


def _envelope(*names: str):
    def check(b: object) -> dict:
        if not isinstance(b, dict) or "caller" not in b or not set(b) <= {"caller", *names}:
            raise access.Malformed()
        for n in names:
            if n == "request":
                if n not in b:
                    raise access.Malformed()
            elif n != "idempotency_key" and (not isinstance(b.get(n), str) or not 1 <= len(b[n]) <= 128):
                raise access.Malformed()
        return b
    return check


def _refused(r: access.Refused):
    """A session that ended (or an account that is not enabled) is 401 ``unauthenticated``; no relation is 404
    ``not_found``; a relation without the right is 403 ``forbidden``."""
    code = {"session_ended": "unauthenticated", "forbidden": "forbidden"}.get(r.reason, "not_found")
    return access.json_answer(*error(code))


def _no_key(body: dict, ref: access.CallerRef) -> tuple[int, dict] | None:
    k = body.get("idempotency_key")
    if not isinstance(k, str) or not 1 <= len(k) <= 128:
        return error("bad_request")
    return None


async def administer_broker(identity, enrolments, status: int, answer: dict) -> None:
    """After a confirmation has committed: the device's broker client through the same ``DeviceEnrolment.ensure`` step
    ``broker ensure-client`` runs, outside any transaction, and the login recorded once the broker has it. A refusal
    leaves the enrolment as it is; the device is then counted by the startup sweep and repaired by the command."""
    target = await identity.read(lambda c: enrolments.broker_target(c, status, answer))
    if target is None:
        return
    device_id, *ids = target
    hook = enrolments.broker_enrolment
    if await run_in_threadpool(hook.enrolled, *ids):
        login, now = hook.login_of(ids[1]), identity.now()
        try:  # the enrolment is committed and answered 200 whatever happens here: a row not written is what the
            await identity.write(lambda c: store.record_broker_login(c, device_id, login, "created", now))
        except Exception:  # noqa: BLE001 - startup sweep counts and ``broker ensure-client`` records
            LOG.error("broker login of %s created but not recorded", device_id, exc_info=True,
                      extra={"device": device_id, "login": login})


def enrolment_routes(identity, enrolments) -> list[Route]:
    async def run(fn) -> tuple[int, dict]:
        now = identity.now()
        try:
            return await identity.write(lambda c: fn(c, now))
        except Refused as r:
            return error(r.code)

    def scope(allowed: access.Allowed) -> str | None:
        return allowed.token.fleet_id if allowed.token is not None else None

    async def create(allowed, body):
        return await run(lambda c, now: enrolments.create(c, allowed.account_id, body["fleet_id"],
                                                          body["idempotency_key"], body["request"], now))

    async def read(allowed, body):
        return await run(lambda c, now: enrolments.read(c, allowed.account_id, body["enrolment_id"], now,
                                                        scope(allowed)))

    async def listing(allowed, body):
        return await run(lambda c, now: enrolments.listing(c, allowed.account_id, now, scope(allowed)))

    async def bind(allowed, body):
        return await run(lambda c, now: enrolments.bind(c, allowed.account_id, body["enrolment_id"], body["request"],
                                                        now, scope(allowed)))

    async def confirm(allowed, body):
        status, answer = await run(lambda c, now: enrolments.confirm(c, allowed.account_id, body["enrolment_id"],
                                                                     body["request"], now, scope(allowed)))
        await administer_broker(identity, enrolments, status, answer)
        return status, answer

    async def cancel(allowed, body):
        return await run(lambda c, now: enrolments.cancel(c, allowed.account_id, body["job_id"], now))

    op = access.core_operation
    return [
        op(identity, f"{DM}/enrolments/create", "createEnrolment", capability="enrolment.create",
           request=_envelope("fleet_id", "idempotency_key", "request"), answer=create,
           resource=lambda b: b["fleet_id"], before=_no_key, refuse=_refused),
        op(identity, f"{DM}/enrolments/read", "getEnrolment", capability="enrolment.read",
           request=_envelope("enrolment_id"), answer=read, refuse=_refused),
        op(identity, f"{DM}/enrolments/list", "listEnrolments", capability="enrolment.read",
           request=_envelope(), answer=listing, refuse=_refused),
        op(identity, f"{DM}/enrolments/bind", "bindEnrolment", capability="enrolment.complete",
           request=_envelope("enrolment_id", "request"), answer=bind, refuse=_refused),
        op(identity, f"{DM}/enrolments/confirm", "confirmEnrolment", capability="enrolment.complete",
           request=_envelope("enrolment_id", "request"), answer=confirm, refuse=_refused),
        op(identity, f"{DM}/enrolments/cancel", "cancelJob", capability="enrolment.create",
           request=_envelope("job_id"), answer=cancel, refuse=_refused),
    ]
