"""A CoverageCore adapter that calls the core's seven native coverage credential operations over HTTP (Reader API
draft 22, "Native coverage credentials"). The routes are internal to the deployment; the core documents them
(core/README.md, "Coverage sources"):

    POST {base}/coverage-sources/list      {caller}
    POST {base}/coverage-sources/create    {caller, key, body}
    POST {base}/coverage-sources/get       {caller, source_id}
    POST {base}/coverage-sources/consent   {caller, source_id, body}
    POST {base}/coverage-sources/withdraw  {caller, source_id, body}
    POST {base}/coverage-sources/rotate    {caller, source_id, key}
    POST {base}/coverage-sources/revoke    {caller, source_id, credential_id}

`caller` is the reference every core call carries (`{user_id, session_ref}`). The service token, its file, the timeout
and the transport are those of `HttpReaderCore` (the same core, the same token).

Every answer is checked before use: a 200 or 201 against the shape of the Reader API's schema for its operation (every
member, no other, a credential's value only in the 201 that issues it), a refusal against the codes its status carries
(`{code, retryable}`). A refusal becomes a `CoreError` with the contract's code; 403 `session_ended` stays the facade's
sign-out. Anything else is `core_unavailable`: 401 `service_unauthorized`, 422 `malformed_request` (this adapter's bug,
logged at ERROR once per operation), 503, a status the operation does not declare, a body that is not JSON or breaks the
schema, a timeout, a refused connection. No log line holds a body: an issuing answer carries the credential's value.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from typing import Any

import httpx

from .accesslog import outgoing
from .http_core import HttpReaderCore, caller_ref
from .ports import Caller, CoreError, CoverageResult

log = logging.getLogger("mecon_reader_backend.http_coverage")

PATHS = {"listCoverageSources": "/coverage-sources/list", "createCoverageSource": "/coverage-sources/create",
         "getCoverageSource": "/coverage-sources/get", "recordCoverageConsent": "/coverage-sources/consent",
         "withdrawCoverageConsent": "/coverage-sources/withdraw", "rotateCoverageCredential": "/coverage-sources/rotate",
         "revokeCoverageCredential": "/coverage-sources/revoke"}
SUCCESS = {"listCoverageSources": {200}, "createCoverageSource": {200, 201}, "getCoverageSource": {200},
           "recordCoverageConsent": {200, 201}, "withdrawCoverageConsent": {200},
           "rotateCoverageCredential": {200, 201}, "revokeCoverageCredential": {200}}
# The refusal codes each status carries, as the core answers them.
REFUSALS = {403: {"session_ended", "forbidden"}, 404: {"not_found"}, 409: {"conflict", "source_retired",
                                                                         "consent_not_recorded"},
            422: {"invalid", "malformed_request"}, 429: {"rate_limited"}, 503: {"core_unavailable"}}
KIND = {403: "forbidden", 404: "not_found", 409: "conflict", 422: "invalid", 429: "throttled"}
MAX_KEY = 129  # one over the Idempotency-Key bound: the core refuses it, and no longer string travels
MAX_ID = 200

SOURCE_ID = re.compile(r"src_[0-9a-f]{16}")
TIME = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
ID = re.compile(r"[\x21-\x7e]{1,128}")


def _is_int(v: Any, minimum: int = 0) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and v >= minimum


def _time(v: Any, nullable: bool = False) -> bool:
    return (nullable and v is None) or (isinstance(v, str) and TIME.fullmatch(v) is not None)


def valid_credential(c: Any) -> bool:
    """`CoverageCredential`: never a value."""
    return (isinstance(c, dict) and set(c) == {"id", "kind", "created_at", "expires_at", "state", "revoked_at"}
            and isinstance(c["id"], str) and ID.fullmatch(c["id"]) is not None and c["kind"] == "native"
            and _time(c["created_at"]) and _time(c["expires_at"], True) and c["state"] in ("active", "revoked", "expired")
            and _time(c["revoked_at"], True))


def valid_consent(c: Any) -> bool:
    """`CoverageConsent`: the coverage ingestion contract's `ConsentRecord`."""
    if not isinstance(c, dict) or not {"source_id", "granted_by", "granted_at", "notice_version", "scope"} <= set(c) \
            <= {"source_id", "granted_by", "granted_at", "notice_version", "scope", "withdrawn_at",
                "withdrawn_with_deletion"}:
        return False
    return (isinstance(c["source_id"], str) and SOURCE_ID.fullmatch(c["source_id"]) is not None
            and isinstance(c["granted_by"], str) and 1 <= len(c["granted_by"]) <= 64 and _is_int(c["granted_at"], 1577836800)
            and isinstance(c["notice_version"], str) and 1 <= len(c["notice_version"]) <= 64
            and c["scope"] == "deployment_storage"
            and ("withdrawn_at" in c) == ("withdrawn_with_deletion" in c)
            and (("withdrawn_at" not in c) or (_is_int(c["withdrawn_at"], 1577836800)
                                                and isinstance(c["withdrawn_with_deletion"], bool))))


