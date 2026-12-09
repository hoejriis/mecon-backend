"""Per-module schema migrations (core/README.md, "Migrations").

Each module declares numbered steps 1..n, each with an ``up`` and a ``down`` script. A step that is applied is
recorded in its file's ``schema_migrations`` table with the module, the version, the step's checksum and the time.
Each step runs in its own transaction, so a step is applied (and recorded) whole or not at all.

``verify`` refuses a database whose applied steps this code cannot vouch for:
- an applied step's checksum differs from the code's (the step was edited after it ran);
- the database is newer than the code: a step above the code's head, or a module the code does not know;
- the applied versions of a module are not 1..k with no gap.
"""
from __future__ import annotations

import hashlib
import sqlite3
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field

from .db import run_script, statements, transaction
from .errors import StartRefused

DEFAULT_FILE = "core"

FRAMEWORK_SCHEMA = """
CREATE TABLE IF NOT EXISTS schema_migrations (
    module     TEXT    NOT NULL,
    version    INTEGER NOT NULL,
    checksum   TEXT    NOT NULL,
    applied_at INTEGER NOT NULL,
    PRIMARY KEY (module, version)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS write_probe (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    at INTEGER NOT NULL
);
"""


class MigrationRefused(StartRefused):
    """The database's migration state does not match this code; nothing is started or changed."""


@dataclass(frozen=True)
class Step:
    version: int
    up: str
    down: str

    @property
    def checksum(self) -> str:
        """sha256 over the version and both scripts: editing either after the step ran is caught."""
        text = f"{self.version}\n--up--\n{self.up.strip()}\n--down--\n{self.down.strip()}\n"
        return hashlib.sha256(text.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class ModuleSpec:
    """A module's migrations and the file they live in (``<data_dir>/<file>.sqlite3``)."""
    name: str
    steps: tuple[Step, ...] = ()
    file: str = DEFAULT_FILE
    _by_version: dict[int, Step] = field(init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        versions = [s.version for s in self.steps]
        if versions != list(range(1, len(versions) + 1)):
            raise ValueError(f"module {self.name}: steps must be numbered 1..n in order, got {versions}")
        for s in self.steps:
            statements(s.up), statements(s.down)  # a malformed script fails at import, not mid-migration
        object.__setattr__(self, "_by_version", {s.version: s for s in self.steps})

    @property
    def head(self) -> int:
        return len(self.steps)

    def step(self, version: int) -> Step:
        return self._by_version[version]


def ensure_framework(conn: sqlite3.Connection) -> None:
    """The framework's own tables, in every file. Idempotent."""
    with transaction(conn):
        run_script(conn, FRAMEWORK_SCHEMA)


def _has_table(conn: sqlite3.Connection, name: str) -> bool:
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def applied(conn: sqlite3.Connection) -> dict[str, list[tuple[int, str]]]:
    """``module -> [(version, checksum), ...]`` in version order; empty for a file with no framework tables yet."""
    if not _has_table(conn, "schema_migrations"):
        return {}
    out: dict[str, list[tuple[int, str]]] = {}
    for module, version, checksum in conn.execute(
            "SELECT module, version, checksum FROM schema_migrations ORDER BY module, version"):
        out.setdefault(module, []).append((version, checksum))
    return out


def current(conn: sqlite3.Connection, module: str) -> int:
    return len(applied(conn).get(module, []))


def verify(conn: sqlite3.Connection, specs: Iterable[ModuleSpec], file: str = DEFAULT_FILE) -> None:
    """Raise ``MigrationRefused`` unless every applied step in this file is one this code has, unchanged."""
    known = {s.name: s for s in specs}
    for module, rows in applied(conn).items():
        spec = known.get(module)
        if spec is None:
            raise MigrationRefused(
                f"{file}: the database is newer than this code: it has steps of module {module!r}, "
                f"which this code does not have in this file")
        for version, checksum in rows:
            if version > spec.head:
                raise MigrationRefused(
                    f"{file}: the database is newer than this code: {module} step {version} is applied, "
                    f"this code's head is {spec.head}")
            if checksum != spec.step(version).checksum:
                raise MigrationRefused(
                    f"{file}: applied step {module} {version} has changed since it ran "
                    f"(recorded checksum {checksum[:12]}, code {spec.step(version).checksum[:12]})")
        versions = [v for v, _ in rows]
        if versions != list(range(1, len(versions) + 1)):
            raise MigrationRefused(f"{file}: module {module} has a gap in its applied steps: {versions}")


def pending(conn: sqlite3.Connection, spec: ModuleSpec) -> int:
    return spec.head - current(conn, spec.name)


def up(conn: sqlite3.Connection, spec: ModuleSpec, to: int | None = None,
       clock: Callable[[], int] = lambda: int(time.time())) -> list[int]:
    """Apply steps above the current version up to ``to`` (the head by default). Returns the versions applied."""
    cur = current(conn, spec.name)
    target = spec.head if to is None else to
    if not cur <= target <= spec.head:
        raise ValueError(f"{spec.name}: cannot go up from {cur} to {target} (head {spec.head})")
    done = []
    for version in range(cur + 1, target + 1):
        step = spec.step(version)
        with transaction(conn):
            run_script(conn, step.up)
            conn.execute("INSERT INTO schema_migrations (module, version, checksum, applied_at) VALUES (?,?,?,?)",
                         (spec.name, version, step.checksum, clock()))
        done.append(version)
    return done


def down(conn: sqlite3.Connection, spec: ModuleSpec, to: int) -> list[int]:
    """Undo steps above ``to``, highest first. Returns the versions undone."""
    cur = current(conn, spec.name)
    if not 0 <= to <= cur:
        raise ValueError(f"{spec.name}: cannot go down from {cur} to {to}")
    done = []
    for version in range(cur, to, -1):
        step = spec.step(version)
        with transaction(conn):
            run_script(conn, step.down)
            conn.execute("DELETE FROM schema_migrations WHERE module=? AND version=?", (spec.name, version))
        done.append(version)
    return done
