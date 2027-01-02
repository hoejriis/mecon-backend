"""The jobs module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (jobs, attempts, controls, events, per-device job numbers and counters, and the
  triggers that hold the transition table, a terminal job's finality, an attempt's fixed bytes and the increasing job
  numbers).
- ``JobStore``: the store over one connection, with the clock, the authority check and the signer as ports
  (``Clock``, ``Authority``, ``Signer``). Opening it is a boot: every earlier lease is void.
- ``Answer``: what an operation answered, the deliveries it committed and, for a read, the creator's view.
- ``Settings`` and ``DEFAULTS``: the lease, re-delivery, status-read, abandon and time-to-live intervals.
- ``Dispatcher``: contracts/device-dispatch/v1 over the same connection: requests with their dispatch facts, the
  route choice per delivery (``direct``, ``reader_bridge``, ``lora_relay``), relay answers, device results and the
  origin profile of a multi-gateway send. The world facts a route needs come through the ``Reach`` port.
- ``RouteSettings`` and ``ROUTE_DEFAULTS``: the deadline per route kind and a gateway's hourly relay budget.

Given a ``Reach`` port, the ``JobStore`` routes its own attempts and controls by the same rules: ``Answer.deliveries``
then name the route and the delivery each handover went out on.

- ``open_store`` and ``open_dispatcher``: the store and the dispatcher as the running core builds them, with the
  ``Authority`` and ``Reach`` ports read from the devices module (``device_ports``) on the same connection, so every
  check is the database's state at that moment. ``BACKEND`` is the caller id of the Backend's own jobs.
- ``submit``: one job created in the caller's write transaction, without opening a store (the send routes).
- ``BrokerService``: the ``direct`` route's broker transport and the worker that delivers due jobs through it
  (``[broker]`` in the config; ``broker``, ``worker``, ``mqtt``, ``service``). It needs ``Envelopes`` (the ``Signer``,
  a ``Verifier`` of device signatures and the ``DeviceIds`` on the topics). The ``DeviceIds`` and ``Verifier`` read
  the devices module (``DeviceTopicIds``, ``DeviceVerifier``: the id and the node key each device proved at its
  enrolment). ``BrokerTransport`` and ``BrokerWorker`` are its parts.
- ``DeviceSigner``: the ``Signer`` with this manager's Ed25519 key (``[signer]``; the firmware's authority contract,
  section 3.3), refusing with ``SignerRefused``; ``ManagerKey``, ``load_manager_key`` (the key file's custody checks),
  ``generate_key_file`` (the operator command ``signer keygen``); and ``device_envelopes``,
  the three ``Envelopes`` ports as the running core builds them from ``[signer]``. Without ``[signer]`` a core with
  ``[broker]`` refuses to start.
- ``JobStore.create_backend_job``: the Backend's own job of an op with no job number and no manager signature
  (``deployment.authority_update`` and ``deployment.get``, device-dispatch/v1 section 1.1), made from a builder of the
  request text; no route calls it. ``UPDATE_OP`` and ``RECORD_OP`` name the ops.
- ``AuthorityDelivery``: what makes those jobs, run by the broker worker when ``[deployment] deliver_updates`` is on: it
  reads what each device holds and updates the ones behind.
- ``DeviceJobs`` and ``dm_routes``: the device-management operations that make and manage jobs over the store
  (contracts/device-management/v1: ``previewOperation``, ``applyPreview``, ``getJob``, ``listJobs`` and ``cancelJob``),
  served when the app is given a ``DeviceJobs`` (``dm``, ``dm_http``). Only ``device.reboot`` is carried.
- ``job_read_routes``: ``getJob`` and ``listJobs`` alone, which every core serves over a read-only ``DeviceJobs``.
- ``broker_status_routes``: ``getBrokerStatus``, what this core's broker sessions say (``broker_status``).
"""
from __future__ import annotations

from ..migrations import ModuleSpec
from .catalogue import CATALOGUE
from .device_ports import BACKEND, DeviceAuthority, DeviceReach, DeviceTopicIds, DeviceVerifier
from .dispatch import RECORD_OP, UPDATE_OP
from .dispatcher import Dispatcher, Sent
from .migrations import STEPS
from .authority_delivery import AuthorityDelivery
from .broker import BrokerTransport, LinkDown
from .dm import DeviceJobs
from .broker_status import broker_status_routes
from .dm_http import dm_routes, job_read_routes
from .ports import Authority, Clock, DeviceIds, Envelopes, Reach, Signer, Verifier, wall_clock
from .service import BrokerService, device_envelopes
from .signer import DeviceSigner, ManagerKey, SignerRefused, KeyGenerationFailed, generate_key_file, load_manager_key
from .worker import WORKER_SETTINGS, BrokerWorker
from .hold import HoldTransport
from .holdsocket import HOLD_RECHECK_S, route as hold_route
from .routes import ROUTE_DEFAULTS, RouteSettings
from .store import DEFAULTS, ERRORS, STATES, TERMINAL, TRANSITIONS, Answer, JobStore, Settings, create_job

MODULE = ModuleSpec("jobs", STEPS)


def open_store(conn, *, signer: Signer, clock: Clock = wall_clock, settings: Settings = DEFAULTS,
               routes: RouteSettings = ROUTE_DEFAULTS, shuffle=None) -> JobStore:
    """The job store over ``conn`` (the core's file, which holds the devices tables), its authority and its routes
    asked of the devices module. Opening it is a boot (``JobStore``)."""
    return JobStore(conn, clock=clock, authority=DeviceAuthority(conn, clock), signer=signer, settings=settings,
                    reach=DeviceReach(conn, clock, shuffle), routes=routes)


def submit(conn, caller: str, body: object, idempotency_key: str, *, clock: Clock) -> Answer:
    """``create`` for a producer beside the worker, in the caller's transaction, with the devices module's authority."""
    return create_job(conn, caller, body, idempotency_key, clock=clock, authority=DeviceAuthority(conn, clock))


def open_dispatcher(conn, *, signer: Signer, clock: Clock = wall_clock, routes: RouteSettings = ROUTE_DEFAULTS,
                    shuffle=None) -> Dispatcher:
    """The dispatcher over ``conn``, its route facts asked of the devices module."""
    return Dispatcher(conn, clock=clock, reach=DeviceReach(conn, clock, shuffle), signer=signer, settings=routes)

__all__ = ["HoldTransport", "HOLD_RECHECK_S", "hold_route", "MODULE", "JobStore", "Answer", "Settings", "DEFAULTS", "Authority", "Clock", "Signer", "wall_clock",
           "CATALOGUE", "ERRORS", "STATES", "TERMINAL", "TRANSITIONS", "Dispatcher", "Sent", "Reach",
           "RouteSettings", "ROUTE_DEFAULTS", "open_store", "open_dispatcher", "BACKEND", "BrokerService",
           "BrokerTransport", "BrokerWorker", "LinkDown", "WORKER_SETTINGS", "Envelopes", "Verifier", "DeviceIds",
           "DeviceTopicIds", "DeviceVerifier", "DeviceSigner", "ManagerKey", "SignerRefused", "generate_key_file",
           "load_manager_key", "KeyGenerationFailed", "device_envelopes", "DeviceJobs", "dm_routes", "UPDATE_OP", "submit",
           "job_read_routes", "broker_status_routes", "RECORD_OP", "AuthorityDelivery"]