def valid_source(s: Any) -> bool:
    """`CoverageSource`."""
    if not isinstance(s, dict) or set(s) != {"source_id", "scope", "label", "created_at", "state", "consent",
                                              "credentials"}:
        return False
    creds = s["credentials"]
    return (isinstance(s["source_id"], str) and SOURCE_ID.fullmatch(s["source_id"]) is not None and s["scope"] == "user"
            and (s["label"] is None or (isinstance(s["label"], str) and len(s["label"]) <= 64))
            and _time(s["created_at"]) and s["state"] in ("active", "retired")
            and (s["consent"] is None or valid_consent(s["consent"]))
            and isinstance(creds, list) and all(valid_credential(c) for c in creds)
            and sum(c["state"] == "active" for c in creds) <= 1)


def valid_issued(b: Any) -> bool:
    """`IssuedCoverageCredential`: the one answer that holds a value."""
    if not isinstance(b, dict) or set(b) != {"source_id", "credential"} or not isinstance(b["credential"], dict):
        return False
    c = b["credential"]
    return (isinstance(b["source_id"], str) and SOURCE_ID.fullmatch(b["source_id"]) is not None
            and set(c) == {"id", "kind", "created_at", "expires_at", "value"} and isinstance(c["id"], str)
            and ID.fullmatch(c["id"]) is not None and c["kind"] == "native" and _time(c["created_at"])
            and _time(c["expires_at"], True) and isinstance(c["value"], str) and 32 <= len(c["value"]) <= 512)


def valid_ref(b: Any) -> bool:
    """`CoverageCredentialRef`: a replay, with no value."""
    return (isinstance(b, dict) and set(b) == {"source_id", "credential"}
            and isinstance(b["source_id"], str) and SOURCE_ID.fullmatch(b["source_id"]) is not None
            and valid_credential(b["credential"]))


def valid_answer(op: str, status: int, b: Any) -> bool:
    if op == "listCoverageSources":
        return (isinstance(b, dict) and set(b) == {"items", "next_cursor", "as_of"} and isinstance(b["items"], list)
                and all(valid_source(s) for s in b["items"]) and b["next_cursor"] is None and _time(b["as_of"]))
    if op == "getCoverageSource":
        return valid_source(b)
    if op == "recordCoverageConsent":
        return valid_consent(b)
    if op == "withdrawCoverageConsent":
        return valid_consent(b) and "withdrawn_at" in b
    if op == "revokeCoverageCredential":
        return valid_credential(b) and b["state"] in ("revoked", "expired")
    # createCoverageSource and rotateCoverageCredential: 201 issues (the value), 200 replays (never the value)
    return valid_issued(b) if status == 201 else valid_ref(b)


def _unavailable() -> CoreError:
    return CoreError("unavailable", "core_unavailable", "the core cannot answer now")


