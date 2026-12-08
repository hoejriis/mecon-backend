"""MECON Reader API facade: serves contracts/reader-api/v1 over a session-lookup port and a core port.

The facade's names are imported on first use, so `python -m mecon_reader_backend.public_map` (the anonymous public
map feed, a separate process) never loads the facade's session, cookie or credential code.
"""
from __future__ import annotations

import importlib
from typing import Any

_LAZY = {"FacadeConfig": ".app", "create_app": ".app", "HttpReaderCore": ".http_core",
         "HttpSessionLookup": ".http_lookup"}

__all__ = ["FacadeConfig", "HttpReaderCore", "HttpSessionLookup", "create_app"]


def __getattr__(name: str) -> Any:
    module = _LAZY.get(name)
    if module is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    value = getattr(importlib.import_module(module, __name__), name)
    globals()[name] = value
    return value


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(__all__))
