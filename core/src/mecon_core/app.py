"""The core's HTTP app (core/README.md, "Health"). In the foundation it serves only the internal health routes, which
are never on the Proxy allowlist.

- ``GET /healthz``: the process answers and a write probe commits through every file's writer. The probe runs at most
  once per ``health_probe_interval_s``; a request inside the interval gets the last outcome, so the route costs a
  read. The body is ``{"status": "ok"}``, or 503 ``core_unavailable`` when a probe cannot be written.
- ``GET /readyz``: every module's migrations at head, the start's integrity check passed, and every writer queue
  under its bound. 200 ``{"status": "ready"}``, or 503 with short reasons that name no module and no queue.

The detail (instance id, versions) is behind the local operator command ``mecon-core status``, not on the routes.

Any ``CoreUnavailable`` (a full writer queue, a stopped writer) is answered 503 ``core_unavailable`` with
``retryable: true`` and ``Retry-After``.
"""
from __future__ import annotations

import asyncio
import contextlib
import sys
import time
from collections.abc import Callable

from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .errors import CoreUnavailable
from .service import Core, write_probe

PROBE_TIMEOUT_S = 5.0
RETRY_AFTER_S = 1


def unavailable() -> JSONResponse:
    return JSONResponse({"code": "core_unavailable", "retryable": True}, status_code=503,
                        headers={"Retry-After": str(RETRY_AFTER_S), "Cache-Control": "no-store"})


def create_app(core: Core, *, close_on_shutdown: bool = True,
               monotonic: Callable[[], float] = time.monotonic) -> Starlette:
    interval = core.cfg.health_probe_interval_s
    probe_lock = asyncio.Lock()  # one probe in flight; the requests behind it read its outcome
    last: dict = {"at": None, "ok": False}

    async def healthz(request: Request) -> JSONResponse:
        async with probe_lock:
            if last["at"] is None or monotonic() - last["at"] >= interval:
                now = int(core.clock())
                try:
                    await asyncio.wait_for(
                        asyncio.gather(*(w.run(write_probe(now)) for w in core.writers.values())), PROBE_TIMEOUT_S)
                    last["ok"] = True
                except Exception:  # a probe not taken (CoreUnavailable) or not committed (SQLite error, timeout)
                    last["ok"] = False
                last["at"] = monotonic()
            ok = last["ok"]
        if not ok:
            return unavailable()
        return JSONResponse({"status": "ok"}, headers={"Cache-Control": "no-store"})

    async def readyz(request: Request) -> JSONResponse:
        reasons = []
        behind = await run_in_threadpool(core.at_head_missing)
        if behind:
            reasons.append("migrations behind head")
        if not core.integrity_ok:
            reasons.append("integrity check not passed")
        if core.full_queues():
            reasons.append("writer queue full")
        if reasons:
            return JSONResponse({"status": "not_ready", "reasons": reasons}, status_code=503,
                                headers={"Cache-Control": "no-store"})
        return JSONResponse({"status": "ready"}, headers={"Cache-Control": "no-store"})

    async def on_unavailable(request: Request, exc: Exception) -> JSONResponse:
        return unavailable()

    @contextlib.asynccontextmanager
    async def lifespan(app: Starlette):
        try:
            yield
        finally:
            if close_on_shutdown:
                await run_in_threadpool(core.close)
                print("mecon-core stopped: writers drained, files closed", file=sys.stderr, flush=True)

    app = Starlette(routes=[Route("/healthz", healthz, methods=["GET"]), Route("/readyz", readyz, methods=["GET"])],
                    exception_handlers={CoreUnavailable: on_unavailable}, lifespan=lifespan)
    app.state.core = core
    return app
