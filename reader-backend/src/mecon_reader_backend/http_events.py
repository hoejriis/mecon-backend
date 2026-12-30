"""An EventCore adapter that reads the core's last log events, and one account's records and requests, over HTTP.

    POST {base}/admin/events        {caller, since, device, request_id, limit}
    POST {base}/admin/requests      {caller, account_id, since, request_id, limit}
                                    both 200 {started_at, held_from, through, events}
    POST {base}/admin/diagnostics   {caller, account_id, since, request_id, after, limit}   200 {records, next_after}

The service token, its file, the timeout, the transport and the refused-token log are those of `HttpReaderCore` (the same
core, the same token). Every answer is checked before use. 403 `forbidden`, 403 `session_ended`, 401 `unauthenticated` and
429 `rate_limited` keep their meaning, and so does 404 `not_found` where an account is named; anything else, an older core's
own 404 included, is `core_unavailable`. No log line holds a body.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from typing import Any, Callable

import httpx

from .accesslog import outgoing
from .http_core import HttpReaderCore, caller_ref
from .ports import Caller, CoreError

log = logging.getLogger("mecon_reader_backend.http_events")

PATH = "/admin/events"
REQUESTS = "/admin/requests"
DIAGNOSTICS = "/admin/diagnostics"
LEVELS = ("info", "warn", "error")
REFUSALS = {401: {"unauthenticated"}, 403: {"forbidden", "session_ended"}, 429: {"rate_limited"}}
NO_ACCOUNT = {404: {"not_found"}}  # beside those, where the request names an account


def _time(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and 0 <= v < 1e12


def valid_event(e: Any) -> bool:
    return (isinstance(e, dict) and set(e) == {"ts", "level", "logger", "msg", "fields"} and _time(e["ts"])
            and e["level"] in LEVELS and isinstance(e["logger"], str) and isinstance(e["msg"], str)
            and isinstance(e["fields"], dict)
            and all(v is None or isinstance(v, (str, int, float)) for v in e["fields"].values()))


def valid_answer(b: Any, limit: int) -> bool:
    """The core's answer: at most `limit` events, each later than the one before it and none after `through`."""
    if not (isinstance(b, dict) and set(b) == {"started_at", "held_from", "through", "events"}
            and all(_time(b[k]) for k in ("started_at", "held_from", "through"))
            and isinstance(b["events"], list) and len(b["events"]) <= limit and all(map(valid_event, b["events"]))):
        return False
    times = [e["ts"] for e in b["events"]] + [b["through"]]
    return all(x < y for x, y in zip(times[:-1], times[1:-1])) and all(t <= b["through"] for t in times)


_ID = re.compile(r"dia-[0-9]+-[0-9]+", re.ASCII)
_AT = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", re.ASCII)
_RECORD = {"id", "received_at", "at", "kind", "path", "status", "duration_ms", "error_class", "request_id", "app_version",
           "app_build"}


def _text(v: Any, most: int, least: int = 0) -> bool:
    return isinstance(v, str) and least <= len(v) <= most


def valid_record(r: Any) -> bool:
    """The contract's `DiagnosticsEntry`: nothing else of an account passes."""
    return (isinstance(r, dict) and set(r) == _RECORD
            and isinstance(r["id"], str) and _ID.fullmatch(r["id"]) is not None
            and isinstance(r["at"], str) and _AT.fullmatch(r["at"]) is not None
            and type(r["received_at"]) is int and r["received_at"] >= 0
            and r["kind"] in ("phase", "request", "stall", "error") and _text(r["path"], 256)
            and (r["status"] is None or type(r["status"]) is int and 100 <= r["status"] <= 599)
            and type(r["duration_ms"]) is int and 0 <= r["duration_ms"] <= 600_000
            and (r["error_class"] is None or _text(r["error_class"], 64))
            and (r["request_id"] is None or _text(r["request_id"], 36))
            and _text(r["app_version"], 32, 1) and _text(r["app_build"], 32, 1))


