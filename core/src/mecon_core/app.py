"""The core's HTTP app (core/README.md, "Health" and "Identity"). Every route is internal: never on the Proxy allowlist.

- ``GET /healthz``: the process answers and a write probe commits through every file's writer. The probe runs at most
  once per ``health_probe_interval_s``; a request inside the interval gets the last outcome, so the route costs a
  read. The body is ``{"status": "ok"}``, or 503 ``core_unavailable`` when a probe cannot be written.
- ``GET /readyz``: every module's migrations at head, the start's integrity check passed, and every writer queue
  under its bound. 200 ``{"status": "ready"}``, or 503 with short reasons that name no module and no queue.
- ``GET /version``: the running build (``version.build_info``): service, version, commit and build time.

The rest of the detail (instance id, schema versions) is behind the local operator command ``mecon-core status``, not on
the routes.

With ``[identity]`` configured, reader-core's ``getHealth`` (``GET /reader/health``) answers behind the service token:
``ok`` or ``degraded`` with the build's commit, from the same probe and checks as the two routes above, and 503
``core_unavailable`` when the probe cannot be written.

With ``[identity]`` configured, the identity module's routes are served too (``mecon_core.identity.api.routes``):
session lookup and its revocation feed, and the reader-core session operations, all behind the service token; and
the caller-scoped reader-core operations ``listDevices`` (``devices``) and ``readEvents`` (``messaging``), and the
access-tokens operations ``mintToken``, ``listTokens`` and ``revokeToken`` (``tokens``), and, with
``[coverage_sources]`` configured, the seven native coverage credential operations (``coverage_sources``), with
``[leases]`` configured, the two offline lease operations (``leases``), and the two
native push token operations (``identity.nativepush``) and ``submitDiagnostics`` (``diagnostics``), each declared through
``access.core_operation``. The event log and the diagnostics are pruned to their retention, and expired agent tokens are
put on the revocation feed, once per sweep interval.

With ``[native_push]`` enabled, the content-free APNs sender (``identity.api.PushSender``) runs beside the routes. A key
file that fails its checks refuses the start. Without it, or with ``enabled = false``, nothing is queued or sent.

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
import logging
import os
import threading
import time
from collections.abc import Callable

from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from . import access
from .accesslog import AccessLog
from .config import ConfigError
from .coverage_sources import api as coverage_sources_api
from .observations import api as observations_api
from .operations import api as operations_api
from .custody import api as custody_api
from .devices import api as devices_api
from .diagnostics import api as diagnostics_api
from .fleets import reads as fleet_reads
from .federation import api as federation_api
from . import endpoint_exchange
from . import events
from . import fleet_receivers
from .errors import CoreUnavailable, StartRefused
from .identity import api as identity_api
from .jobs import api as jobs_api
from .leases import api as leases_api
from .logring import Ring
from .messaging import api as messaging_api
from .service import Core, write_probe
from .tokens import api as tokens_api
from .version import build_info, version_route

LOG = logging.getLogger("mecon_core.app")
ACCESS_LOG = logging.getLogger("mecon_core.access")

PROBE_TIMEOUT_S = 5.0
RETRY_AFTER_S = 1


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
        dep = core.cfg.deployment
        authority = None
        if dep is not None and dep.deliver_updates:
            if federation_api.MODULE.name in core.at_head_missing():
                raise StartRefused("deployment.deliver_updates needs the federation module at its head")
            authority = jobs_api.AuthorityDelivery(signer.authority_revision)  # type: ignore[union-attr]
        return jobs_api.BrokerService(cfg, lambda job: writer.call(job, timeout=60), envelopes, node_key=node_key,
                                      authority=authority, **kw)
    except ConfigError as e:
        raise StartRefused(str(e)) from None


BROKER_RETRY_S = 300  # how often the pending removals of broker logins are retried; MECON_BROKER_RETRY_S overrides


def broker_retry_s() -> float:
    try:
        return max(0.05, float(os.environ.get("MECON_BROKER_RETRY_S") or BROKER_RETRY_S))
    except ValueError:
        return float(BROKER_RETRY_S)


def build_broker_admin(core: Core, transport: "devices_api.BrokerAdminTransport | None" = None, *,
                       client_id: str | None = None) -> "devices_api.DynsecAdmin | None":
    """The broker administration port when ``[broker_admin]`` is configured, else None (the core administers no
    broker). It writes only when ``writer = true`` is set there: one Backend writes at a time. ``transport`` defaults
    to the paho one for the configured broker; only a test replaces it. ``client_id`` is that transport's MQTT client
    id (the login unless given): a process beside the serving core passes its own, or the broker takes the session over
    and cuts the service's request."""
    cfg = core.cfg.broker_admin
    if cfg is None:
        return None
    if transport is None:
        transport = devices_api.PahoTransport(cfg.url, cfg.login, cfg.credential_file, cfg.ca_file, client_id=client_id)
    return devices_api.DynsecAdmin(transport, writer=cfg.writer)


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


