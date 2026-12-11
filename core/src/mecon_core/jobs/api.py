"""The jobs module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (jobs, attempts, controls, events, per-device job numbers and counters, and the
  triggers that hold the transition table, a terminal job's finality, an attempt's fixed bytes and the increasing job
  numbers).
- ``JobStore``: the store over one connection, with the clock, the authority check and the signer as ports
  (``Clock``, ``Authority``, ``Signer``). Opening it is a boot: every earlier lease is void.
- ``Answer``: what an operation answered, the deliveries it committed and, for a read, the creator's view.
- ``Settings`` and ``DEFAULTS``: the lease, re-delivery, status-read, abandon and time-to-live intervals.

Device dispatch (delivery over the broker, gateways) is not built here yet; ``Answer.deliveries`` is what a
dispatcher hands to a transport.
"""
from __future__ import annotations

from ..migrations import ModuleSpec
from .catalogue import CATALOGUE
from .migrations import STEPS
from .ports import Authority, Clock, Signer, wall_clock
from .store import DEFAULTS, ERRORS, STATES, TERMINAL, TRANSITIONS, Answer, JobStore, Settings

MODULE = ModuleSpec("jobs", STEPS)

__all__ = ["MODULE", "JobStore", "Answer", "Settings", "DEFAULTS", "Authority", "Clock", "Signer", "wall_clock",
           "CATALOGUE", "ERRORS", "STATES", "TERMINAL", "TRANSITIONS"]
