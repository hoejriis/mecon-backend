"""The coverage sources module's storage and rules (contracts/reader-api/v1 "Native coverage credentials", coverage
ingestion section 3). Internal to the module.

Every function takes a connection. A function that writes runs inside the caller's write transaction (a job of the
file's writer), so each operation's checks and changes commit together or not at all: a refusal raised here leaves
nothing behind. Times are UNIX seconds; the answers show credential times as UTC ISO-8601 and consent times as Unix
seconds, as the contract does. A credential's value is stored only as its sha256; ``issue`` and ``rotate`` return it
once, in the answer they build, and no function reads it back.
"""
from __future__ import annotations

import hashlib
import json
import re
import secrets
import sqlite3
from datetime import datetime, timezone

from .migrations import retire_account_statements

SOURCE_ID = re.compile(r"src_[0-9a-f]{16}")
VALUE_PREFIX = "mcv_"  # the coverage service's own tool uses the same, so a value reads the same everywhere
KEY_MAX = 128
LABEL_MAX = 64
NOTICE_MAX = 64
ERRORS = {"not_found": 404, "forbidden": 403, "invalid": 422, "conflict": 409, "source_retired": 409,
          "consent_not_recorded": 409}


class Refusal(Exception):
    """An operation the contract refuses; ``code`` is the contract's code and ``status`` its HTTP status. The
    transaction it is raised in records nothing."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code
        self.status = ERRORS[code]


# -- values and ids ------------------------------------------------------------------------------------------------

def new_value() -> str:
    """The bearer secret of ``POST /api/coverage/v1/observations``: ``mcv_`` and 43 URL-safe characters (256 bits)."""
    return VALUE_PREFIX + secrets.token_urlsafe(32)


def digest(value: str) -> str:
    """What is stored for a value: its sha256, hex."""
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def iso(ts: int) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _opt_iso(ts: int | None) -> str | None:
    return None if ts is None else iso(ts)


# -- request checks, each one the contract's own (Reader API schemas) -----------------------------------------------

def _object(body: object, allowed: frozenset[str]) -> dict:
    if not isinstance(body, dict) or not set(body) <= allowed:
        raise Refusal("invalid")
    return body


def check_key(key: object) -> str:
    """A missing or malformed ``Idempotency-Key`` (an ``OpaqueId``: 1 to 128 characters)."""
    if not isinstance(key, str) or not 1 <= len(key) <= KEY_MAX:
        raise Refusal("invalid")
    return key


def check_create(body: object) -> dict:
    b = _object(body, frozenset({"label"}))
    if "label" in b and not (isinstance(b["label"], str) and 1 <= len(b["label"]) <= LABEL_MAX):
        raise Refusal("invalid")
    return b


def check_consent(body: object) -> dict:
    b = _object(body, frozenset({"notice_version", "scope"}))
    if not (isinstance(b.get("notice_version"), str) and 1 <= len(b["notice_version"]) <= NOTICE_MAX) \
            or b.get("scope") != "deployment_storage":
        raise Refusal("invalid")
    return b


def check_withdraw(body: object) -> dict:
    b = _object(body, frozenset({"with_deletion"}))
    if not isinstance(b.get("with_deletion"), bool):
        raise Refusal("invalid")
    return b


def fingerprint(operation: str, *parts: object) -> str:
    """What an issuing request is, for its key: the operation and its body (a creation) or its source (a rotation)."""
    return hashlib.sha256(json.dumps([operation, *parts], sort_keys=True, separators=(",", ":")).encode()).hexdigest()


# -- reads ---------------------------------------------------------------------------------------------------------

def own_source(conn: sqlite3.Connection, account_id: str, source_id: object):
    """The caller's own source (its row), or None: another account's source, an unknown one and a malformed id are the
    same answer."""
    if not isinstance(source_id, str) or SOURCE_ID.fullmatch(source_id) is None:
        return None
    return conn.execute("SELECT seq, source_id, label, created_at, state, retired_at FROM coverage_sources_sources "
                        "WHERE source_id = ? AND owner_id = ?", (source_id, account_id)).fetchone()


def _consent_row(conn: sqlite3.Connection, source_id: str):
    return conn.execute("SELECT source_id, granted_by, granted_at, notice_version, scope, withdrawn_at, "
                        "withdrawn_with_deletion FROM coverage_sources_consents WHERE source_id = ? "
                        "ORDER BY seq DESC LIMIT 1", (source_id,)).fetchone()


def consent_record(row) -> dict | None:
    """The contract's ``ConsentRecord``: ``withdrawn_at`` and ``withdrawn_with_deletion`` only once withdrawn."""
    if row is None:
        return None
    out = {"source_id": row[0], "granted_by": row[1], "granted_at": row[2], "notice_version": row[3], "scope": row[4]}
    if row[5] is not None:
        out["withdrawn_at"] = row[5]
        out["withdrawn_with_deletion"] = bool(row[6])
    return out


