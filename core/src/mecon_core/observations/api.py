"""The observations module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (the public observation sources and their registration keys; the module's audit log).
- ``routes``: the admin-api ``listSources``, ``createSource`` and ``runAction`` (``source.pause``, ``source.resume``), core operations the facade calls for a signed-in
  Instance Admin (``sources.read`` and ``sources.write`` in ``mecon_core.access``).
"""
from __future__ import annotations

from ..migrations import ModuleSpec
from .http import routes
from .migrations import STEPS

MODULE = ModuleSpec("observations", STEPS)

__all__ = ["MODULE", "routes"]
