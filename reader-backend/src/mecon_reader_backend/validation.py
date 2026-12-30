"""Request validation for the Reader API's request bodies, path parameters and query parameters.

Hand-written so the running facade needs no schema engine. `tests/test_validation_matches_openapi.py`
checks these functions against the OpenAPI document's own schemas with a real JSON Schema validator,
so the two cannot drift apart unnoticed.
"""
from __future__ import annotations

import base64
import re
from typing import Any

from cryptography.hazmat.primitives.asymmetric import ec

from .http_lookup import parse_date_time

_HASH = re.compile(r"[0-9A-Fa-f]{16}\Z")
_PUBLIC_KEY = re.compile(r"[0-9a-f]{64}\Z")
_CHANNEL_KEY = re.compile(r"[0-9a-f]{32}\Z")
_PUSH_P256DH = re.compile(r"[A-Za-z0-9_-]{87}\Z")
_PUSH_AUTH = re.compile(r"[A-Za-z0-9_-]{22}\Z")
_LINK_TOKEN = re.compile(r"[A-Za-z0-9_-]{16,128}\Z")
_P256_FIELD = 2**256 - 2**224 + 2**192 + 2**96 - 1  # the prime of P-256's field (SEC 2)


class Invalid(Exception):
    """The request breaks the schema. `where` names the field for the message."""

    def __init__(self, where: str):
        self.where = where
        super().__init__(where)


def _is_str(v: Any) -> bool:
    return isinstance(v, str)


def _require_object(v: Any, where: str, required: tuple[str, ...], allowed: tuple[str, ...]) -> dict:
    if not isinstance(v, dict):
        raise Invalid(where)
    for k in required:
        if k not in v:
            raise Invalid(f"{where}.{k}")
    for k in v:
        if k not in allowed:
            raise Invalid(f"{where}.{k}")
    return v


def opaque_id(v: Any, where: str) -> str:
    if not _is_str(v) or not 1 <= len(v) <= 128:
        raise Invalid(where)
    return v


def login_request(body: Any) -> dict:
    _require_object(body, "body", ("email",), ("email",))
    email = body["email"]
    # format: email is checked as the JSON Schema format checker does: an "@" in a string.
    if not _is_str(email) or len(email) > 254 or "@" not in email:
        raise Invalid("body.email")
    return body


def read_request(body: Any) -> dict:
    _require_object(body, "body", ("up_to",), ("up_to",))
    opaque_id(body["up_to"], "body.up_to")
    return body


def _target(v: Any, where: str) -> None:
    # Target is open (no additionalProperties: false in the document).
    if not isinstance(v, dict) or "kind" not in v or "id" not in v:
        raise Invalid(where)
    if v["kind"] not in ("contact", "channel"):
        raise Invalid(f"{where}.kind")
    opaque_id(v["id"], f"{where}.id")


def send_request(body: Any) -> dict:
    fields = ("client_draft_id", "client_attempt_id", "identity_id", "target", "content")
    _require_object(body, "body", fields, fields + ("scope_id",))  # scope_id is optional: the core says whether it is usable
    for k in ("client_draft_id", "client_attempt_id", "identity_id") + (("scope_id",) if "scope_id" in body else ()):
        opaque_id(body[k], f"body.{k}")
    _target(body["target"], "body.target")
    content = _require_object(body["content"], "body.content", ("kind", "text"), ("kind", "text"))
    if content["kind"] != "text":
        raise Invalid("body.content.kind")
    if not _is_str(content["text"]) or len(content["text"]) < 1:
        raise Invalid("body.content.text")
    return body


def send_options_query(params: Any) -> dict:
    """GET /send-options: identity_id, target_kind and target_id are required, scope_id is optional. Query
    parameters the document does not name are ignored, as for every other operation."""
    out: dict[str, Any] = {}
    for name in ("identity_id", "target_kind", "target_id", "scope_id"):
        val = params.get(name)
        if val is None:
            if name != "scope_id":
                raise Invalid(f"query.{name}")
            continue
        out[name] = val
    opaque_id(out["identity_id"], "query.identity_id")
    opaque_id(out["target_id"], "query.target_id")
    if out["target_kind"] not in ("contact", "channel"):
        raise Invalid("query.target_kind")
    if "scope_id" in out:
        opaque_id(out["scope_id"], "query.scope_id")
    return out


_STATUSES = ("transmitted", "acked", "timed_out", "failed", "unknown")