class HttpCoverageCore:
    """The CoverageCore port over HTTP. `base_url` is the core on the deployment's private network (the same base as
    `HttpReaderCore`'s, any path prefix included); `token_file` its service token file."""

    def __init__(self, base_url: str, token_file: str | os.PathLike, *, timeout_s: float = 5.0,
                 client: httpx.AsyncClient | None = None):
        self._io = HttpReaderCore(base_url, token_file, timeout_s=timeout_s, client=client)
        self.base_url = self._io.base_url
        self.timeout_s = timeout_s
        self._malformed_logged: set[str] = set()

    def __repr__(self) -> str:
        return f"HttpCoverageCore({self.base_url!r})"

    async def aclose(self) -> None:
        await self._io.aclose()

    async def _call(self, op: str, body: dict[str, Any]) -> CoverageResult:
        try:
            headers = {"Accept": "application/json", "Authorization": "Bearer " + self._io._token(), **outgoing()}
            req = self._io._client.build_request("POST", self.base_url + PATHS[op], json=body, headers=headers,
                                                 timeout=httpx.Timeout(self.timeout_s))
            status, raw, retry_after = await asyncio.wait_for(self._io._send(req), self.timeout_s)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - a timeout, a refused connection, an unreadable token file
            log.warning("core %s failed: %s", op, type(exc).__name__,
                        extra={"operation": op, "error": type(exc).__name__})
            raise _unavailable() from None
        try:
            parsed = json.loads(raw)
        except (ValueError, RecursionError):
            parsed = None
        if status == 401:
            self._io._set_refused(True)  # our own service token was refused: a configuration fault
            raise _unavailable()
        if status in SUCCESS[op]:
            if not valid_answer(op, status, parsed):
                log.warning("core %s answered %s with a body that breaks the contract", op, status,
                            extra={"operation": op, "status": status})
                raise _unavailable()
            self._io._set_refused(False)
            return CoverageResult(status, parsed)
        codes = REFUSALS.get(status)
        if codes is None or not isinstance(parsed, dict) or parsed.get("code") not in codes \
                or not isinstance(parsed.get("retryable"), bool) or not set(parsed) <= {"code", "retryable", "retry_after_s"}:
            log.warning("core %s answered %s, which the contract does not declare there", op, status,
                        extra={"operation": op, "status": status})
            raise _unavailable()
        self._io._set_refused(False)
        code = parsed["code"]
        if code == "malformed_request":
            if op not in self._malformed_logged:
                self._malformed_logged.add(op)
                log.error("core refused this adapter's %s request as malformed_request: an adapter bug", op,
                          extra={"operation": op})
            raise _unavailable()
        if code == "core_unavailable":
            raise _unavailable()
        if code == "rate_limited":
            wait = parsed.get("retry_after_s")
            if wait is None and retry_after is not None and retry_after.isascii() and retry_after.isdigit():
                wait = int(retry_after)
            raise CoreError("throttled", code, retryable=True, retry_after_s=wait if _is_int(wait) else None)
        if code == "session_ended":
            raise CoreError("forbidden", "session_ended", retryable=False)
        raise CoreError(KIND[status], code, retryable=parsed["retryable"])

    # The facade passes a request member as it arrived; a longer one than the contract's bound is cut at one over it,
    # which the core refuses (a path id is another account's or an unknown one: 404; a key is 422), and no unbounded
    # string reaches the core.

    @staticmethod
    def _key(key: str | None) -> str | None:
        return None if key is None else key[:MAX_KEY]

    @staticmethod
    def _id(value: str) -> str:
        return value[:MAX_ID]

    async def list_sources(self, caller: Caller) -> CoverageResult:
        return await self._call("listCoverageSources", {"caller": caller_ref(caller)})

    async def create_source(self, caller: Caller, key: str | None, body: Any) -> CoverageResult:
        return await self._call("createCoverageSource", {"caller": caller_ref(caller), "key": self._key(key),
                                                          "body": body})

    async def get_source(self, caller: Caller, source_id: str) -> CoverageResult:
        return await self._call("getCoverageSource", {"caller": caller_ref(caller), "source_id": self._id(source_id)})

    async def record_consent(self, caller: Caller, source_id: str, body: Any) -> CoverageResult:
        return await self._call("recordCoverageConsent", {"caller": caller_ref(caller),
                                                           "source_id": self._id(source_id), "body": body})

    async def withdraw_consent(self, caller: Caller, source_id: str, body: Any) -> CoverageResult:
        return await self._call("withdrawCoverageConsent", {"caller": caller_ref(caller),
                                                             "source_id": self._id(source_id), "body": body})

    async def rotate_credential(self, caller: Caller, source_id: str, key: str | None) -> CoverageResult:
        return await self._call("rotateCoverageCredential", {"caller": caller_ref(caller),
                                                              "source_id": self._id(source_id), "key": self._key(key)})

    async def revoke_credential(self, caller: Caller, source_id: str, credential_id: str) -> CoverageResult:
        return await self._call("revokeCoverageCredential", {"caller": caller_ref(caller),
                                                              "source_id": self._id(source_id),
                                                              "credential_id": self._id(credential_id)})
