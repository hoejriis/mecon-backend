"""The core's own failures."""
from __future__ import annotations


class CoreUnavailable(Exception):
    """The core cannot take this work now (a writer queue is full, or the writer has stopped). Nothing of it was
    done; the caller may try again. Answered 503 ``core_unavailable`` with ``retryable: true``."""


class StartRefused(Exception):
    """The core refuses to start (or a command refuses to run). The message says why."""
