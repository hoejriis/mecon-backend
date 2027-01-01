"""The send routes: reader-core "Sends" (contracts/reader-core/v1).

    POST /reader/send-attempts/create   createSendAttempt   (capability ``messaging.send``)
    POST /reader/send-attempts/get      getSendAttempt      (capability ``messaging.send_read``)

The caller's own attempt under the ``client_attempt_id`` is looked up first: the same request answers 200 with the attempt
held, another request 409 ``conflict``. So a repeat of an accepted send is never refused for something that changed since.
A new attempt is then checked in the contract's order, in one write transaction with what it records: 404 ``not_found``
for an identity that is not the caller's or does not exist and for a target the caller cannot address; 403
``sending_disabled``; 403 ``identity_device_absent`` or ``identity_receive_only``; 422 ``scope_not_available`` (this
core offers no scope, so any ``scope_id``); 422 ``over_budget``. It records the attempt, hands one job to
the job store (its idempotency key is the attempt id) and, for a channel, makes the conversation. Any failure in there
rolls the whole send back.
"""
from __future__ import annotations

import json
import secrets

from starlette.routing import Route

from .. import access
from ..devices import api as devices_api
from ..errors import CoreUnavailable
from ..jobs import api as jobs_api
from . import history, sends
from .http import iso
from .send_ports import OutgoingSend, SendPorts

CREATE = "createSendAttempt"
GET = "getSendAttempt"
SEND_CAPABILITY = "messaging.send"
READ_CAPABILITY = "messaging.send_read"
ID_MAX = 128
INVALID = {"code": "invalid", "retryable": False}
SENDING_DISABLED = {"code": "sending_disabled", "retryable": False}
RECEIVE_ONLY = {"code": "identity_receive_only", "retryable": False}
DEVICE_ABSENT = {"code": "identity_device_absent", "retryable": False}
SCOPE_NOT_AVAILABLE = {"code": "scope_not_available", "retryable": False}
CONFLICT = {"code": "conflict", "retryable": False}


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

    def send(c, allowed: access.Allowed, request: dict, now: int) -> tuple[int, dict]:
        account = allowed.account_id
        canonical = json.dumps(request, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        held = sends.by_client_id(c, account, request["client_attempt_id"])
        if held is not None:
            if held.request != canonical:
                return 409, CONFLICT
            return 200, attempt_shape(held)
        kind, target_id = request["target"]["kind"], request["target"]["id"]
        sender = directory.identity(c, request["identity_id"])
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
        if not directory.sending_enabled(c):
            return 403, SENDING_DISABLED
        if carried:
            facts = devices_api.device_facts(c, sender.device_id, now)
            carried = facts is not None and facts["lifecycle"] == "active" and facts["role"] == "companion"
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
        attempt_id = f"att_{secrets.token_hex(16)}"
        made = sends.insert(c, attempt_id=attempt_id, holder=account,
                            client_attempt_id=request["client_attempt_id"], request=canonical,
                            device_id=sender.device_id, identity_id=request["identity_id"], target_kind=kind,
                            target_id=target_id, now=now)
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
    ]