def credential_record(row, now: int) -> dict:
    """A credential as its owner sees it: never its value. ``expired`` is read from the clock, at or past the expiry."""
    _, cred_id, created_at, expires_at, revoked_at = row
    state = "revoked" if revoked_at is not None else "expired" if expires_at is not None and now >= expires_at \
        else "active"
    return {"id": cred_id, "kind": "native", "created_at": iso(created_at), "expires_at": _opt_iso(expires_at),
            "state": state, "revoked_at": _opt_iso(revoked_at)}


def _credentials(conn: sqlite3.Connection, source_id: str, now: int) -> list[dict]:
    return [credential_record(r, now) for r in conn.execute(
        "SELECT seq, credential_id, created_at, expires_at, revoked_at FROM coverage_sources_credentials "
        "WHERE source_id = ? ORDER BY seq DESC", (source_id,))]


def source_record(conn: sqlite3.Connection, row, now: int) -> dict:
    """The contract's ``CoverageSource``."""
    _, source_id, label, created_at, state, _ = row
    return {"source_id": source_id, "scope": "user", "label": label, "created_at": iso(created_at), "state": state,
            "consent": consent_record(_consent_row(conn, source_id)), "credentials": _credentials(conn, source_id, now)}


def listing(conn: sqlite3.Connection, account_id: str, now: int) -> dict:
    rows = conn.execute("SELECT seq, source_id, label, created_at, state, retired_at FROM coverage_sources_sources "
                        "WHERE owner_id = ? ORDER BY seq DESC", (account_id,)).fetchall()
    return {"items": [source_record(conn, r, now) for r in rows], "next_cursor": None, "as_of": iso(now)}


def get(conn: sqlite3.Connection, account_id: str, source_id: object, now: int) -> dict:
    row = own_source(conn, account_id, source_id)
    if row is None:
        raise Refusal("not_found")
    return source_record(conn, row, now)


# -- issuing -------------------------------------------------------------------------------------------------------

def _issue_credential(conn: sqlite3.Connection, source_id: str, now: int) -> tuple[str, str]:
    """A new credential for the source; answers (its id, its value). Nothing else sees the value."""
    value, cred_id = new_value(), "ccr_" + secrets.token_hex(12)
    conn.execute("INSERT INTO coverage_sources_credentials (credential_id, source_id, kind, secret_hash, created_at, "
                 "expires_at) VALUES (?, ?, 'native', ?, ?, NULL)", (cred_id, source_id, digest(value), now))
    return cred_id, value


def _issued(conn: sqlite3.Connection, source_id: str, cred_id: str, value: str) -> tuple[int, dict]:
    created_at, expires_at = conn.execute("SELECT created_at, expires_at FROM coverage_sources_credentials "
                                          "WHERE credential_id = ?", (cred_id,)).fetchone()
    return 201, {"source_id": source_id, "credential": {"id": cred_id, "kind": "native", "created_at": iso(created_at),
                                                          "expires_at": _opt_iso(expires_at), "value": value}}


