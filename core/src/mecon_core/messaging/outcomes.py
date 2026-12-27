"""A send's outcome, from its job (the jobs module's ``JobObserver``). Internal to the module.

The job's caller is the attempt's account and its idempotency key the attempt id. The device's words move the attempt:
``duty-held``, ``transmitted`` (the count and first time of it kept), ``acked`` and ``timed-out``. A job that ended
says the rest: ``failed``, ``refused`` and ``cancelled`` are ``failed`` (the device ran it and it failed, or nothing
was sent); the device's own ``unknown`` is ``unknown``; a job nothing settled (the abandon deadline, a device that lost
it) ends a queued or duty-held attempt ``unknown`` and leaves what the device did report; a job that expired before it
was delivered is ``unknown``. ``sends.TRANSITIONS`` refuses every move back.

An attempt that went out is one outbound message of the history, listed once, for the holder who sent it. Nothing here
creates, signs or delivers a job: no outcome is ever sent again.
"""
from __future__ import annotations

import json
import sqlite3

from . import history, sends

_SEND_OP = "message.send"


def _ending(state: str, reason: str | None, device_state: str | None, status: str) -> str | None:
    if state in ("failed", "refused", "cancelled"):
        return "failed"
    if state == "expired":
        return "unknown"
    if state == "unknown":
        unsettled = reason != "device_reported_unknown"
        return None if unsettled and status not in ("queued", "duty_held") else "unknown"
    return {"duty-held": "duty_held", "timed-out": "timed_out"}.get(device_state)


def job_changed(conn: sqlite3.Connection, p) -> None:
    """Move the attempt of a send's job to what ``p`` (a ``JobProgress``) says, in the job's transaction."""
    if p.op != _SEND_OP or p.idempotency_key is None:
        return
    attempt = sends.of_job(conn, p.caller, p.idempotency_key)
    if attempt is None:
        return

    def move(status: str) -> None:
        sends.record_status(conn, attempt.attempt_id, status, p.at, transmissions=p.transmissions,
                            first_transmitted_at=p.first_transmitted_at)

    if p.transmissions:
        move("transmitted")
        sends.record_transmissions(conn, attempt.attempt_id, p.transmissions, p.at)
    if p.acked_at is not None:
        move("acked")
    status = sends.of_job(conn, p.caller, p.idempotency_key).status
    ending = _ending(p.state, p.reason, p.device_state, status)
    if ending is not None:
        move(ending)
    _list(conn, sends.of_job(conn, p.caller, p.idempotency_key))


def _list(conn: sqlite3.Connection, a: sends.Sent) -> None:
    """The history message of an attempt that went out, made once. A device its sender no longer holds gets none."""
    if a.first_transmitted_at is None:
        return
    key = history.Key(a.device_id, a.holder, a.identity_id, a.target_kind, a.target_id)
    if history.by_attempt(conn, key, a.attempt_id) is not None:
        return
    history.record_message(conn, device_id=a.device_id, identity_id=a.identity_id, target_kind=a.target_kind,
                           target_id=a.target_id, title=a.title, direction="outbound", source_path="backend",
                           text=json.loads(a.request)["content"]["text"], observed_at=a.first_transmitted_at,
                           attempt_id=a.attempt_id, holder=a.holder)
