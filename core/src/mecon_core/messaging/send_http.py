"""The send routes: reader-core "Sends" (contracts/reader-core/v1).

    POST /reader/send-attempts/create   createSendAttempt   (capability ``messaging.send``)
    POST /reader/send-attempts/get      getSendAttempt      (capability ``messaging.send_read``)
    POST /reader/local-send-reports/create
                                        reportLocalSend     (capability ``messaging.send``)

A send is checked in the contract's order, in one write transaction with what it records: 404 ``not_found`` for an
identity that is not the caller's or does not exist and for a target the caller cannot address; 403
``sending_disabled``; 403 ``identity_device_absent`` or ``identity_receive_only``; 422 ``scope_not_available`` (this
core offers no scope, so any ``scope_id``); 422 ``over_budget``. Only then is ``client_attempt_id`` looked up: the same
request answers 200 with the attempt held, another request 409 ``conflict``. A new id records the attempt, hands one job
to the job store (its idempotency key is the attempt id) and, for a channel, makes the conversation. Any failure in
there rolls the whole send back. A ``client_attempt_id`` that holds a local send report is 409 ``path_conflict``.

A report records a send the caller's own device made and transmits nothing. It is checked in this order: 404
``not_found`` as above; the key already held (200 for the same report, 409 ``conflict`` for another, 409
``path_conflict`` when it holds a Backend attempt, whatever that attempt's status); 403 ``identity_device_absent`` or
``identity_receive_only``. The sending switch does not refuse a report.
"""
from __future__ import annotations

import json
import re
import secrets
from datetime import datetime

from starlette.routing import Route

from .. import access
from ..devices import api as devices_api
from ..errors import CoreUnavailable
from ..jobs import api as jobs_api
from . import history, reports, sends
from .http import iso
from .send_ports import OutgoingSend, SenderIdentity, SendPorts, SendTarget

CREATE = "createSendAttempt"
GET = "getSendAttempt"
REPORT = "reportLocalSend"
SEND_CAPABILITY = "messaging.send"
READ_CAPABILITY = "messaging.send_read"
ID_MAX = 128
INVALID = {"code": "invalid", "retryable": False}
SENDING_DISABLED = {"code": "sending_disabled", "retryable": False}
RECEIVE_ONLY = {"code": "identity_receive_only", "retryable": False}
DEVICE_ABSENT = {"code": "identity_device_absent", "retryable": False}
SCOPE_NOT_AVAILABLE = {"code": "scope_not_available", "retryable": False}
CONFLICT = {"code": "conflict", "retryable": False}
PATH_CONFLICT = {"code": "path_conflict", "retryable": False}
LOCAL_PATHS = ("ble", "usb")
LOCAL_STATUSES = ("transmitted", "acked", "timed_out", "failed", "unknown")
_PACKET_HASH = re.compile(r"[0-9A-Fa-f]{16}")
_DATE_TIME = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?([Zz]|[+-][0-9]{2}:[0-9]{2})")


def _text(v: object, max_length: int | None = None) -> bool:
    """A non-empty string that can be stored as UTF-8 (JSON can carry a lone surrogate, which cannot)."""
    if not isinstance(v, str) or not v or (max_length is not None and len(v) > max_length):
        return False
    try:
        v.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def valid_send_request(r: dict) -> bool:
    """Whether ``r`` is a ``SendRequest``."""
    required = {"client_draft_id", "client_attempt_id", "identity_id", "target", "content"}
    if not required <= set(r) <= required | {"scope_id"}:
        return False
    ids = ["client_draft_id", "client_attempt_id", "identity_id", *(["scope_id"] if "scope_id" in r else [])]
    target, content = r["target"], r["content"]
    return (all(_text(r[n], ID_MAX) for n in ids)
            and isinstance(target, dict) and set(target) == {"kind", "id"}
            and target["kind"] in ("contact", "channel") and _text(target["id"], ID_MAX)
            and isinstance(content, dict) and set(content) == {"kind", "text"}
            and content["kind"] == "text" and _text(content["text"]))


def epoch_of(v: object) -> int | None:
    """The UNIX second of an RFC 3339 date-time, or None when ``v`` is not one."""
    if not isinstance(v, str) or not _DATE_TIME.fullmatch(v):
        return None
    try:
        return int(datetime.fromisoformat(v.upper().replace("Z", "+00:00")).timestamp())
    except (ValueError, OverflowError):
        return None


