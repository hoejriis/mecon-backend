"""Request validation for the Reader API's request bodies, path parameters and query parameters.

Hand-written so the running facade needs no schema engine. `tests/test_validation_matches_openapi.py`
checks these functions against the OpenAPI document's own schemas with a real JSON Schema validator,
so the two cannot drift apart unnoticed.
"""
from __future__ import annotations

import re
from typing import Any

from .http_lookup import parse_date_time

_HASH = re.compile(r"[0-9A-Fa-f]{16}\Z")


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