def local_send_report(body: Any) -> dict:
    fields = ("client_draft_id", "client_attempt_id", "identity_id", "target", "content", "local_path", "status", "sent_at")
    optional = ("scope_id", "packet_hash")
    _require_object(body, "body", fields, fields + optional)
    for k in ("client_draft_id", "client_attempt_id", "identity_id") + (("scope_id",) if "scope_id" in body else ()):
        opaque_id(body[k], f"body.{k}")
    _target(body["target"], "body.target")
    content = _require_object(body["content"], "body.content", ("kind", "text"), ("kind", "text"))
    if content["kind"] != "text":
        raise Invalid("body.content.kind")
    if not _is_str(content["text"]) or len(content["text"]) < 1:
        raise Invalid("body.content.text")
    if "packet_hash" in body and (not _is_str(body["packet_hash"]) or not _HASH.fullmatch(body["packet_hash"])):
        raise Invalid("body.packet_hash")
    if body["local_path"] not in ("ble", "usb"):
        raise Invalid("body.local_path")
    if body["status"] not in _STATUSES:
        raise Invalid("body.status")
    if parse_date_time(body["sent_at"]) is None:
        raise Invalid("body.sent_at")
    return body


def _text(v: Any, where: str, low: int, high: int) -> str:
    """A string of `low` to `high` characters (JSON Schema counts characters, never bytes: the core counts bytes)."""
    if not _is_str(v) or not low <= len(v) <= high:
        raise Invalid(where)
    return v


def _integer(v: Any, where: str, low: int, high: int | None = None) -> int:
    """An integer in JSON Schema's sense (1.0 is one; true is not), at least `low` and at most `high`."""
    if type(v) is float and v.is_integer():
        v = int(v)
    if type(v) is not int or v < low or (high is not None and v > high):
        raise Invalid(where)
    return v


def contact_add(body: Any) -> dict:
    """POST /contacts: ContactAdd. The source is one of three shapes, told apart by `kind`; the facade checks the shape
    and never reads a link or a key: what they mean is the core's."""
    _require_object(body, "body", ("identity_id", "source"), ("identity_id", "source"))
    opaque_id(body["identity_id"], "body.identity_id")
    src = body["source"]
    if not isinstance(src, dict):
        raise Invalid("body.source")
    kind = src.get("kind")
    if kind == "contact":
        _require_object(src, "body.source", ("kind", "contact_id"), ("kind", "contact_id"))
        opaque_id(src["contact_id"], "body.source.contact_id")
    elif kind == "public_key":
        _require_object(src, "body.source", ("kind", "public_key", "name"), ("kind", "public_key", "name"))
        if not _is_str(src["public_key"]) or not _PUBLIC_KEY.match(src["public_key"]):
            raise Invalid("body.source.public_key")
        _text(src["name"], "body.source.name", 1, 32)
    elif kind == "link":
        _require_object(src, "body.source", ("kind", "link"), ("kind", "link"))
        _text(src["link"], "body.source.link", 1, 512)
    else:
        raise Invalid("body.source.kind")
    return body


def contact_update(body: Any) -> dict:
    """PATCH /contacts/{contact_id}: ContactUpdate. At least one of `label` and `favourite`."""
    fields = ("label", "favourite", "expected_revision")
    _require_object(body, "body", (), fields)
    if "label" not in body and "favourite" not in body:
        raise Invalid("body")
    out = dict(body)
    if "label" in body and body["label"] is not None:
        _text(body["label"], "body.label", 1, 64)
    if "favourite" in body and type(body["favourite"]) is not bool:
        raise Invalid("body.favourite")
    if "expected_revision" in body:
        out["expected_revision"] = _integer(body["expected_revision"], "body.expected_revision", 0)
    return out


def channel_add(body: Any) -> dict:
    """POST /channels: ChannelAdd. The key is checked for its shape only; it is never put in a message or a log."""
    _require_object(body, "body", ("identity_id", "source"), ("identity_id", "source"))
    opaque_id(body["identity_id"], "body.identity_id")
    src = body["source"]
    if not isinstance(src, dict):
        raise Invalid("body.source")
    kind = src.get("kind")
    if kind == "catalogue":
        _require_object(src, "body.source", ("kind", "channel_id"), ("kind", "channel_id"))
        opaque_id(src["channel_id"], "body.source.channel_id")
    elif kind == "key":
        _require_object(src, "body.source", ("kind", "name", "key"), ("kind", "name", "key"))
        _text(src["name"], "body.source.name", 1, 32)
        if not _is_str(src["key"]) or not _CHANNEL_KEY.match(src["key"]):
            raise Invalid("body.source.key")
    elif kind == "invite":
        _require_object(src, "body.source", ("kind", "invite"), ("kind", "invite"))
        _text(src["invite"], "body.source.invite", 1, 512)
    else:
        raise Invalid("body.source.kind")
    return body


