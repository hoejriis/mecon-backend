"""A TokenCore adapter that calls the core's three access-token operations over HTTP (contracts/access-tokens/v1).

    POST {base}/tokens/mint     {caller, token: <MintRequest>}   201 {token, secret}
    POST {base}/tokens/list     {caller}                         200 {tokens}
    POST {base}/tokens/revoke   {caller, token_id}               200 <Token>

`caller` is the reference every core call carries (`{user_id, session_ref}`). `bearer_presented` is never sent: a request
that presents a bearer is refused by the facade before it reaches here. The service token, its file, the timeout, the
transport and the refused-token log are those of `HttpReaderCore` (the same core, the same token).

Every answer is checked before use: a 2xx against the contract's `MintResult`, `TokenList` or `Token` (every required
member, no other, a secret only in a mint's answer and only as `mtk_` and 64 hexadecimal digits), a refusal against
the codes its status carries (`{code, retryable}`, and `retry_after_s` on a 429). A refusal becomes a `CoreError` with
the contract's code; 401 `unauthenticated` (the session ended or its account is not enabled) becomes `session_ended`,
which the facade answers 401 with the cookie cleared. Anything else is `core_unavailable`: 401
`service_unauthorized`, 422 `malformed_request` (this adapter's bug, logged at ERROR once per operation), 503, a
status the operation does not declare, a redirect, a body that is not JSON or breaks the schema, a timeout, a refused
connection. No log line holds a body: a mint's answer carries the secret.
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
from .ports import Caller, CoreError

log = logging.getLogger("mecon_reader_backend.http_tokens")

PATHS = {"mintToken": "/tokens/mint", "listTokens": "/tokens/list", "revokeToken": "/tokens/revoke"}
SUCCESS = {"mintToken": 201, "listTokens": 200, "revokeToken": 200}
# The refusal codes each status carries, as the core answers them.
REFUSALS = {401: {"unauthenticated"}, 403: {"token_cannot_mint", "forbidden"}, 404: {"not_found"},
            422: {"invalid_value", "invalid_expiry", "fleet_mismatch", "malformed_request"}, 429: {"rate_limited"},
            503: {"core_unavailable"}}
KIND = {403: "forbidden", 404: "not_found", 422: "invalid", 429: "throttled"}

SECRET = re.compile(r"mtk_[0-9a-f]{64}")
TOKEN_ID = re.compile(r"tok-[0-9]+")
ID = re.compile(r"[A-Za-z0-9._-]{1,64}")
AREAS = ("devices", "messaging", "send", "events", "observations", "fleet", "admin")
REASONS = ("revoked", "enrolment_revoked", "device_retired", "account_disabled", "minter_lost_role",
           "fleet_transferred")
REDACTED_REASONS = ("minter_lost_role", "fleet_transferred")
TOKEN_REQUIRED = frozenset({"id", "class", "label", "binding", "fleet_id", "minted_by", "created_at", "expires_at",
                            "last_used_at", "revoked_at", "revoked_reason"})


def _seconds(v: Any, nullable: bool = False) -> bool:
    if v is None:
        return nullable
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def _id(v: Any) -> bool:
    return isinstance(v, str) and ID.fullmatch(v) is not None


def valid_token(t: Any) -> bool:
    """The contract's `Token`: never a secret or a hash, nothing it does not name."""
    if not isinstance(t, dict) or not TOKEN_REQUIRED <= set(t) <= TOKEN_REQUIRED | {"rate_limit_per_min"}:
        return False
    if not (isinstance(t["id"], str) and TOKEN_ID.fullmatch(t["id"]) and t["class"] in ("agent", "bridge", "connector")
            and isinstance(t["label"], str) and 1 <= len(t["label"]) <= 64
            and (t["fleet_id"] is None or _id(t["fleet_id"])) and _id(t["minted_by"])
            and _seconds(t["created_at"]) and _seconds(t["expires_at"]) and _seconds(t["last_used_at"], True)
            and _seconds(t["revoked_at"], True) and (t["revoked_reason"] is None or t["revoked_reason"] in REASONS)
            and (t["revoked_at"] is None) == (t["revoked_reason"] is None)):
        return False
    b = t["binding"]
    if t["class"] == "agent":
        areas = b.get("areas") if isinstance(b, dict) else None
        rate = t.get("rate_limit_per_min")
        return (isinstance(b, dict) and set(b) == {"areas", "access"} and isinstance(areas, list) and len(areas) >= 1
                and all(isinstance(a, str) and a in AREAS for a in areas) and len(set(areas)) == len(areas)
                and b["access"] in ("read", "write")
                and _seconds(rate) and 1 <= rate <= 600)
    if "rate_limit_per_min" in t or not isinstance(b, dict) or set(b) != {"device_id"}:
        return False
    if b["device_id"] is None:
        return t["revoked_reason"] in REDACTED_REASONS
    return _id(b["device_id"])