def build_enrolments(core: Core, held: "federation_api.HeldSet | None") -> "devices_api.Enrolments | None":
    """The enrolment operations when ``[enrolment]`` is configured, else None: this peer's id and the Deployment's
    record built from the held authority set (``[deployment]``) and the configured broker part. Refuses the start
    (``StartRefused``) when there is no held set. Nothing here carries a key or a path."""
    cfg = core.cfg.enrolment
    if cfg is None:
        return None
    if held is None:
        raise StartRefused("[enrolment] needs [deployment]")
    return devices_api.Enrolments(cfg.peer_id, federation_api.provisioning_record(
        held, deployment_name=cfg.deployment_name, broker=cfg.broker))


def build_device_jobs(core: Core, enrolments: "devices_api.Enrolments | None" = None) -> "jobs_api.DeviceJobs | None":
    """The device-management job operations when ``[device_jobs]`` is configured, else None (their routes answer 404).
    With enrolment served too, an enrolment's job is read, listed and cancelled beside them."""
    cfg = core.cfg.device_jobs
    return None if cfg is None else jobs_api.DeviceJobs(cfg.peer_id, enrolments=enrolments)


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
        with core.read(federation_api.MODULE.file) as c:
            row = federation_api.deployment_row(c)
            links = federation_api.root_links(c)
        given = row["genesis_public_key"] if row is not None and row["id_given"] else None
        return federation_api.load_discovery(cfg, dep.deployment_id, root, given_genesis_hex=given,
                                             links=links)
    except (ConfigError, federation_api.DiscoveryRefused) as e:
        raise StartRefused(f"[endpoints] refused: {e}") from None


def build_native_push(core: Core, identity: "identity_api.Identity | None") -> "identity_api.PushSender | None":
    """The native push sender when ``[native_push]`` is enabled, else None; either way the switch is written where a push
    is queued. Refuses the start (``StartRefused``) on a key file that fails its checks, or the identity module behind its
    head; the reason never carries a key, an id or a path."""
    cfg = core.cfg.native_push
    if identity is None:
        return None
    if identity_api.MODULE.name in core.at_head_missing():
        if cfg is not None:
            raise StartRefused("[native_push] needs the identity module at its head")
        return None
    try:
        key = identity_api.load_apns_key(cfg) if cfg is not None else None
    except ConfigError as e:
        raise StartRefused(str(e)) from None
    core.writers[identity_api.MODULE.file].call(
        lambda c: identity_api.set_native_push_switch(c, cfg is not None), timeout=60)
    if cfg is None:
        return None
    return identity_api.PushSender(identity, identity_api.ApnsClient(key, core.clock), cfg.app_ids)


def build_custody(core: Core) -> "custody_api.Custody | None":
    """This peer's identity custody when ``[custody]`` is configured, else None. Refuses the start (``StartRefused``)
    on an instance key file that fails its custody checks, or the custody module behind its head; the reason never
    carries a key or a path."""
    if core.cfg.custody is None:
        return None
    if custody_api.MODULE.name in core.at_head_missing():
        raise StartRefused("[custody] needs the custody module at its head")
    try:
        return custody_api.load(core.cfg)
    except ConfigError as e:
        raise StartRefused(str(e)) from None


def build_leases(core: Core) -> "leases_api.Leases | None":
    """The offline leases when ``[leases]`` is configured, else None. Refuses the start (``StartRefused``) with the
    leases module behind its head, never for the key file: a core that cannot sign leases still serves the rest."""
    cfg = core.cfg.leases
    if cfg is None:
        return None
    if leases_api.MODULE.name in core.at_head_missing():
        raise StartRefused("[leases] needs the leases module at its head")
    now = int(core.clock())
    return core.writers[leases_api.MODULE.file].call(
        lambda c: leases_api.load(c, cfg.signing_key_file, now), timeout=60)


