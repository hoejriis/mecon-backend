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
"""
from __future__ import annotations

from ..migrations import ModuleSpec
from .catalogue import CATALOGUE
from .dispatcher import Dispatcher, Sent
from .migrations import STEPS
from .ports import Authority, Clock, Reach, Signer, wall_clock
from .routes import ROUTE_DEFAULTS, RouteSettings
from .store import DEFAULTS, ERRORS, STATES, TERMINAL, TRANSITIONS, Answer, JobStore, Settings

MODULE = ModuleSpec("jobs", STEPS)

__all__ = ["MODULE", "JobStore", "Answer", "Settings", "DEFAULTS", "Authority", "Clock", "Signer", "wall_clock",
           "CATALOGUE", "ERRORS", "STATES", "TERMINAL", "TRANSITIONS", "Dispatcher", "Sent", "Reach",
           "RouteSettings", "ROUTE_DEFAULTS"]
