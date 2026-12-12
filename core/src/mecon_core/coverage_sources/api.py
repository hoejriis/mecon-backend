"""The coverage sources module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (sources, credentials, consent records, idempotency keys, the view the coverage service
  reads, and the trigger that retires an account's sources when it is disabled). It depends on the identity step.
- ``routes``: the seven operations of the Reader API's "Native coverage credentials", the core operations the facade
  calls for a signed-in caller (``coverage_sources.read`` and ``coverage_sources.write`` in ``mecon_core.access``).
- ``retire_account``: withdraws consent with deletion, revokes every credential and retires every source of an account,
  in the caller's write transaction. Disabling an account does the same by trigger; the code that deletes an account
  calls this (the core has none yet).
- ``AUTHORITY_VIEW``: the module's public SQL, ``coverage_sources_v_authority``, which the coverage service reads.
"""
from __future__ import annotations

from ..migrations import ModuleSpec
from .http import routes
from .migrations import STEPS
from .store import retire_account

MODULE = ModuleSpec("coverage_sources", STEPS, depends_on=("identity",))
AUTHORITY_VIEW = "coverage_sources_v_authority"

__all__ = ["MODULE", "routes", "retire_account", "AUTHORITY_VIEW"]
