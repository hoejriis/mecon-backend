"""The routes of the device-management job operations (``dm``). Internal to the jobs module.

    POST /device-management/previews/create   previewOperation  {caller, device_id, request}
    POST /device-management/previews/apply     applyPreview       {caller, preview_id, idempotency_key, confirm_token?}
    POST /device-management/jobs/read          getJob             {caller, job_id}
    POST /device-management/jobs/list          listJobs           {caller, device_id?}
    POST /device-management/jobs/cancel        cancelJob          {caller, job_id}

Each is declared through ``access.core_operation``: the service token, the envelope and the core's availability, then
the caller's session (401 ``unauthenticated``). A preview is decided by the resolver on the device (``device.change``:
no relation is 404 ``not_found``, a relation without being a Fleet Owner of its fleet 403 ``forbidden``). An apply
needs an ``Idempotency-Key`` (400 ``bad_request`` without) and is decided on the preview's device inside the operation,
in the contract's order. The jobs are the caller's own, read and cancelled by the resolver's ``jobs.read`` and
``jobs.cancel`` on the caller's own account. An answer is ``{code, retryable}``; the facade adds the rest.
"""
from __future__ import annotations

from collections.abc import Callable

from starlette.routing import Route

from .. import access
from ..identity import api as identity_api
from .dm import STATUS, DeviceJobs, Refused, error

DM = "/device-management"


def _envelope(required: tuple[str, ...], optional: tuple[str, ...] = ()):
    def check(b: object) -> dict:
        if not isinstance(b, dict) or "caller" not in b or not set(b) <= {"caller", *required, *optional} \
                or not set(required) <= set(b):
            raise access.Malformed()
        for n in required:
            if n == "request":
                continue
            if not isinstance(b[n], str) or not 1 <= len(b[n]) <= 128:
                raise access.Malformed()
        if "device_id" in optional and "device_id" in b and (not isinstance(b["device_id"], str)
                                                              or not 1 <= len(b["device_id"]) <= 128):
            raise access.Malformed()
        if "idempotency_key" in b and not isinstance(b["idempotency_key"], str):
            raise access.Malformed()
        if "confirm_token" in b and (not isinstance(b["confirm_token"], str) or len(b["confirm_token"]) > 128):
            raise access.Malformed()
        return b
    return check


def _refused(r: access.Refused):
    """A session that ended is 401 ``unauthenticated``; no relation is 404 ``not_found``; a relation without the
    right is 403 ``forbidden``."""
    code = {"session_ended": "unauthenticated", "forbidden": "forbidden"}.get(r.reason, "not_found")
    return access.json_answer(*error(code))


def _no_key(body: dict, ref: access.CallerRef) -> tuple[int, dict] | None:
    k = body.get("idempotency_key")
    if not isinstance(k, str) or not 1 <= len(k) <= 128:
        return error("bad_request")
    return None


def _runner(identity, jobs: DeviceJobs):
    if jobs.clock is None:
        jobs.clock = identity.now
    jobs.mails = identity.mail is not None

    async def run(fn) -> tuple[int, dict]:
        try:
            return await identity.write(fn)
        except Refused as r:
            return error(r.code)
    return run


def job_read_routes(identity, jobs: DeviceJobs) -> list[Route]:
    """``getJob`` and ``listJobs`` alone. An agent token that names a fleet reads the jobs of that fleet only."""
    run = _runner(identity, jobs)

    def scope(allowed: access.Allowed) -> str | None:
        return allowed.token.fleet_id if allowed.token is not None else None

    async def read(allowed, body):
        return await run(lambda c: jobs.job(c, allowed.account_id, body["job_id"], scope(allowed)))

    async def listing(allowed, body):
        return await run(lambda c: jobs.jobs(c, allowed.account_id, body.get("device_id"), scope(allowed)))

    return [
        access.core_operation(identity, f"{DM}/jobs/read", "getJob", capability="jobs.read",
                              request=_envelope(("job_id",)), answer=read, refuse=_refused),
        access.core_operation(identity, f"{DM}/jobs/list", "listJobs", capability="jobs.read",
                              request=_envelope((), ("device_id",)), answer=listing, refuse=_refused),
    ]


def dm_routes(identity, jobs: DeviceJobs, device_ended: Callable[[str, str], None] | None = None) -> list[Route]:
    """``device_ended(device_id, account_id)`` is called once a removal, a revocation or a report of loss has committed
    (never for a replay, a refusal or a change that ends no credentials): the app then retires the device's broker login. It must not block or raise."""
    run = _runner(identity, jobs)

    async def preview(allowed, body):
        ref = access.CallerRef(body["caller"]["user_id"], body["caller"]["session_ref"])
        return await run(lambda c: jobs.preview(c, ref, allowed.account_id, body["device_id"], body["request"]))

    async def apply(allowed, body):
        ref = access.CallerRef(body["caller"]["user_id"], body["caller"]["session_ref"])
        ended: list[str] = []
        invitations: list = []

        def invite(c, address, actor, now):
            try:
                mail = identity.invite_to_offer(c, address, actor, now)
            except identity_api.MailCapped:
                raise Refused("unavailable") from None
            if mail is not None:
                invitations.append(mail)

        def fn(c):
            status, answer = jobs.apply(c, ref, allowed.account_id, body["preview_id"], body["idempotency_key"],
                                        body.get("confirm_token"), invite)
            device_id = jobs.ended_device(c, body["preview_id"]) if status == 202 else None
            if device_id is not None:
                ended.append(device_id)
            return status, answer

        out = await run(fn)
        if out[0] == 202:  # the write has committed; a mail that is not sent changes no answer
            for mail in invitations:
                identity.mail.put(mail)
        if ended and out[0] == 202 and device_ended is not None:  # the write has committed
            device_ended(ended[0], allowed.account_id)
        return out

    async def cancel(allowed, body):
        return await run(lambda c: jobs.cancel(c, allowed.account_id, body["job_id"]))

    op = access.core_operation
    return [
        op(identity, f"{DM}/previews/create", "previewOperation", capability="device.change",
           request=_envelope(("device_id", "request")), answer=preview, resource=lambda b: b["device_id"],
           refuse=_refused),
        op(identity, f"{DM}/previews/apply", "applyPreview", capability="device.change",
           request=_envelope(("preview_id",), ("idempotency_key", "confirm_token")), answer=apply, before=_no_key,
           refuse=_refused),
        *job_read_routes(identity, jobs),
        op(identity, f"{DM}/jobs/cancel", "cancelJob", capability="jobs.cancel", request=_envelope(("job_id",)),
           answer=cancel, refuse=_refused),
    ]


__all__ = ["dm_routes", "job_read_routes", "STATUS"]
