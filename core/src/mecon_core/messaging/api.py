"""The messaging module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (step 1, the event log ``messaging_events``).
- ``routes``: reader-core ``readEvents``, served from the log and filtered by the caller's scope when it is read.
- ``append``: one event in the caller's write transaction (another module's producer, such as a device's status).
- ``prune``: drop the rows older than the retention (7 days), never the newest one.
"""
from __future__ import annotations

from ..migrations import ModuleSpec
from .http import routes
from .migrations import STEPS
from .store import RETENTION_S, append, prune

MODULE = ModuleSpec("messaging", STEPS)

__all__ = ["MODULE", "routes", "append", "prune", "RETENTION_S"]
