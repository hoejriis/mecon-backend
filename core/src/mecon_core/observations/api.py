"""The observations module's public interface: the only part of it another module, or the framework, may import.

The foundation exposes only the module's descriptor; its operations come with its domain slice.
"""
from __future__ import annotations

from ..migrations import ModuleSpec
from .migrations import STEPS

MODULE = ModuleSpec("observations", STEPS)