def _replay(conn: sqlite3.Connection, account_id: str, key: str, fp: str, now: int) -> tuple[int, dict] | None:
    """The first answer of this caller's key as it stands now, without the value (200); 409 ``conflict`` for another
    request; None when the key is new."""
    held = conn.execute("SELECT fingerprint, source_id, credential_id FROM coverage_sources_keys "
                        "WHERE owner_id = ? AND key = ?", (account_id, key)).fetchone()
    if held is None:
        return None
    if held[0] != fp:
        raise Refusal("conflict")
    cred = conn.execute("SELECT seq, credential_id, created_at, expires_at, revoked_at FROM "
                        "coverage_sources_credentials WHERE credential_id = ?", (held[2],)).fetchone()
    return 200, {"source_id": held[1], "credential": credential_record(cred, now)}


def _remember(conn: sqlite3.Connection, account_id: str, key: str, fp: str, source_id: str, cred_id: str,
              now: int) -> None:
    conn.execute("INSERT INTO coverage_sources_keys (owner_id, key, fingerprint, source_id, credential_id, created_at) "
                 "VALUES (?, ?, ?, ?, ?, ?)", (account_id, key, fp, source_id, cred_id, now))


def create(conn: sqlite3.Connection, account_id: str, key: object, body: object, now: int) -> tuple[int, dict]:
    """``createCoverageSource``, in the contract's order: the key (422), the body (422), the key's replay (200) or
    conflict (409), then one source and one credential."""
    key = check_key(key)
    b = check_create(body)
    fp = fingerprint("createCoverageSource", b)
    replayed = _replay(conn, account_id, key, fp, now)
    if replayed is not None:
        return replayed
    source_id = "src_" + secrets.token_hex(8)
    conn.execute("INSERT INTO coverage_sources_sources (source_id, owner_id, label, created_at, state) "
                 "VALUES (?, ?, ?, ?, 'active')", (source_id, account_id, b.get("label"), now))
    cred_id, value = _issue_credential(conn, source_id, now)
    _remember(conn, account_id, key, fp, source_id, cred_id, now)
    return _issued(conn, source_id, cred_id, value)


def rotate(conn: sqlite3.Connection, account_id: str, source_id: object, key: object, now: int) -> tuple[int, dict]:
    """``rotateCoverageCredential``: the key (422), the source (404), the key's replay or conflict, the source's state
    (409 ``source_retired``); then the previous credential is revoked and the next issued in this one transaction."""
    key = check_key(key)
    src = own_source(conn, account_id, source_id)
    if src is None:
        raise Refusal("not_found")
    fp = fingerprint("rotateCoverageCredential", src[1])
    replayed = _replay(conn, account_id, key, fp, now)
    if replayed is not None:
        return replayed
    if src[4] == "retired":
        raise Refusal("source_retired")
    conn.execute("UPDATE coverage_sources_credentials SET revoked_at = ?, revoked_reason = 'rotated' "
                 "WHERE source_id = ? AND revoked_at IS NULL", (now, src[1]))
    cred_id, value = _issue_credential(conn, src[1], now)
    _remember(conn, account_id, key, fp, src[1], cred_id, now)
    return _issued(conn, src[1], cred_id, value)


# -- consent -------------------------------------------------------------------------------------------------------