def valid_local_report(r: dict) -> bool:
    """Whether ``r`` is a ``LocalSendReport``. Nothing is refused for its length but an id."""
    required = {"client_draft_id", "client_attempt_id", "identity_id", "target", "content", "local_path", "status",
                "sent_at"}
    if not required <= set(r) <= required | {"scope_id", "packet_hash"}:
        return False
    core = {n: r[n] for n in ("client_draft_id", "client_attempt_id", "identity_id", "target", "content")}
    if "scope_id" in r:
        core["scope_id"] = r["scope_id"]
    if not valid_send_request(core):
        return False
    packet_hash = r.get("packet_hash", "0" * 16)
    return (isinstance(packet_hash, str) and _PACKET_HASH.fullmatch(packet_hash) is not None
            and r["local_path"] in LOCAL_PATHS and r["status"] in LOCAL_STATUSES
            and epoch_of(r["sent_at"]) is not None)


def _report_body(b: object) -> dict:
    if not isinstance(b, dict) or set(b) != {"caller", "report"} or not isinstance(b["report"], dict):
        raise access.Malformed()
    return b


def _refuse_invalid_report(body: dict, ref: access.CallerRef) -> tuple[int, dict] | None:
    return None if valid_local_report(body["report"]) else (422, INVALID)


def report_shape(r: reports.Report) -> dict:
    return {"id": r.report_id, "client_attempt_id": r.client_attempt_id, "path": r.local_path,
            "identity_id": r.identity_id, "status": r.status, "matched": bool(r.matched), "message_id": r.message_id,
            "backend_transmissions": 0, "created_at": iso(r.created_at), "updated_at": iso(r.updated_at)}


def _create_body(b: object) -> dict:
    if not isinstance(b, dict) or set(b) != {"caller", "request"} or not isinstance(b["request"], dict):
        raise access.Malformed()
    return b


def _get_body(b: object) -> dict:
    if not isinstance(b, dict) or set(b) != {"caller", "attempt_id"} or not _text(b["attempt_id"], ID_MAX):
        raise access.Malformed()
    return b


def _refuse_invalid(body: dict, ref: access.CallerRef) -> tuple[int, dict] | None:
    return None if valid_send_request(body["request"]) else (422, INVALID)


def attempt_shape(a: sends.Attempt) -> dict:
    return {"id": a.attempt_id, "client_attempt_id": a.client_attempt_id, "path": "backend",
            "identity_id": a.identity_id, "status": a.status,
            "status_evidence": {"accepted_at": iso(a.created_at),
                                "first_transmitted_at": None if a.first_transmitted_at is None
                                else iso(a.first_transmitted_at),
                                "transmissions": a.transmissions,
                                "acked_at": None if a.acked_at is None else iso(a.acked_at),
                                "detail": a.detail, "source": "device"},
            "created_at": iso(a.created_at), "updated_at": iso(a.updated_at)}


