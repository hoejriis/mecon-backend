"""An EventCore adapter that reads the core's last log events over HTTP.

    POST {base}/admin/events   {caller, since, device, request_id, limit}   200 {started_at, held_from, through, events}

The service token, its file, the timeout, the transport and the refused-token log are those of `HttpReaderCore` (the same
core, the same token). Every answer is checked before use. 403 `forbidden`, 401 `unauthenticated` (the session ended) and
429 `rate_limited` keep their meaning; anything else, an older core's 404 included, is `core_unavailable`. No log line holds
a body.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
from typing import Any

import httpx

from .accesslog import outgoing
from .http_core import HttpReaderCore, caller_ref
from .ports import Caller, CoreError

log = logging.getLogger("mecon_reader_backend.http_events")

PATH = "/admin/events"
LEVELS = ("info", "warn", "error")
REFUSALS = {401: "unauthenticated", 403: "forbidden", 429: "rate_limited"}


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
        body = {"caller": caller_ref(caller), "since": since, "device": device, "request_id": request_id, "limit": limit}
        try:
            headers = {"Accept": "application/json", "Authorization": "Bearer " + self._io._token(), **outgoing()}
            req = self._io._client.build_request("POST", self.base_url + PATH, json=body, headers=headers,
                                                 timeout=httpx.Timeout(self.timeout_s))
            status, raw, retry_after = await asyncio.wait_for(self._io._send(req), self.timeout_s)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - a timeout, a refused connection, an unreadable token file
            log.warning("core readInstanceEvents failed: %s", type(exc).__name__,
                        extra={"operation": "readInstanceEvents", "error": type(exc).__name__})
            raise _unavailable() from None
        try:
            parsed = json.loads(raw)
        except (ValueError, RecursionError):
            parsed = None
        code = parsed.get("code") if isinstance(parsed, dict) else None
        if status == 401 and code != "unauthenticated":
            self._io._set_refused(True)  # our own service token was refused: a configuration fault
            raise _unavailable()
        if status == 200 and valid_answer(parsed, limit):
            self._io._set_refused(False)
            return parsed
        if REFUSALS.get(status) != code or code is None:
            log.warning("core readInstanceEvents answered %s, which cannot be used", status,
                        extra={"operation": "readInstanceEvents", "status": status})
            raise _unavailable()
        self._io._set_refused(False)
        if code == "unauthenticated":
            raise CoreError("forbidden", "session_ended", retryable=False)
        if code == "forbidden":
            raise CoreError("forbidden", "forbidden", retryable=False)
        wait = parsed.get("retry_after_s")
        if wait is None and retry_after is not None and retry_after.isascii() and retry_after.isdigit():
            wait = int(retry_after)
        raise CoreError("throttled", "rate_limited", retryable=True,
                        retry_after_s=wait if isinstance(wait, int) and not isinstance(wait, bool) and wait >= 0 else None)
