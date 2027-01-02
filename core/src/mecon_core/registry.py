"""The twelve modules, in a fixed order (core/README.md, "Modules"). The framework reaches each only through its ``api``."""
from __future__ import annotations

from .coverage_sources import api as coverage_sources
from .custody import api as custody
from .devices import api as devices
from .diagnostics import api as diagnostics
from .federation import api as federation
from .identity import api as identity
from .jobs import api as jobs
from .leases import api as leases
from .messaging import api as messaging
from .migrations import ModuleSpec
from .observations import api as observations
from .operations import api as operations
from .tokens import api as tokens

MODULE_NAMES = ("messaging", "identity", "devices", "observations", "federation", "operations", "tokens", "jobs",
                "coverage_sources", "custody", "leases", "diagnostics")

MODULES: tuple[ModuleSpec, ...] = (
    messaging.MODULE, identity.MODULE, devices.MODULE, observations.MODULE, federation.MODULE, operations.MODULE,
    tokens.MODULE, jobs.MODULE, coverage_sources.MODULE, custody.MODULE,
    leases.MODULE,
    diagnostics.MODULE,
)

assert tuple(m.name for m in MODULES) == MODULE_NAMES