def valid_page(b: Any, limit: int) -> bool:
    """At most `limit` records, and a cursor that is null or the last record's id."""
    return (isinstance(b, dict) and set(b) == {"records", "next_after"} and isinstance(b["records"], list)
            and len(b["records"]) <= limit and all(map(valid_record, b["records"]))
            and (b["next_after"] is None or bool(b["records"]) and b["next_after"] == b["records"][-1]["id"]))


def _unavailable() -> CoreError:
    return CoreError("unavailable", "core_unavailable", "the core cannot answer now")


class HttpEventCore:
    """The EventCore port over HTTP. `base_url` is the core on the deployment's private network; `token_file` its service
    token file."""

    def __init__(self, base_url: str, token_file: str | os.PathLike, *, timeout_s: float = 5.0,
                 client: httpx.AsyncClient | None = None):
        self._io = HttpReaderCore(base_url, token_file, timeout_s=timeout_s, client=client)
        self.base_url = self._io.base_url
        self.timeout_s = timeout_s

    def __repr__(self) -> str:
        return f"HttpEventCore({self.base_url!r})"

    async def aclose(self) -> None:
        await self._io.aclose()

    async def read_events(self, caller: Caller, *, since: float | None, device: str | None, request_id: str | None,
                          limit: int) -> dict[str, Any]:
        return await self._read(PATH, "readInstanceEvents", caller, lambda b: valid_answer(b, limit), {},
                                since=since, device=device, request_id=request_id, limit=limit)

    async def account_requests(self, caller: Caller, *, account_id: str, since: float | None, request_id: str | None,
                               limit: int) -> dict[str, Any]:
        return await self._read(REQUESTS, "readAccountRequests", caller, lambda b: valid_answer(b, limit), NO_ACCOUNT,
                                account_id=account_id, since=since, request_id=request_id, limit=limit)

    async def account_diagnostics(self, caller: Caller, *, account_id: str, since: float | None, request_id: str | None,
                                  after: str | None, limit: int) -> dict[str, Any]:
        return await self._read(DIAGNOSTICS, "readAccountDiagnostics", caller, lambda b: valid_page(b, limit), NO_ACCOUNT,
                                account_id=account_id, since=since, request_id=request_id, after=after, limit=limit)

    async def _read(self, path: str, operation: str, caller: Caller, valid: Callable[[Any], bool], more: dict[int, set[str]],
                    **fields: Any) -> dict[str, Any]:
        body = {"caller": caller_ref(caller), **fields}
        try:
            headers = {"Accept": "application/json", "Authorization": "Bearer " + self._io._token(), **outgoing()}
            req = self._io._client.build_request("POST", self.base_url + path, json=body, headers=headers,
                                                 timeout=httpx.Timeout(self.timeout_s))
            status, raw, retry_after = await asyncio.wait_for(self._io._send(req), self.timeout_s)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - a timeout, a refused connection, an unreadable token file
            log.warning("core %s failed: %s", operation, type(exc).__name__,
                        extra={"operation": operation, "error": type(exc).__name__})
            raise _unavailable() from None
        try:
            parsed = json.loads(raw)
        except (ValueError, RecursionError):
            parsed = None
        code = parsed.get("code") if isinstance(parsed, dict) else None
        if status == 401 and code != "unauthenticated":
            self._io._set_refused(True)  # our own service token was refused: a configuration fault
            raise _unavailable()
        if status == 200 and valid(parsed):
            self._io._set_refused(False)
            return parsed
        if not isinstance(code, str) or code not in {**REFUSALS, **more}.get(status, ()):
            log.warning("core %s answered %s, which cannot be used", operation, status,
                        extra={"operation": operation, "status": status})
            raise _unavailable()
        self._io._set_refused(False)
        if code in ("unauthenticated", "session_ended"):
            raise CoreError("forbidden", "session_ended", retryable=False)
        if code in ("forbidden", "not_found"):
            raise CoreError(code, code, retryable=False)
        wait = parsed.get("retry_after_s")
        if wait is None and retry_after is not None and retry_after.isascii() and retry_after.isdigit():
            wait = int(retry_after)
        raise CoreError("throttled", "rate_limited", retryable=True,
                        retry_after_s=wait if isinstance(wait, int) and not isinstance(wait, bool) and wait >= 0 else None)