def channel_invite_request(body: Any) -> dict:
    """POST /channels/{channel_id}/invites: ChannelInviteRequest (the body itself is optional)."""
    _require_object(body, "body", (), ("expires_in_s", "max_uses"))
    out = dict(body)
    if "expires_in_s" in body:
        out["expires_in_s"] = _integer(body["expires_in_s"], "body.expires_in_s", 1, 604800)
    if "max_uses" in body:
        out["max_uses"] = _integer(body["max_uses"], "body.max_uses", 1)
    return out


def push_subscription_create(body: Any) -> dict:
    """POST /push/subscriptions: PushSubscriptionCreate. Every `where` names a field, never its value: an endpoint and
    the keys are checked for their shape only and are never put in a message or a log. Whether the endpoint is a push
    service the Backend allows is the core's."""
    _require_object(body, "body", ("endpoint", "keys"), ("endpoint", "keys", "expiration_time", "key_id"))
    _text(body["endpoint"], "body.endpoint", 9, 2048)
    keys = _require_object(body["keys"], "body.keys", ("p256dh", "auth"), ("p256dh", "auth"))
    if not _is_str(keys["p256dh"]) or not _PUSH_P256DH.match(keys["p256dh"]) or not is_p256_point(keys["p256dh"]):
        raise Invalid("body.keys.p256dh")
    if not _is_str(keys["auth"]) or not _PUSH_AUTH.match(keys["auth"]):
        raise Invalid("body.keys.auth")
    out = dict(body)
    if body.get("expiration_time") is not None:
        out["expiration_time"] = _integer(body["expiration_time"], "body.expiration_time", 0)
    if "key_id" in body:
        opaque_id(body["key_id"], "body.key_id")
    return out


_DIAG_KINDS = ("phase", "request", "stall", "error")
_DIAG_PATH = re.compile(r"(/(\{[a-z][a-z0-9_]*\}|v[0-9]{1,2}|(?![a-f]{8}-[a-f]{4}-)[a-z][a-z._-]{0,39}))+\Z")
_DIAG_ERROR_CLASS = re.compile(r"[A-Za-z][A-Za-z0-9_.]{0,63}\Z")
_DIAG_REQUEST_ID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")
_DIAG_MEMBERS = ("at", "kind", "path", "status", "duration_ms", "error_class", "request_id", "app_version", "app_build")


def diagnostics_batch(body: Any) -> dict:
    """POST /diagnostics: DiagnosticsBatch, 1 to 200 records with exactly the schema's members. One bad record refuses
    the batch. Every `where` names a field, never its value or an unknown member's name: neither reaches a message or a
    log."""
    if not isinstance(body, dict) or set(body) != {"records"}:
        raise Invalid("body")
    records = body["records"]
    if not isinstance(records, list) or not 1 <= len(records) <= 200:
        raise Invalid("body.records")
    out = []
    for i, r in enumerate(records):
        where = f"body.records[{i}]"
        if not isinstance(r, dict) or set(r) != set(_DIAG_MEMBERS):
            raise Invalid(where)
        if parse_date_time(r["at"]) is None:
            raise Invalid(f"{where}.at")
        if not _is_str(r["kind"]) or r["kind"] not in _DIAG_KINDS:
            raise Invalid(f"{where}.kind")
        if not _is_str(r["path"]) or len(r["path"]) > 256 or not _DIAG_PATH.match(r["path"]):
            raise Invalid(f"{where}.path")
        for name, shape in (("error_class", _DIAG_ERROR_CLASS), ("request_id", _DIAG_REQUEST_ID)):
            if r[name] is not None and not (_is_str(r[name]) and shape.match(r[name])):
                raise Invalid(f"{where}.{name}")
        for name in ("app_version", "app_build"):
            _text(r[name], f"{where}.{name}", 1, 32)
        out.append({**r, "duration_ms": _integer(r["duration_ms"], f"{where}.duration_ms", 0, 600000),
                    "status": None if r["status"] is None else _integer(r["status"], f"{where}.status", 100, 599)})
    return {"records": out}


_NATIVE_APP_ID = re.compile(r"[A-Za-z0-9.-]{1,155}\Z")
NATIVE_PUSH_ENVIRONMENTS = ("production", "sandbox")


def native_push_request(body: Any) -> dict:
    """PUT and DELETE /push/native: NativePushRequest. The shape only (an object of exactly the four members, each a
    string within its bound, an `app_id` of the allowed characters, an `environment` of the two): a platform other than
    `apns` and a token that is not an APNs device token are the core's (`unsupported_platform`, `invalid_token_shape`).
    Every `where` names a field, never its value: the token is never put in a message or a log."""
    _require_object(body, "body", ("platform", "token", "app_id", "environment"),
                    ("platform", "token", "app_id", "environment"))
    if not _is_str(body["platform"]) or len(body["platform"]) > 32:
        raise Invalid("body.platform")
    if not _is_str(body["token"]) or len(body["token"]) > 512:
        raise Invalid("body.token")
    if not _is_str(body["app_id"]) or not _NATIVE_APP_ID.match(body["app_id"]):
        raise Invalid("body.app_id")
    if body["environment"] not in NATIVE_PUSH_ENVIRONMENTS:
        raise Invalid("body.environment")
    return dict(body)


