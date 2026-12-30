"""A NativePushCore adapter that calls the core's two native push token operations over HTTP (Reader API draft 28,
`PUT` and `DELETE /push/native`). The routes are internal to the deployment; the core documents them (core/README.md,
"Native push tokens"):

    POST {base}/push-native/put      {caller, body}
    POST {base}/push-native/delete   {caller, body}

`caller` is the reference every core call carries (`{user_id, session_ref}`) and `body` the request's body, whose shape
the facade has checked. The service token, its file, the timeout and the transport are those of `HttpReaderCore` (the
same core, the same token).

Every answer is checked before use: a 200 or 201 of the put against the shape of `NativePushRegistration` (every
member, no other: never the token), a 200 of the delete against `{}`, a refusal against the codes its status carries
(`{code, retryable}`). A refusal becomes a `CoreError` with the contract's code; 403 `session_ended` stays the facade's
sign-out. Anything else is `core_unavailable`: 401 `service_unauthorized`, 422 `malformed_request` (this adapter's bug,
logged at ERROR once per operation), 503, a status the operation does not declare, a body that is not JSON or breaks
the schema, a timeout, a refused connection. No log line holds a body: a request carries the token.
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
from .ports import Caller, CoreError, NativePushResult

log = logging.getLogger("mecon_reader_backend.http_nativepush")

PATHS = {"registerNativePush": "/push-native/put", "deregisterNativePush": "/push-native/delete"}
SUCCESS = {"registerNativePush": {200, 201}, "deregisterNativePush": {200}}
# The refusal codes each status carries, as the core answers them.
REFUSALS = {403: {"session_ended"}, 404: {"not_found"}, 409: {"conflict"},
            422: {"invalid", "unsupported_platform", "invalid_token_shape", "malformed_request"},
            429: {"rate_limited"}, 503: {"core_unavailable"}}
KIND = {403: "forbidden", 404: "not_found", 409: "conflict", 422: "invalid", 429: "throttled"}

TIME = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
APP_ID = re.compile(r"[A-Za-z0-9.-]{1,155}")


def valid_registration(b: Any) -> bool:
    """`NativePushRegistration`: the installation and the time, never the token."""
    return (isinstance(b, dict) and set(b) == {"platform", "app_id", "environment", "registered_at"}
            and b["platform"] == "apns" and isinstance(b["app_id"], str) and APP_ID.fullmatch(b["app_id"]) is not None
            and b["environment"] in ("production", "sandbox")
            and isinstance(b["registered_at"], str) and TIME.fullmatch(b["registered_at"]) is not None)


def valid_answer(op: str, b: Any) -> bool:
    return valid_registration(b) if op == "registerNativePush" else b == {}


def _unavailable() -> CoreError:
    return CoreError("unavailable", "core_unavailable", "the core cannot answer now")


class HttpNativePushCore:
    """The NativePushCore port over HTTP. `base_url` is the core on the deployment's private network (the same base as
    `HttpReaderCore`'s, any path prefix included); `token_file` its service token file."""

    def __init__(self, base_url: str, token_file: str | os.PathLike, *, timeout_s: float = 5.0,
                 client: httpx.AsyncClient | None = None):
        self._io = HttpReaderCore(base_url, token_file, timeout_s=timeout_s, client=client)
        self.base_url = self._io.base_url
        self.timeout_s = timeout_s
        self._malformed_logged: set[str] = set()

    def __repr__(self) -> str:
        return f"HttpNativePushCore({self.base_url!r})"

    async def aclose(self) -> None:
        await self._io.aclose()

    async def _call(self, op: str, caller: Caller, body: dict[str, Any]) -> NativePushResult:
        try:
            headers = {"Accept": "application/json", "Authorization": "Bearer " + self._io._token(), **outgoing()}
            req = self._io._client.build_request("POST", self.base_url + PATHS[op],
                                                 json={"caller": caller_ref(caller), "body": body}, headers=headers,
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
            if not valid_answer(op, parsed):
                log.warning("core %s answered %s with a body that breaks the contract", op, status,
                            extra={"operation": op, "status": status})
                raise _unavailable()
            self._io._set_refused(False)
            return NativePushResult(status, parsed)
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
            raise CoreError("throttled", code, retryable=True,
                            retry_after_s=wait if isinstance(wait, int) and not isinstance(wait, bool) and wait >= 0 else None)
        if code == "session_ended":
            raise CoreError("forbidden", "session_ended", retryable=False)
        raise CoreError(KIND[status], code, retryable=parsed["retryable"])

    async def register(self, caller: Caller, body: dict[str, Any]) -> NativePushResult:
        return await self._call("registerNativePush", caller, body)

    async def deregister(self, caller: Caller, body: dict[str, Any]) -> NativePushResult:
        return await self._call("deregisterNativePush", caller, body)
