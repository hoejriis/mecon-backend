"""The core's HTTP app (core/README.md, "Health" and "Identity"). Every route is internal: never on the Proxy allowlist.

- ``GET /healthz``: the process answers and a write probe commits through every file's writer. The probe runs at most
  once per ``health_probe_interval_s``; a request inside the interval gets the last outcome, so the route costs a
  read. The body is ``{"status": "ok"}``, or 503 ``core_unavailable`` when a probe cannot be written.
- ``GET /readyz``: every module's migrations at head, the start's integrity check passed, and every writer queue
  under its bound. 200 ``{"status": "ready"}``, or 503 with short reasons that name no module and no queue.

- ``GET /reader/health`` (with ``[identity]``): reader-core ``getHealth``, behind the service token. 503 as ``/healthz``
  when the probe fails; otherwise 200 ``{"status": "ok" | "degraded", "commit": ...}``, ``degraded`` when ``/readyz``
  would refuse; ``commit`` is ``MECON_CORE_COMMIT`` (the image's revision) or null for a local build.

The detail (instance id, versions) is behind the local operator command ``mecon-core status``, not on the routes.

With ``[identity]`` configured, the identity module's routes are served too (``mecon_core.identity.api.routes``):
session lookup and its revocation feed, and the reader-core session operations, all behind the service token; and
the caller-scoped reader-core operations ``listDevices`` (``devices``) and ``readEvents`` (``messaging``), and the
access-tokens operations ``mintToken``, ``listTokens`` and ``revokeToken`` (``tokens``), and, with
``[coverage_sources]`` configured, the seven native coverage credential operations (``coverage_sources``), each declared
through ``access.core_operation``. The event log is pruned to its retention, and expired agent tokens are put on the
revocation feed, once per sweep interval.

With ``[broker]`` configured, the jobs module's broker worker (``jobs.api.BrokerService``) is started with the app and
stopped before the files close. It needs the device-request ``Envelopes``, built from ``[signer]`` (the manager key that
signs device requests, ``jobs.api.device_envelopes``): without ``[signer]``, or with a key file that fails its custody
checks, the start is refused. ``[signer]`` without ``[broker]`` has its key file checked at start too, and nothing else
is built. Without ``[broker]`` nothing of the worker is built and the core runs exactly as before.

With ``[broker]`` the core also serves ``/gateway/ws`` (``jobs.holdsocket``, contracts/connector-hold/v1): one
``HoldTransport`` per core, on the broker service (``broker.hold``), answering through the same worker. Without
``[broker]`` the path is not mounted (404): a hold has nowhere to put an answer and no dispatcher to send it a request,
and nothing new is configured to say otherwise.

With ``[deployment]`` this peer is its Deployment's authority (Issue #520; ``federation.api``): the root key file is
loaded with the manager key's custody checks (refusals name ``deployment.root_key_file``, never the path), the data
directory's Deployment and current root must be the configured ones, and the held authority set must list the manager
key of ``[signer]`` at the revision ``[signer]`` signs under. The first start signs and stores the first set (epoch 1,
revision 1). Any mismatch refuses the start and says which setting disagrees. ``app.state.authority`` is the held set.

With ``[endpoints]`` (it needs ``[deployment]`` and ``[identity]``) the two endpoint-discovery operations of
reader-core, ``endpointCatalogue`` and ``endpointIdentity``, are served (``federation.api.discovery_routes``): the
catalogue spec and the instance key file are checked and the catalogue signed with the root key at start, and any
failed check refuses the start (``StartRefused``, naming the setting, never a key or a path). Without ``[endpoints]``
the two paths answer 404 ``not_found`` (after the service token). ``app.state.discovery`` is the service.

The two session-exchange operations of draft 18, ``issueEndpointGrant`` and ``acceptEndpointGrant``
(``endpoint_exchange``), are served on the same footing: with ``[endpoints]`` they sign and accept grants, without it they
answer 404 ``not_found``. With discovery, a write lookup of an exchanged session is denied ``authorization_stale`` while the
instance is stale (``identity.stale_check``).

Any ``CoreUnavailable`` (a full writer queue, a stopped writer) is answered 503 ``core_unavailable`` with
``retryable: true`` and ``Retry-After``.
"""
from __future__ import annotations

