"""A DiagnosticsCore adapter that calls the core's store of app diagnostics over HTTP (Reader API draft 29,
`POST /diagnostics`). The route is internal to the deployment; the core documents it (core/README.md, "App
diagnostics"):

    POST {base}/diagnostics/submit   {caller, body}

`caller` is the reference every core call carries (`{user_id, session_ref}`) and `body` the batch, whose size and schema
the facade has checked. The service token, its file, the timeout and the transport are those of `HttpReaderCore` (the
same core, the same token).

The answer is 200 `{accepted}` with the batch's own size, or a refusal whose code its status carries. Anything else is
`core_unavailable`: 401, 422 `malformed_request`, 503, another status, a body that is not as declared, a timeout, a
refused connection. The batch is sent once: a lost answer is not retried here. No log line holds a body.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
from typing import Any

import httpx

from .accesslog import outgoing
from .accesslog import outgoing
from .http_core import HttpReaderCore, caller_ref
from .ports import Caller, CoreError

log = logging.getLogger("mecon_reader_backend.http_diagnostics")

PATH = "/diagnostics/submit"
# (status, code) of each refusal the core answers, and the CoreError kind it becomes. A core that does not serve the
# operation answers its framework's own 404, whatever its body.
REFUSALS = {(403, "session_ended"): "forbidden", (422, "invalid"): "invalid", (429, "throttled"): "throttled"}


def _unavailable() -> CoreError:
    return CoreError("unavailable", "core_unavailable", "the core cannot answer now")


class HttpDiagnosticsCore:
    """The DiagnosticsCore port over HTTP. `base_url` is the core on the deployment's private network (the same base as
    `HttpReaderCore`'s, any path prefix included); `token_file` its service token file."""

    def __init__(self, base_url: str, token_file: str | os.PathLike, *, timeout_s: float = 5.0,
                 client: httpx.AsyncClient | None = None):
        self._io = HttpReaderCore(base_url, token_file, timeout_s=timeout_s, client=client)
        self.base_url = self._io.base_url
        self.timeout_s = timeout_s

    def __repr__(self) -> str:
        return f"HttpDiagnosticsCore({self.base_url!r})"

    async def aclose(self) -> None:
        await self._io.aclose()

    async def submit(self, caller: Caller, body: dict[str, Any]) -> int:
        try:
            headers = {"Accept": "application/json", "Authorization": "Bearer " + self._io._token(), **outgoing()}
            req = self._io._client.build_request("POST", self.base_url + PATH,
                                                 json={"caller": caller_ref(caller), "body": body}, headers=headers,
                                                 timeout=httpx.Timeout(self.timeout_s))
            status, raw, _ = await asyncio.wait_for(self._io._send(req), self.timeout_s)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - a timeout, a refused connection, an unreadable token file
            log.warning("core submitDiagnostics failed: %s", type(exc).__name__)
            raise _unavailable() from None
        if status == 401:
            self._io._set_refused(True)  # our own service token was refused: a configuration fault
            raise _unavailable()
        if status == 404:
            raise CoreError("not_found", retryable=False)
        try:
            answer = json.loads(raw)
        except (ValueError, RecursionError):
            answer = None
        if not isinstance(answer, dict):
            answer = {}
        if status == 200 and set(answer) == {"accepted"} and type(answer["accepted"]) is int \
                and answer["accepted"] == len(body["records"]):
            self._io._set_refused(False)
            return answer["accepted"]
        code, wait = answer.get("code"), answer.get("retry_after_s")
        kind = REFUSALS.get((status, code)) if isinstance(code, str) else None
        if kind is None or (kind == "throttled" and not (type(wait) is int and 1 <= wait <= 3600)):
            if not (status == 503 and code == "core_unavailable"):
                log.warning("core submitDiagnostics answered %s, which is not declared there", status)
            raise _unavailable()
        self._io._set_refused(False)
        raise CoreError(kind, code, retryable=kind == "throttled", retry_after_s=wait if kind == "throttled" else None,
                        extra={"retry_after_s": wait} if kind == "throttled" else None)
