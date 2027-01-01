"""The Deployment's retention settings: storage and rules (contracts/settings-scopes/v1, ``previewChanges`` and
``applyChanges`` on scope ``deployment``; contracts/admin-api/v1 ``getRetention``). Internal to the module.

This stores the policy and deletes nothing: no prune job reads it yet (Issue #143, the later parts).

Every function takes a connection. One that writes runs inside the caller's write transaction, so a refusal raised here
leaves nothing behind. Times are UNIX seconds.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import re
import secrets
import sqlite3

from . import store

SCOPE = "deployment"
# What applies until an administrator sets a value: the contract's defaults, the windows the services keep today.
DEFAULT_DAYS = {"retention.observations_days": 90, "retention.coverage_days": 365}
MAX_DAYS = 365  # the effective retention is never longer, whatever is configured (admin-api ``ad-retention``)
MIN_DAYS = 1
VALUE_MAX = 2**53 - 1  # the largest integer every JSON client reads exactly; the contract names no highest value
DISABLED_ACCOUNT_DAYS = 30
MARKER_DAYS = 30
PREVIEW_TTL_S = 300
KEY_MAX = 64
RETENTION_KEYS = tuple(DEFAULT_DAYS)
READ_ONLY_KEYS = frozenset({"retention.disabled_user_days"})
SECRET_KEYS = frozenset({"repeater.guest_password"})
# Writable keys of the contract's deployment scope that this core does not hold yet: said so, never "no such field".
NOT_SERVED_KEYS = frozenset({"deployment.name", "ota.night_window_tz", "invitations.pending_max",
                             "invitations.daily_max"})
ERRORS = {"bad_request": 400, "not_found": 404, "preview_not_found": 404, "stale_preview": 409,
          "preview_expired": 409, "preview_consumed": 409, "confirmation_invalid": 409, "idempotency_conflict": 409,
          "invalid_value": 422, "field_not_allowed": 422, "read_only": 422, "use_secret_operation": 422,
          "confirmation_required": 428, "not_enabled": 501}


class Refusal(Exception):
    """An operation the contract refuses; ``code`` is the contract's code and ``status`` its HTTP status."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code
        self.status = ERRORS[code]


def override(conn: sqlite3.Connection, key: str) -> int | None:
    """The value an administrator set for ``key``, or None when none is set (or it was reset)."""
    row = conn.execute("SELECT value FROM operations_settings WHERE key = ?", (key,)).fetchone()
    return None if row is None else row[0]


def configured(conn: sqlite3.Connection, key: str) -> int:
    """The value an administrator set for ``key``, or the contract's default."""
    value = override(conn, key)
    return DEFAULT_DAYS[key] if value is None else value


def retention(conn: sqlite3.Connection) -> dict:
    """admin-api ``Retention``: each class as configured and effective, never above MAX_DAYS, and whether an
    administrator set it (``source``), with the fixed periods."""
    def days(key: str) -> dict:
        value = configured(conn, key)
        return {"configured": value, "effective": min(value, MAX_DAYS),
                "source": "default" if override(conn, key) is None else "override"}
    return {"observations_days": days("retention.observations_days"), "coverage_days": days("retention.coverage_days"),
            "disabled_account_days": DISABLED_ACCOUNT_DAYS, "marker_days": MARKER_DAYS, "max_days": MAX_DAYS}


def subject_rev(conn: sqlite3.Connection) -> int:
    """The subject revision of the Deployment's settings (``ss-stale``)."""
    return conn.execute("SELECT subject_rev FROM operations_settings_state").fetchone()[0]


def _check_subject(conn: sqlite3.Connection, subject_id: object) -> str:
    instance = store.read(conn)
    if instance is None or subject_id != instance["instance_id"]:
        raise Refusal("not_found")
    return instance["instance_id"]


def _check_change(change: object) -> tuple[str, int | None]:
    """One ``Change``: its key and its new value, None for a reset."""
    if not isinstance(change, dict) or not isinstance(change.get("key"), str):
        raise Refusal("invalid_value")
    key = change["key"]
    if key in READ_ONLY_KEYS:
        raise Refusal("read_only")
    if key in SECRET_KEYS:
        raise Refusal("use_secret_operation")
    if key in NOT_SERVED_KEYS:
        raise Refusal("not_enabled")
    if key not in RETENTION_KEYS:
        raise Refusal("field_not_allowed")
    if set(change) == {"key", "reset"} and change["reset"] is True:
        return key, None
    if set(change) != {"key", "value"}:
        raise Refusal("invalid_value")
    value = change["value"]
    if isinstance(value, bool) or not isinstance(value, int) or not MIN_DAYS <= value <= VALUE_MAX:
        raise Refusal("invalid_value")
    return key, value


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def preview(conn: sqlite3.Connection, actor_id: str, subject_id: object, body: object, now: int) -> dict:
    """``previewChanges``: what the changes would do, all or nothing. It records only the preview itself. A change that
    lowers a value needs confirmation, and the preview then carries a token, kept here only as its hash."""
    subject = _check_subject(conn, subject_id)
    changes = body.get("changes") if isinstance(body, dict) and set(body) == {"changes"} else None
    if not isinstance(changes, list) or not changes:
        raise Refusal("invalid_value")
    asked = [_check_change(c) for c in changes]
    if len({key for key, _ in asked}) != len(asked):
        raise Refusal("invalid_value")
    shown = []
    for key, value in asked:
        before = configured(conn, key)
        after = DEFAULT_DAYS[key] if value is None else value
        effect = "unchanged" if before == after else "reset" if value is None else "set"
        shown.append({"key": key, "effect": effect, "before": before, "after": after,
                      "requires_confirmation": after < before, "delivery": "backend",
                      **({"reset": True} if value is None else {})})
    confirm = any(c["requires_confirmation"] for c in shown)
    token = "ct_" + secrets.token_hex(16) if confirm else None
    rev, expires_at = subject_rev(conn), now + PREVIEW_TTL_S
    seq = conn.execute(
        "INSERT INTO operations_settings_previews (actor_id, subject_rev, expires_at, token_hash, changes) "
        "VALUES (?, ?, ?, ?, ?)",
        (actor_id, rev, expires_at, None if token is None else _token_hash(token), json.dumps(shown))).lastrowid
    return {"preview_id": f"prv-{seq}", "scope": SCOPE, "subject_id": subject, "subject_rev": rev,
            "expires_at": expires_at, "requires_confirmation": confirm,
            **({"confirm_token": token} if token is not None else {}), "changes": shown}


