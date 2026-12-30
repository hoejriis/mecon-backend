"""The diagnostics module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (accepted batches and their records; the audit log of the reads). It depends on the
  identity step.
- ``routes``: the one operation, ``submitDiagnostics``, the core operation the facade calls for a signed-in caller.
- ``admin_routes``: the Instance Admin's two reads of one account, its records and its access lines, each audited.
- ``prune``: drops the batches past the retention (14 days) with their records, in the caller's write transaction.
"""
from __future__ import annotations

from ..migrations import ModuleSpec
from .admin import admin_routes
from .http import routes
from .migrations import STEPS
from .store import RETENTION_S, prune

MODULE = ModuleSpec("diagnostics", STEPS, depends_on=("identity",))

__all__ = ["MODULE", "routes", "admin_routes", "prune", "RETENTION_S"]