def is_p256_point(p256dh: str) -> bool:
    """True when `p256dh`, 87 base64url characters, is a key a push service can encrypt to (RFC 8291): an uncompressed
    P-256 point, 65 bytes with the prefix 0x04, both coordinates below the field prime, on the curve. Three checks, each
    on its own, so none hides behind another: the prefix, the coordinates' range, then the curve equation."""
    raw = base64.urlsafe_b64decode(p256dh + "=")
    if len(raw) != 65 or raw[0] != 0x04:
        return False
    x, y = int.from_bytes(raw[1:33], "big"), int.from_bytes(raw[33:], "big")
    if x >= _P256_FIELD or y >= _P256_FIELD:
        return False
    try:
        ec.EllipticCurvePublicNumbers(x, y, ec.SECP256R1()).public_key()
    except ValueError:
        return False
    return True


def push_preferences_update(body: Any) -> dict:
    """PATCH /push/preferences: PushPreferencesUpdate. At least one of `direct`, `channels` and `muted_conversation_ids`."""
    members = ("direct", "channels", "muted_conversation_ids")
    _require_object(body, "body", (), members + ("expected_revision",))
    if not any(m in body for m in members):
        raise Invalid("body")
    out = dict(body)
    for m in ("direct", "channels"):
        if m in body and type(body[m]) is not bool:
            raise Invalid(f"body.{m}")
    if "muted_conversation_ids" in body:
        ids = body["muted_conversation_ids"]
        if not isinstance(ids, list) or len(ids) > 500:
            raise Invalid("body.muted_conversation_ids")
        for i in ids:
            opaque_id(i, "body.muted_conversation_ids")
        if len(set(ids)) != len(ids):
            raise Invalid("body.muted_conversation_ids")
    if "expected_revision" in body:
        out["expected_revision"] = _integer(body["expected_revision"], "body.expected_revision", 0)
    return out


REPORT_REASONS = ("spam", "abuse", "harassment", "illegal", "other")
REPORT_NOTE_MAX = 1000


def report_request(body: Any) -> dict:
    """POST /reports: ReportRequest. `target: message` needs `message_id` and takes no `contact_id`; `target: contact` needs
    `contact_id` and takes no `message_id`; `conversation_id` is required with both. The reason is one of five; the note is
    optional plain text of at most 1000 characters. No message names the value it refused."""
    members = ("target", "conversation_id", "message_id", "contact_id", "reason", "note")
    _require_object(body, "body", ("target", "conversation_id", "reason"), members)
    if body["target"] not in ("message", "contact"):
        raise Invalid("body.target")
    own, other = ("message_id", "contact_id") if body["target"] == "message" else ("contact_id", "message_id")
    if own not in body:
        raise Invalid(f"body.{own}")
    if other in body:
        raise Invalid(f"body.{other}")
    for k in ("conversation_id", own):
        opaque_id(body[k], f"body.{k}")
    if not _is_str(body["reason"]) or body["reason"] not in REPORT_REASONS:
        raise Invalid("body.reason")
    if "note" in body and (not _is_str(body["note"]) or len(body["note"]) > REPORT_NOTE_MAX):
        raise Invalid("body.note")
    return body


def required_query_id(params: Any, name: str) -> str:
    """A required query parameter that is an opaque id (`identity_id` of the two DELETE routes)."""
    val = params.get(name)
    if val is None:
        raise Invalid(f"query.{name}")
    return opaque_id(val, f"query.{name}")


def cursor_param(v: str | None) -> str | None:
    if v is not None and len(v) > 512:
        raise Invalid("query.cursor")
    return v


def limit_param(v: str | None) -> int:
    if v is None:
        return 50
    if not (v.isascii() and v.isdigit()) or not 1 <= int(v) <= 200:
        raise Invalid("query.limit")
    return int(v)


def login_request_id(v: str) -> bool:
    """True when the poll id is well formed (16..128 characters)."""
    return 16 <= len(v) <= 128



def link_token(v: Any) -> bool:
    """True when `v` is a sign-in link's token as LoginLinkForm bounds it: 16..128 base64url characters."""
    return isinstance(v, str) and _LINK_TOKEN.match(v) is not None