import asyncio
import contextlib
import os
import sys
import time
from collections.abc import Callable

from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from . import access
from .config import ConfigError
from .coverage_sources import api as coverage_sources_api
from .devices import api as devices_api
from .federation import api as federation_api
from . import endpoint_exchange
from .errors import CoreUnavailable, StartRefused
from .identity import api as identity_api
from .jobs import api as jobs_api
from .messaging import api as messaging_api
from .service import Core, write_probe
from .tokens import api as tokens_api

PROBE_TIMEOUT_S = 5.0
RETRY_AFTER_S = 1


def deployed_commit() -> str | None:
    """The commit the image was built from (``MECON_CORE_COMMIT``, set from the image's ``REVISION``), or None for a
    local build: anything that is not 7 to 40 hex digits reads as none."""
    v = os.environ.get("MECON_CORE_COMMIT", "").strip().lower()
    return v if 7 <= len(v) <= 40 and all(ch in "0123456789abcdef" for ch in v) else None


def unavailable() -> JSONResponse:
    return JSONResponse({"code": "core_unavailable", "retryable": True}, status_code=503,
                        headers={"Retry-After": str(RETRY_AFTER_S), "Cache-Control": "no-store"})


def build_identity(core: Core) -> "identity_api.Identity | None":
    """The identity service when ``[identity]`` is configured. Refuses the start (``StartRefused``) when the service
    token file cannot be used; the reason never carries the token."""
    if core.cfg.identity is None:
        return None
    try:
        return identity_api.Identity(core, core.cfg.identity)
    except ConfigError as e:
        raise StartRefused(str(e)) from None


def build_broker(core: Core, envelopes: "jobs_api.Envelopes | None" = None,
                 **kw) -> "jobs_api.BrokerService | None":
    """The broker worker when ``[broker]`` is configured, else None. ``envelopes`` default to the ones ``[signer]``
    builds. Refuses the start (``StartRefused``) with no envelopes (no ``[signer]``), with a manager key file that fails
    its custody checks, with the jobs or devices module behind its head, or with an unusable credential file; the
    reason never carries the key, the credential or their paths."""
    cfg, signer = core.cfg.broker, core.cfg.signer
    try:
        if cfg is None:
            if signer is not None:
                jobs_api.load_manager_key(signer.manager_key_file)  # a bad key file refuses the start all the same
            return None
        behind = [m for m in core.at_head_missing() if m in (jobs_api.MODULE.name, devices_api.MODULE.name)]
        if behind:
            raise StartRefused(f"[broker] needs the {' and '.join(behind)} module(s) at their head")
        def read(fn):
            with core.read(jobs_api.MODULE.file) as c:
                return fn(c)

        def node_key(device: str) -> str | None:
            ident = read(lambda c: devices_api.device_identity(c, device))
            return ident["node_key"] if isinstance(ident, dict) else None

        if envelopes is None and signer is not None:
            envelopes = jobs_api.device_envelopes(signer, read, clock=core.clock)
        writer = core.writers[jobs_api.MODULE.file]
        return jobs_api.BrokerService(cfg, lambda job: writer.call(job, timeout=60), envelopes, node_key=node_key, **kw)
    except ConfigError as e:
        raise StartRefused(str(e)) from None


