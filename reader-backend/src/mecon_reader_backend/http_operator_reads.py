"""An OperatorReadsCore adapter that calls the core's five reads over HTTP.

    POST {base}/device-management/jobs/list         {caller, device_id?}    200 JobList
    POST {base}/device-management/jobs/read         {caller, job_id}        200 Job
    POST {base}/device-management/enrolments/list   {caller}                200 EnrolmentList
    POST {base}/device-management/enrolments/read   {caller, enrolment_id}  200 EnrolmentState
    POST {base}/jobs/brokers/status                 {caller}                200 BrokerStatus

`caller` is the reference every core call carries. The service token, its file, the timeout, the transport and the
refused-token log are those of `HttpReaderCore` (the same core, the same token).

Every 200 is checked against the contract's schema before use (`operator_read_schemas.py`), and a refusal against the codes
its status carries. 401 `unauthenticated` or `session_ended` becomes `session_ended`. Anything else is `core_unavailable`:
our own service token refused, a core that does not serve the route (one with no enrolment configured serves none of the
enrolment routes), 422 (this adapter's bug), 503, a redirect, a body that is not JSON or breaks the schema, a timeout.
No log line holds a body: an enrolee's read carries its nonce.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
from typing import Any

import httpx

from .accesslog import outgoing
from .core_schema import valid
from .http_core import HttpReaderCore, caller_ref
from .operator_read_schemas import OPERATIONS
from .ports import Caller, CoreError

log = logging.getLogger("mecon_reader_backend.http_operator_reads")

PATHS = {"listJobs": "/device-management/jobs/list", "getJob": "/device-management/jobs/read",
         "listEnrolments": "/device-management/enrolments/list", "getEnrolment": "/device-management/enrolments/read",
         "getBrokerStatus": "/jobs/brokers/status"}
REFUSALS = {401: {"unauthenticated", "session_ended"}, 403: {"forbidden"}, 404: {"not_found"}, 429: {"rate_limited"}}
KIND = {401: "forbidden", 403: "forbidden", 404: "not_found", 429: "throttled"}


def _unavailable() -> CoreError:
    return CoreError("unavailable", "core_unavailable", "the core cannot answer now")


def _wait(body: dict[str, Any], header: str | None) -> int | None:
    v = body.get("retry_after_s")
    if v is None and header is not None and header.isascii() and header.isdigit():
        v = int(header)
    return v if isinstance(v, int) and not isinstance(v, bool) and v >= 0 else None


class HttpOperatorReads:
    """The OperatorReadsCore port over HTTP. `base_url` is the core on the deployment's private network (the same base as
    `HttpReaderCore`'s, any path prefix included); `token_file` its service token file."""

    def __init__(self, base_url: str, token_file: str | os.PathLike, *, timeout_s: float = 5.0,
                 client: httpx.AsyncClient | None = None):
        self._io = HttpReaderCore(base_url, token_file, timeout_s=timeout_s, client=client)
        self.base_url = self._io.base_url
        self.timeout_s = timeout_s

    def __repr__(self) -> str:
        return f"HttpOperatorReads({self.base_url!r})"

    async def aclose(self) -> None:
        await self._io.aclose()

    async def read(self, op: str, caller: Caller, args: dict[str, str]) -> dict[str, Any]:
        try:
            headers = {"Accept": "application/json", "Authorization": "Bearer " + self._io._token(), **outgoing()}
            req = self._io._client.build_request("POST", self.base_url + PATHS[op],
                                                 json={"caller": caller_ref(caller), **args}, headers=headers,
                                                 timeout=httpx.Timeout(self.timeout_s))
            status, raw, retry_after = await asyncio.wait_for(self._io._send(req), self.timeout_s)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - a timeout, a refused connection, an unreadable token file
            log.warning("core %s failed: %s", op, type(exc).__name__)
            raise _unavailable() from None
        try:
            parsed = json.loads(raw)
        except (ValueError, RecursionError):
            parsed = None
        code = parsed.get("code") if isinstance(parsed, dict) else None
        if status == 401 and code not in REFUSALS[401]:
            self._io._set_refused(True)  # our own service token was refused: a configuration fault
            raise _unavailable()
        if status == 200:
            if not valid(OPERATIONS[op]["answer"], parsed):
                log.warning("core %s answered 200 with a body that breaks the contract", op)
                raise _unavailable()
            self._io._set_refused(False)
            return parsed
        if not isinstance(code, str) or code not in REFUSALS.get(status, ()):
            log.warning("core %s answered %s, which is not a refusal of it", op, status)
            raise _unavailable()
        self._io._set_refused(False)
        if status == 401:
            raise CoreError("forbidden", "session_ended", retryable=False)
        raise CoreError(KIND[status], code, retryable=status == 429, retry_after_s=_wait(parsed, retry_after))