def _preview_seq(preview_id: object) -> int:
    if not isinstance(preview_id, str) or not re.fullmatch(r"prv-[1-9][0-9]{0,17}", preview_id, re.ASCII):
        raise Refusal("preview_not_found")
    return int(preview_id[4:])


def _confirm(token_hash: str | None, body: object) -> None:
    """The token of a preview that needs one: none is ``confirmation_required``, another ``confirmation_invalid``."""
    if token_hash is None:
        return
    token = body.get("confirm_token") if isinstance(body, dict) else None
    if token is None:
        raise Refusal("confirmation_required")
    if not isinstance(token, str) or not hmac.compare_digest(_token_hash(token), token_hash):
        raise Refusal("confirmation_invalid")


def apply(conn: sqlite3.Connection, actor_id: str, preview_id: object, key: object, body: object, now: int) -> dict:
    """``applyChanges``: exactly what the preview showed, once, in the order of ``ss-order``: the ``Idempotency-Key``,
    the caller's own preview, a replay, used, expired, stale, the confirmation. The values, the audit entry (key names,
    never a value), the subject revision and the key's answer commit together."""
    if not isinstance(key, str) or not 1 <= len(key) <= KEY_MAX:
        raise Refusal("bad_request")
    seq = _preview_seq(preview_id)
    row = conn.execute("SELECT subject_rev, expires_at, token_hash, changes, consumed_at "
                       "FROM operations_settings_previews WHERE seq = ? AND actor_id = ?", (seq, actor_id)).fetchone()
    if row is None:
        raise Refusal("preview_not_found")
    seen = conn.execute("SELECT preview_seq, answer FROM operations_settings_applies WHERE actor_id = ? AND key = ?",
                        (actor_id, key)).fetchone()
    if seen is not None:
        if seen[0] != seq:
            raise Refusal("idempotency_conflict")
        return json.loads(seen[1])
    rev, expires_at, token_hash, shown, consumed_at = row
    if consumed_at is not None:
        raise Refusal("preview_consumed")
    if now >= expires_at:
        raise Refusal("preview_expired")
    if subject_rev(conn) != rev:
        raise Refusal("stale_preview")
    _confirm(token_hash, body)
    results, changed = [], []
    for c in json.loads(shown):
        if c["effect"] == "unchanged":
            results.append({"key": c["key"], "result": "unchanged"})
            continue
        conn.execute("INSERT INTO operations_settings (key, value, version, updated_at) VALUES (?, ?, 1, ?) "
                     "ON CONFLICT (key) DO UPDATE SET value = excluded.value, version = version + 1, "
                     "updated_at = excluded.updated_at", (c["key"], None if c.get("reset") else c["after"], now))
        version = conn.execute("SELECT version FROM operations_settings WHERE key = ?", (c["key"],)).fetchone()[0]
        results.append({"key": c["key"], "result": "applied", "version": version})
        changed.append(c["key"])
    audit_id = None
    if changed:
        audit_id = audit(conn, now, actor_id, changed, seq)
        conn.execute("UPDATE operations_settings_state SET subject_rev = subject_rev + 1")
    conn.execute("UPDATE operations_settings_previews SET consumed_at = ? WHERE seq = ?", (now, seq))
    instance = store.read(conn)
    assert instance is not None  # its preview named it
    answer = {"preview_id": preview_id, "scope": SCOPE, "subject_id": instance["instance_id"], "audit_id": audit_id,
              "subject_rev": subject_rev(conn), "results": results}
    conn.execute("INSERT INTO operations_settings_applies (actor_id, key, preview_seq, answer, created_at) "
                 "VALUES (?, ?, ?, ?, ?)", (actor_id, key, seq, json.dumps(answer), now))
    return answer


def audit(conn: sqlite3.Connection, now: int, actor_id: str, keys: list[str], preview_seq: int) -> str:
    """One audit entry, in the caller's write transaction: who changed which keys and by which preview, never a value."""
    cur = conn.execute("INSERT INTO operations_settings_audit (at, actor_id, action, keys, preview_seq) "
                       "VALUES (?, ?, 'changes_applied', ?, ?)", (now, actor_id, json.dumps(keys), preview_seq))
    return f"aud-{cur.lastrowid}"


def audit_entries(conn: sqlite3.Connection) -> list[dict]:
    """Every settings audit entry, oldest first (the ``readAudit`` route is Issue #145)."""
    return [{"id": f"aud-{seq}", "at": at, "actor_id": actor, "action": action, "scope": SCOPE,
             "keys": json.loads(keys), "preview_id": f"prv-{p}"}
            for seq, at, actor, action, keys, p in conn.execute(
                "SELECT seq, at, actor_id, action, keys, preview_seq FROM operations_settings_audit ORDER BY seq")]