def build_authority(core: Core) -> "federation_api.HeldSet | None":
    """The held authority set when ``[deployment]`` is configured, checked and, at the first start, signed; None
    without it. Refuses the start (``StartRefused``) on a root key file that fails its custody checks, a manager key
    file that does, or a Deployment, root, revision or member that is not the configured one. The reason never carries
    a key or a path."""
    cfg, signer = core.cfg.deployment, core.cfg.signer
    if cfg is None:
        return None
    try:
        root = federation_api.load_root_key(cfg.root_key_file)
        manager = jobs_api.load_manager_key(signer.manager_key_file)  # type: ignore[union-attr]
    except ConfigError as e:
        raise StartRefused(str(e)) from None
    if federation_api.MODULE.name in core.at_head_missing():
        raise StartRefused("[deployment] needs the federation module at its head")
    now = int(core.clock())
    try:
        return core.writers[federation_api.MODULE.file].call(
            lambda c: federation_api.ensure_first_set(c, root, cfg.deployment_id, manager.public_key,
                                                      signer.authority_revision, now), timeout=60)
    except federation_api.AuthorityRefused as e:
        hint = ""
        if e.code == "root_not_held":
            hint = federation_api.pending_root_hint(core.writers[federation_api.MODULE.file].call(
                lambda c: federation_api.pending_root(c, cfg.root_key_file), timeout=60))
        raise StartRefused(f"[deployment] refused: {e}{hint}") from None


def build_discovery(core: Core) -> "federation_api.Discovery | None":
    """The endpoint-discovery service when ``[endpoints]`` is configured, else None. Refuses the start
    (``StartRefused``) on a root key file that fails its custody checks, an instance key file that does, or any check of
    ``federation.discovery`` (the Deployment id, the root chain, the keys, the limits, the public form). The reason never
    carries a key or a path."""
    cfg, dep = core.cfg.endpoints, core.cfg.deployment
    if cfg is None:
        return None
    if dep is None:
        raise StartRefused("[endpoints] needs [deployment]")
    try:
        root = federation_api.load_root_key(dep.root_key_file)
        return federation_api.load_discovery(cfg, dep.deployment_id, root)
    except (ConfigError, federation_api.DiscoveryRefused) as e:
        raise StartRefused(f"[endpoints] refused: {e}") from None