def record_consent(conn: sqlite3.Connection, account_id: str, source_id: object, body: object,
                   now: int) -> tuple[int, dict]:
    """``recordCoverageConsent``: the source (404), the body (422), the source's state (409 ``source_retired``). While
    consent is granted a repeat is 200 with the record that stands; otherwise a new record (201), a withdrawn one's
    successor included."""
    src = own_source(conn, account_id, source_id)
    if src is None:
        raise Refusal("not_found")
    b = check_consent(body)
    if src[4] == "retired":
        raise Refusal("source_retired")
    current = _consent_row(conn, src[1])
    if current is not None and current[5] is None:
        return 200, consent_record(current)
    conn.execute("INSERT INTO coverage_sources_consents (source_id, granted_by, granted_at, notice_version, scope) "
                 "VALUES (?, ?, ?, ?, 'deployment_storage')", (src[1], account_id, now, b["notice_version"]))
    return 201, consent_record(_consent_row(conn, src[1]))


def withdraw_consent(conn: sqlite3.Connection, account_id: str, source_id: object, body: object,
                     now: int) -> tuple[int, dict]:
    """``withdrawCoverageConsent``: the source (404), the body (422), a source with no consent record (409
    ``consent_not_recorded``). Without deletion future uploads stop; with deletion the source is retired for good and
    every credential revoked. The first ``withdrawn_at`` stands; a repeat is 200."""
    src = own_source(conn, account_id, source_id)
    if src is None:
        raise Refusal("not_found")
    b = check_withdraw(body)
    current = _consent_row(conn, src[1])
    if current is None:
        raise Refusal("consent_not_recorded")
    if src[4] != "retired":
        newest = conn.execute("SELECT max(seq) FROM coverage_sources_consents WHERE source_id = ?",
                              (src[1],)).fetchone()[0]
        if current[5] is None:
            conn.execute("UPDATE coverage_sources_consents SET withdrawn_at = ?, withdrawn_with_deletion = 0 "
                         "WHERE seq = ?", (now, newest))
        if b["with_deletion"]:
            conn.execute("UPDATE coverage_sources_consents SET withdrawn_with_deletion = 1 WHERE seq = ?", (newest,))
            conn.execute("UPDATE coverage_sources_credentials SET revoked_at = ?, revoked_reason = 'retired' "
                         "WHERE source_id = ? AND revoked_at IS NULL", (now, src[1]))
            conn.execute("UPDATE coverage_sources_sources SET state = 'retired', retired_at = ? WHERE source_id = ?",
                         (now, src[1]))
    return 200, consent_record(_consent_row(conn, src[1]))


# -- revoking ------------------------------------------------------------------------------------------------------

def revoke(conn: sqlite3.Connection, account_id: str, source_id: object, credential_id: object,
           now: int) -> tuple[int, dict]:
    """``revokeCoverageCredential``: a credential of the caller's own source (404 for any other). Effective at once; a
    repeat is 200 and changes nothing."""
    src = own_source(conn, account_id, source_id)
    row = None
    if src is not None and isinstance(credential_id, str) and 1 <= len(credential_id) <= 128:
        row = conn.execute("SELECT seq, credential_id, created_at, expires_at, revoked_at FROM "
                           "coverage_sources_credentials WHERE source_id = ? AND credential_id = ?",
                           (src[1], credential_id)).fetchone()
    if row is None:
        raise Refusal("not_found")
    if row[4] is None:
        conn.execute("UPDATE coverage_sources_credentials SET revoked_at = ?, revoked_reason = 'revoked' "
                     "WHERE credential_id = ?", (now, credential_id))
        row = (row[0], row[1], row[2], row[3], now)
    return 200, credential_record(row, now)


# -- an account's end ----------------------------------------------------------------------------------------------

def retire_account(conn: sqlite3.Connection, account_id: str, now: int) -> int:
    """Withdraw consent with deletion for every source of the account, revoke every credential and retire every
    source, in the caller's transaction. The same three statements the disable trigger runs; the code that deletes an
    account calls this. Answers the number of sources retired."""
    before = conn.execute("SELECT count(*) FROM coverage_sources_sources WHERE owner_id = ? AND state = 'active'",
                          (account_id,)).fetchone()[0]
    for stmt in retire_account_statements(":account", ":at"):
        conn.execute(stmt, {"account": account_id, "at": now})
    return before