def routes(identity, ports: SendPorts) -> list[Route]:
    directory, packets = ports.directory, ports.packets

    def addressed(c, allowed: access.Allowed, identity_id: str, kind: str,
                  target_id: str) -> tuple[int, dict | tuple[SenderIdentity, SendTarget, bool]]:
        """The sender identity, the target and whether a device in the caller's scope carries the identity; 404 and
        its body when the identity or the target is not the caller's to use."""
        account = allowed.account_id
        sender = directory.identity(c, identity_id)
        if sender is None or sender.account_id != account:
            return 404, access.NOT_FOUND
        s = access.scope(c, allowed)
        carried = sender.device_id is not None and c.execute(
            f"SELECT 1 WHERE ? IN ({s.sql})", (sender.device_id, *s.params)).fetchone() is not None
        # A token bound to a fleet reaches no identity outside it, as it reaches no device outside it.
        if not carried and allowed.token is not None and allowed.token.fleet_id is not None:
            return 404, access.NOT_FOUND
        target = directory.target(c, account, kind, target_id)
        if target is None:
            return 404, access.NOT_FOUND
        return 200, (sender, target, carried)

    def companion(c, device_id: str, now: int) -> bool:
        facts = devices_api.device_facts(c, device_id, now)
        return facts is not None and facts["lifecycle"] == "active" and facts["role"] == "companion"

    def send(c, allowed: access.Allowed, request: dict, now: int) -> tuple[int, dict]:
        account = allowed.account_id
        kind, target_id = request["target"]["kind"], request["target"]["id"]
        status, found = addressed(c, allowed, request["identity_id"], kind, target_id)
        if status != 200:
            return status, found
        sender, target, carried = found
        if not directory.sending_enabled(c):
            return 403, SENDING_DISABLED
        if carried:
            carried = companion(c, sender.device_id, now)
        if not carried:
            return 403, DEVICE_ABSENT
        if not sender.can_send:
            return 403, RECEIVE_ONLY
        if "scope_id" in request:
            return 422, SCOPE_NOT_AVAILABLE
        budget = directory.budget(c, request["identity_id"], kind)
        text = request["content"]["text"]
        used = len(text.encode("utf-8"))
        if used > budget.max_bytes:
            return 422, {"code": "over_budget", "retryable": False, "used_bytes": used,
                         "budget": {"unit": "bytes", "encoding": "utf-8", "max_bytes": budget.max_bytes,
                                    "native_payload_bytes": budget.native_payload_bytes,
                                    "overhead": {"sender_label_bytes": budget.sender_label_bytes,
                                                 "scope_bytes": budget.scope_bytes,
                                                 "framing_bytes": budget.framing_bytes}}}
        canonical = json.dumps(request, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        if reports.by_client_id(c, account, request["client_attempt_id"]) is not None:
            return 409, PATH_CONFLICT
        held = sends.by_client_id(c, account, request["client_attempt_id"])
        if held is not None:
            if held.request != canonical:
                return 409, CONFLICT
            return 200, attempt_shape(held)
        attempt_id = f"att_{secrets.token_hex(16)}"
        made = sends.insert(c, attempt_id=attempt_id, holder=account,
                            client_attempt_id=request["client_attempt_id"], request=canonical,
                            device_id=sender.device_id, identity_id=request["identity_id"], target_kind=kind,
                            target_id=target_id, target_title=target.title, now=now)
        if kind == "channel":
            history.ensure_conversation(c, device_id=sender.device_id, holder=account,
                                        identity_id=request["identity_id"], target_kind=kind, target_id=target_id,
                                        title=target.title, at=now, order=-made.seq)
        command = packets.command(c, OutgoingSend(attempt_id, sender.device_id, request["identity_id"], kind,
                                                  target_id, text))
        answer = jobs_api.submit(c, account, {"device": sender.device_id, "command": command}, attempt_id,
                                 clock=lambda: now)
        if answer.response["outcome"] != "created":
            raise CoreUnavailable("the job store did not take the send's job")  # rolls the whole send back
        return 201, attempt_shape(made)

    def report(c, allowed: access.Allowed, r: dict, now: int) -> tuple[int, dict]:
        account = allowed.account_id
        kind, target_id = r["target"]["kind"], r["target"]["id"]
        status, found = addressed(c, allowed, r["identity_id"], kind, target_id)
        if status != 200:
            return status, found
        sender, target, carried = found
        if "packet_hash" in r:
            r = {**r, "packet_hash": r["packet_hash"].upper()}
        canonical = json.dumps(r, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        held = reports.by_client_id(c, account, r["client_attempt_id"])
        if held is not None:
            if held.report != canonical:
                return 409, CONFLICT
            return 200, report_shape(held)
        if sends.by_client_id(c, account, r["client_attempt_id"]) is not None:
            return 409, PATH_CONFLICT
        if not (carried and companion(c, sender.device_id, now)):
            return 403, DEVICE_ABSENT
        if not sender.can_send:
            return 403, RECEIVE_ONLY
        key = history.Key(sender.device_id, account, r["identity_id"], kind, target_id)
        made = reports.record(c, key, r, canonical, title=target.title, sent_at=epoch_of(r["sent_at"]), now=now)
        return 201, report_shape(made)

    async def report_local_send(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return await identity.write(lambda c: report(c, allowed, body["report"], now))

    async def create_send_attempt(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return await identity.write(lambda c: send(c, allowed, body["request"], now))

    async def get_send_attempt(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        def read(c):
            s = access.scope(c, allowed)
            return sends.visible(c, allowed.account_id, s.sql, s.params, body["attempt_id"])
        found = await identity.read(read)
        return (404, access.NOT_FOUND) if found is None else (200, attempt_shape(found))

    op = access.core_operation
    return [
        op(identity, "/reader/send-attempts/create", CREATE, capability=SEND_CAPABILITY, request=_create_body,
           before=_refuse_invalid, answer=create_send_attempt),
        op(identity, "/reader/send-attempts/get", GET, capability=READ_CAPABILITY, request=_get_body,
           answer=get_send_attempt),
        op(identity, "/reader/local-send-reports/create", REPORT, capability=SEND_CAPABILITY, request=_report_body,
           before=_refuse_invalid_report, answer=report_local_send),
    ]