def create_app(core: Core, *, close_on_shutdown: bool = True,
               monotonic: Callable[[], float] = time.monotonic,
               identity: "identity_api.Identity | None" = None,
               broker: "jobs_api.BrokerService | None" = None,
               enrolments: "devices_api.Enrolments | None" = None,
               discovery: "federation_api.Discovery | None" = None,
               hold_recheck_s: float = jobs_api.HOLD_RECHECK_S) -> Starlette:
    """The app. ``identity`` defaults to the one ``[identity]`` configures (none without it); ``broker`` to the one
    ``[broker]`` configures (none without it; with it, a refused start unless ``[signer]`` is configured too).
    ``enrolments`` (the Deployment's record and this peer's id) serves the enrolment routes beside the identity
    routes; nothing configures one yet, so a core started from its config serves no enrolment. ``discovery`` defaults
    to the one ``[endpoints]`` configures (none without it). ``hold_recheck_s`` is how often an open ``/gateway/ws`` socket's
    token is checked again."""
    if identity is None:
        identity = build_identity(core)
    authority = build_authority(core)
    if discovery is None:
        discovery = build_discovery(core)
    if broker is None:
        broker = build_broker(core)
    interval = core.cfg.health_probe_interval_s
    probe_lock = asyncio.Lock()  # one probe in flight; the requests behind it read its outcome
    last: dict = {"at": None, "ok": False}

    async def probe_ok() -> bool:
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
            return last["ok"]

    async def not_ready() -> list[str]:
        reasons = []
        behind = await run_in_threadpool(core.at_head_missing)
        if behind:
            reasons.append("migrations behind head")
        if not core.integrity_ok:
            reasons.append("integrity check not passed")
        if core.full_queues():
            reasons.append("writer queue full")
        return reasons

    async def healthz(request: Request) -> JSONResponse:
        if not await probe_ok():
            return unavailable()
        return JSONResponse({"status": "ok"}, headers={"Cache-Control": "no-store"})

    async def reader_health(request: Request) -> JSONResponse:
        """reader-core ``getHealth`` (``GET /reader/health``): the service token first (401, nothing else read); 503
        ``core_unavailable`` when the write probe fails, as ``/healthz``; ``degraded`` when the core answers but is not
        ready (``/readyz``'s checks), else ``ok``; with the deployed commit, or null for a local build (Issue #510)."""
        if not identity.service_token_ok(request.headers.get("authorization")):
            return JSONResponse({"code": "service_unauthorized"}, status_code=401, headers={"Cache-Control": "no-store"})
        if not await probe_ok():
            return unavailable()
        status = "degraded" if await not_ready() else "ok"
        return JSONResponse({"status": status, "commit": deployed_commit()}, headers={"Cache-Control": "no-store"})

    async def readyz(request: Request) -> JSONResponse:
        reasons = await not_ready()
        if reasons:
            return JSONResponse({"status": "not_ready", "reasons": reasons}, status_code=503,
                                headers={"Cache-Control": "no-store"})
        return JSONResponse({"status": "ready"}, headers={"Cache-Control": "no-store"})

    async def on_unavailable(request: Request, exc: Exception) -> JSONResponse:
        return unavailable()

    async def prune_events() -> None:
        """Drop event-log rows past their retention, and put agent tokens whose time has passed on the revocation
        feed, once per sweep interval (the identity sweeper's)."""
        while True:
            await asyncio.sleep(identity.sweep_s)
            with contextlib.suppress(Exception):  # a missed round is retried at the next; the routes stay up
                now = int(core.clock())
                await identity.write(lambda c: messaging_api.prune(c, now))
            with contextlib.suppress(Exception):
                now = int(core.clock())
                await identity.write(lambda c: tokens_api.sweep(c, now))

    @contextlib.asynccontextmanager
    async def lifespan(app: Starlette):
        tasks = [asyncio.create_task(identity.sweeper()), asyncio.create_task(prune_events())] \
            if identity is not None else []
        if broker is not None:
            await run_in_threadpool(broker.start)
        try:
            yield
        finally:
            if broker is not None:
                await run_in_threadpool(broker.stop)
            for t in tasks:
                t.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await t
            if close_on_shutdown:
                await run_in_threadpool(core.close)
                print("mecon-core stopped: writers drained, files closed", file=sys.stderr, flush=True)

    routes = [Route("/healthz", healthz, methods=["GET"]), Route("/readyz", readyz, methods=["GET"])]
    if identity is not None:
        cursors = access.Cursors.from_file(identity.cfg.hmac_key_file)
        routes.append(Route("/reader/health", reader_health, methods=["GET"]))
        routes += identity_api.routes(identity)
        routes += devices_api.routes(identity, cursors)
        routes += messaging_api.routes(identity)
        routes += tokens_api.routes(identity)
        routes += coverage_sources_api.routes(identity)
        if enrolments is not None:
            routes += devices_api.enrolment_routes(identity, enrolments)
    if identity is not None:  # always routes: with no discovery configured they answer 404 not_found after the token
        routes += federation_api.discovery_routes(identity.service_token_ok, discovery)
        routes += endpoint_exchange.routes(identity, discovery)
        if discovery is not None:
            identity.stale_check = discovery.stale
    if broker is not None and broker.hold is not None:  # the hold's answers go to the worker, which only [broker] builds
        routes.append(jobs_api.hold_route(core, broker.hold, recheck_s=hold_recheck_s))
    app = Starlette(routes=routes, exception_handlers={CoreUnavailable: on_unavailable}, lifespan=lifespan)
    app.state.core = core
    app.state.identity = identity
    app.state.broker = broker
    app.state.authority = authority
    app.state.discovery = discovery
    return app
