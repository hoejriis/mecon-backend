"""The operations module's public interface: the only part of it another module, or the framework, may import."""
from __future__ import annotations

import sqlite3

from ..migrations import ModuleSpec
from . import store
from .migrations import STEPS

MODULE = ModuleSpec("operations", STEPS)


def ensure_instance(conn: sqlite3.Connection, now: int) -> dict:
    """Run as a writer job: the instance record, created at the first start and never changed after."""
    return store.ensure(conn, now)


def read_instance(conn: sqlite3.Connection) -> dict | None:
    """The instance record (``instance_id``, ``created_at``), or None before the first start."""
    return store.read(conn)
