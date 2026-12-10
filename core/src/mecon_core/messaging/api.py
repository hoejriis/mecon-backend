"""The messaging module's public interface: the only part of it another module, or the framework, may import.

``MODULE``: its schema steps (step 1, the event log ``messaging_events``). Nothing serves the log yet.
"""
from __future__ import annotations

from ..migrations import ModuleSpec
from .migrations import STEPS

MODULE = ModuleSpec("messaging", STEPS)