def valid_answer(op: str, body: Any) -> bool:
    if op == "mintToken":
        return (isinstance(body, dict) and set(body) == {"token", "secret"} and isinstance(body["secret"], str)
                and SECRET.fullmatch(body["secret"]) is not None and valid_token(body["token"]))
    if op == "listTokens":
        return (isinstance(body, dict) and set(body) == {"tokens"} and isinstance(body["tokens"], list)
                and all(valid_token(t) for t in body["tokens"]))
    return valid_token(body)


def _unavailable() -> CoreError:
    return CoreError("unavailable", "core_unavailable", "the core cannot answer now")


class HttpTokenCore:
    """The TokenCore port over HTTP. `base_url` is the core on the deployment's private network (the same base as
    `HttpReaderCore`'s, any path prefix included); `token_file` its service token file."""

    def __init__(self, base_url: str, token_file: str | os.PathLike, *, timeout_s: float = 5.0,
                 client: httpx.AsyncClient | None = None):
        self._io = HttpReaderCore(base_url, token_file, timeout_s=timeout_s, client=client)
        self.base_url = self._io.base_url
        self.timeout_s = timeout_s
        self._malformed_logged: set[str] = set()

    def __repr__(self) -> str:
        return f"HttpTokenCore({self.base_url!r})"

    async def aclose(self) -> None:
        await self._io.aclose()

    async def _call(self, op: str, body: dict[str, Any]) -> Any:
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
        if status == 401 and not (isinstance(parsed, dict) and parsed.get("code") == "unauthenticated"):
            self._io._set_refused(True)  # our own service token was refused: a configuration fault
            raise _unavailable()
        if status == SUCCESS[op]:
            if not valid_answer(op, parsed):
                log.warning("core %s answered %s with a body that breaks the contract", op, status,
                            extra={"operation": op, "status": status})
                raise _unavailable()
            self._io._set_refused(False)
            return parsed
        codes = REFUSALS.get(status)
        if codes is None or not isinstance(parsed, dict) or parsed.get("code") not in codes \
                or not isinstance(parsed.get("retryable"), bool) \
                or not set(parsed) <= {"code", "retryable", "retry_after_s"}:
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
        if code == "unauthenticated":
            raise CoreError("forbidden", "session_ended", retryable=False)
        wait = parsed.get("retry_after_s")
        if code == "rate_limited" and wait is None and retry_after is not None and retry_after.isascii() \
                and retry_after.isdigit():
            wait = int(retry_after)
        raise CoreError(KIND[status], code, retryable=parsed["retryable"],
                        retry_after_s=wait if _seconds(wait) else None)

    async def mint_token(self, caller: Caller, request: dict[str, Any]) -> dict[str, Any]:
        return await self._call("mintToken", {"caller": caller_ref(caller), "token": request})

    async def list_tokens(self, caller: Caller) -> dict[str, Any]:
        return await self._call("listTokens", {"caller": caller_ref(caller)})

    async def revoke_token(self, caller: Caller, token_id: str) -> dict[str, Any]:
        return await self._call("revokeToken", {"caller": caller_ref(caller), "token_id": token_id})