def create_app(core: Core, *, close_on_shutdown: bool = True,
               monotonic: Callable[[], float] = time.monotonic,
               identity: "identity_api.Identity | None" = None,
               broker: "jobs_api.BrokerService | None" = None,
               enrolments: "devices_api.Enrolments | None" = None,
               device_password: "Callable[[str, str], str] | None" = None,
               device_jobs: "jobs_api.DeviceJobs | None" = None,
               discovery: "federation_api.Discovery | None" = None,
               custody: "custody_api.Custody | None" = None,
               sends: "messaging_api.SendPorts | None" = None,
               push_sender: "identity_api.PushSender | None" = None,
               ring: Ring | None = None,
               hold_recheck_s: float = jobs_api.HOLD_RECHECK_S) -> Starlette:
    """The app. ``identity`` defaults to the one ``[identity]`` configures (none without it); ``broker`` to the one
    ``[broker]`` configures (none without it; with it, a refused start unless ``[signer]`` is configured too).
    ``enrolments`` (the Deployment's record and this peer's id) serves the enrolment routes beside the identity
    routes; it defaults to the one ``[enrolment]`` configures (none without it: the routes answer 404). ``device_jobs`` serves
    the device-management job operations (preview, apply, read, list and cancel) beside them; it defaults to the one
    ``[device_jobs]`` configures (none without it: the two reads are served alone). ``discovery`` defaults
    to the one ``[endpoints]`` configures (none without it). With ``[broker_admin]`` configured, a completed enrolment
    has its broker login and role created through the broker administration port (``device_password(device_uid,
    node_key)`` supplies the login's password; the port writes only on the core that holds ``writer = true``). ``custody`` defaults to the one ``[custody]`` configures (none without it): the export acceptance and the custody status routes.
    ``sends`` (the directory and packet ports) serves createSendAttempt and getSendAttempt; nothing configures it yet,
    so without it the two paths answer 404.
    ``push_sender`` defaults to the one ``[native_push]`` configures (none without it, or switched off).
    ``ring`` is the process's log ring: with it, the core serves its last log events (``events``).
    ``hold_recheck_s`` is how often an open ``/gateway/ws`` socket's
    token is checked again."""
    if identity is None:
        identity = build_identity(core)
    authority = build_authority(core)
    if enrolments is None:
        enrolments = build_enrolments(core, authority)
    if device_jobs is None:
        device_jobs = build_device_jobs(core, enrolments)
    if discovery is None:
        discovery = build_discovery(core)
    if broker is None:
        broker = build_broker(core)
    if enrolments is not None and enrolments.broker_enrolment is None:
        admin = build_broker_admin(core)
        if admin is not None:
            if device_password is None:
                raise StartRefused("[broker_admin] with enrolment needs the enrolment path's device password source")
            enrolments.broker_enrolment = devices_api.DeviceEnrolment(admin, device_password)
    if custody is None:
        custody = build_custody(core)
    if push_sender is None:
        push_sender = build_native_push(core, identity)
    if identity is not None and identity.leases is None:
        identity.leases = build_leases(core)
    interval = core.cfg.health_probe_interval_s
    build = build_info()
    probe_lock = asyncio.Lock()  # one probe in flight; the requests behind it read its outcome
    last: dict = {"at": None, "ok": False}

    async def writes_ok() -> bool:
        """The last write probe's outcome; a new probe at most once per interval."""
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

    async def healthz(request: Request) -> JSONResponse:
        if not await writes_ok():
            return unavailable()
        return JSONResponse({"status": "ok"}, headers={"Cache-Control": "no-store"})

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

    async def readyz(request: Request) -> JSONResponse:
        reasons = await not_ready()
        if reasons:
            return JSONResponse({"status": "not_ready", "reasons": reasons}, status_code=503,
                                headers={"Cache-Control": "no-store"})
        return JSONResponse({"status": "ready"}, headers={"Cache-Control": "no-store"})

    async def reader_health(request: Request) -> JSONResponse:
        """reader-core's ``getHealth``. It takes no caller, so it is not a ``core_operation``."""
        if not identity.service_token_ok(request.headers.get("authorization")):
            return JSONResponse(access.SERVICE_UNAUTHORIZED, status_code=401, headers={"Cache-Control": "no-store"})
        if not await writes_ok():
            return unavailable()
        status = "degraded" if await not_ready() else "ok"
        return JSONResponse({"status": status, "commit": build["commit"]}, headers={"Cache-Control": "no-store"})

    async def on_unavailable(request: Request, exc: Exception) -> JSONResponse:
        return unavailable()

    async def prune_events() -> None:
        """Drop event-log rows and diagnostics past their retention, and put agent tokens whose time has passed on the revocation
        feed, once per sweep interval (the identity sweeper's)."""
        while True:
            await asyncio.sleep(identity.sweep_s)
            with contextlib.suppress(Exception):  # a missed round is retried at the next; the routes stay up
                now = int(core.clock())
                await identity.write(lambda c: messaging_api.prune(c, now))
            with contextlib.suppress(Exception):
                now = int(core.clock())
                await identity.write(lambda c: tokens_api.sweep(c, now))
            with contextlib.suppress(Exception):
                now = int(core.clock())
                await identity.write(lambda c: diagnostics_api.prune(c, now))

    stop_removals = threading.Event()  # set at shutdown: a running retry round ends after its current row

    async def retry_broker_removals() -> None:
        """Remove the broker logins of revoked or removed devices that are still pending: right after the start's
        sweep, then every ``broker_retry_s``; only on the core with ``writer = true``. A failed round is logged and
        the next one runs. A round stops at the first unreachable broker and when the core shuts down, so a stop
        waits for at most one broker request."""
        hook = enrolments.broker_enrolment
        while True:
            try:
                now = int(core.clock())

                loop = asyncio.get_running_loop()

                def attempt():
                    return devices_api.broker_remove_pending_logins(
                        lambda fn: asyncio.run_coroutine_threadsafe(identity.read(fn), loop).result(),
                        lambda fn: asyncio.run_coroutine_threadsafe(identity.write(fn), loop).result(),
                        hook, now, "broker retry", stop=stop_removals.is_set)
                out = await run_in_threadpool(attempt)
                if out["removed"] or out["pending"]:
                    LOG.info("broker login removal: %d removed, %d pending", out["removed"], out["pending"],
                             extra={"removed": out["removed"], "pending": out["pending"]})
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - a failed round never stops the next
                LOG.error("broker login removal failed", exc_info=True)
            await asyncio.sleep(broker_retry_s())

    retirements: set[asyncio.Task] = set()  # held until they end: the loop keeps only a weak reference to a task

    async def retire_broker_login(device_id: str, actor: str) -> None:
        """One removal attempt for a device whose credentials ended. A broker that is down leaves the login
        ``removal_pending`` for the periodic retry; so does a core that is not the writer, for the one that is."""
        now, loop = int(core.clock()), asyncio.get_running_loop()
        try:
            state = await run_in_threadpool(
                devices_api.broker_retire_login,
                lambda fn: asyncio.run_coroutine_threadsafe(identity.read(fn), loop).result(),
                lambda fn: asyncio.run_coroutine_threadsafe(identity.write(fn), loop).result(),
                enrolments.broker_enrolment, device_id, now, actor)
            LOG.info("broker login of %s: %s", device_id, state)
        except devices_api.DevicesRefused as e:
            LOG.warning("broker login of %s stays removal_pending: %s", device_id, e)
        except Exception:  # noqa: BLE001 - the change has committed; the login stays pending
            LOG.error("broker login of %s: removal failed", device_id, exc_info=True)

    def device_ended(device_id: str, actor: str) -> None:
        """A removal, a revocation or a report of loss has committed: its broker login goes now, not at the next
        retry. The answer does not wait for the broker."""
        if enrolments is not None and enrolments.broker_enrolment is not None:
            task = asyncio.create_task(retire_broker_login(device_id, actor))
            retirements.add(task)
            task.add_done_callback(retirements.discard)

    @contextlib.asynccontextmanager
    async def lifespan(app: Starlette):
        tasks = [asyncio.create_task(identity.sweeper()), asyncio.create_task(prune_events())] \
            if identity is not None else []
        if push_sender is not None:
            tasks.append(asyncio.create_task(push_sender.run()))
        if broker is not None:
            await run_in_threadpool(broker.start)
        if identity is not None and enrolments is not None and enrolments.broker_enrolment is not None:
            try:  # counts only: a device without a broker login is repaired by ``broker ensure-client``
                missing = await identity.read(devices_api.devices_without_broker_login)
                LOG.info("broker sweep: %d enrolled device(s) without a broker login", len(missing),
                         extra={"devices": len(missing)})
            except Exception:  # noqa: BLE001 - the sweep never stops the start
                LOG.error("broker sweep failed", exc_info=True)
            admin = getattr(enrolments.broker_enrolment, "admin", None)
            if admin is None or admin.writer:  # the port refuses every delete on a non-writer: no task there
                tasks.append(asyncio.create_task(retry_broker_removals()))
        try:
            yield
        finally:
            stop_removals.set()
            if broker is not None:
                await run_in_threadpool(broker.stop)
            for t in [*tasks, *retirements]:
                t.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await t
            if close_on_shutdown:
                await run_in_threadpool(core.close)
                LOG.info("mecon-core stopped: writers drained, files closed")

    routes = [Route("/healthz", healthz, methods=["GET"]), Route("/readyz", readyz, methods=["GET"]),
              version_route(build)]
    if identity is not None:
        routes.append(Route("/reader/health", reader_health, methods=["GET"]))
        cursors = access.Cursors.from_file(identity.cfg.hmac_key_file)
        routes += identity_api.routes(identity)
        routes += devices_api.routes(identity, cursors)
        routes += devices_api.read_routes(identity)
        routes += devices_api.offer_routes(identity)
        routes += messaging_api.routes(identity)
        routes += messaging_api.history_routes(identity, cursors)
        routes += messaging_api.directory_routes(identity)
        if sends is not None:
            routes += messaging_api.send_routes(identity, sends)
        routes += tokens_api.routes(identity)
        routes += coverage_sources_api.routes(identity)
        routes += observations_api.routes(identity)
        routes += operations_api.routes(identity)
        routes += identity_api.native_push_routes(identity)
        routes += leases_api.routes(identity)
        routes += diagnostics_api.routes(identity)
        routes += fleet_reads.read_routes(identity, enrolment=enrolments is not None)
        if enrolments is not None:
            routes += devices_api.enrolment_routes(identity, enrolments)
        if device_jobs is not None:
            routes += jobs_api.dm_routes(identity, device_jobs, device_ended)
        else:  # the reads alone, over what is stored
            routes += jobs_api.job_read_routes(identity, jobs_api.DeviceJobs(
                enrolments.peer_id if enrolments is not None else core.instance["instance_id"], enrolments,
                read_only=True))
        routes += jobs_api.broker_status_routes(identity, broker)
        if custody is not None:
            routes += custody_api.routes(identity, custody)
        if ring is not None:
            routes.append(events.route(identity, ring))
    if identity is not None:  # always routes: with no discovery configured they answer 404 not_found after the token
        routes += federation_api.discovery_routes(identity.service_token_ok, discovery)
        routes += endpoint_exchange.routes(identity, discovery)
        if discovery is not None:
            identity.stale_check = discovery.stale
    if core.cfg.fleet_receivers is not None:  # the public map feed's question, behind its own token
        try:
            token = fleet_receivers.read_token(
                core.cfg.fleet_receivers, other_tokens=(identity.service_token,) if identity is not None else ())
        except ConfigError as e:
            raise StartRefused(f"[fleet_receivers]: {e}") from None
        routes.append(fleet_receivers.route(core, core.cfg.fleet_receivers, token))
    if broker is not None and broker.hold is not None:  # the hold's answers go to the worker, which only [broker] builds
        routes.append(jobs_api.hold_route(core, broker.hold, recheck_s=hold_recheck_s))
    app = Starlette(routes=routes, exception_handlers={CoreUnavailable: on_unavailable}, lifespan=lifespan)
    app.middleware_stack = AccessLog(app.build_middleware_stack(), ACCESS_LOG, quiet=("/healthz", "/readyz"))
    app.state.core = core
    app.state.identity = identity
    app.state.broker = broker
    app.state.authority = authority
    app.state.discovery = discovery
    app.state.custody = custody
    app.state.push_sender = push_sender
    return app
