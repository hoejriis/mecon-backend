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
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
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
    """One migration step. ``rebuild``: the step rebuilds a table (SQLite's table rebuild: a new table, the rows copied,
    the old one dropped, the new one renamed). The runner then turns ``foreign_keys`` off and ``legacy_alter_table`` on
    before the step's transaction (neither can change inside one; the second keeps the rename from re-checking other
    tables' triggers that name the dropped table), refuses the step when ``foreign_key_check`` finds any row, and turns
    both back after the commit or rollback."""
    version: int
    up: str
    down: str
    rebuild: bool = False

    @property
    def checksum(self) -> str:
        """sha256 over the version and both scripts (and the rebuild mark, when set): editing either after the step
        ran is caught."""
        text = f"{self.version}\n--up--\n{self.up.strip()}\n--down--\n{self.down.strip()}\n"
        if self.rebuild:
            text += "--rebuild--\n"
        return hashlib.sha256(text.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class ModuleSpec:
    """A module's migrations and the file they live in (``<data_dir>/<file>.sqlite3``).

    ``depends_on`` names the modules whose tables this module's steps use (a foreign key, a trigger on their table, a
    view over it). A module goes up only once each of them is above step 0, and each of them goes down to step 0
    only once this module is at step 0. ``check`` is an optional consistency check that ``mecon-core check`` runs on
    the module's file once the module is above step 0; it returns a list of problems.
    """
    name: str
    steps: tuple[Step, ...] = ()
    file: str = DEFAULT_FILE
    depends_on: tuple[str, ...] = ()
    check: Callable[[sqlite3.Connection], list[str]] | None = field(default=None, compare=False)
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


def dependencies_missing(conn: sqlite3.Connection, spec: ModuleSpec) -> list[str]:
    """The modules ``spec`` depends on that are at step 0 in this file: ``spec`` cannot go up past 0 before them."""
    return [d for d in spec.depends_on if current(conn, d) == 0]


def dependents_above_zero(conn: sqlite3.Connection, specs: Iterable[ModuleSpec], name: str) -> list[str]:
    """The modules that depend on ``name`` and are above step 0: ``name`` cannot go down to 0 under them (their
    triggers, keys and views sit on its tables)."""
    return [s.name for s in specs if name in s.depends_on and current(conn, s.name) > 0]


def pending(conn: sqlite3.Connection, spec: ModuleSpec) -> int:
    return spec.head - current(conn, spec.name)


@contextmanager
def _rebuilding(conn: sqlite3.Connection, step: Step, module: str) -> Iterator[None]:
    """For a ``rebuild`` step: foreign keys off and ``legacy_alter_table`` on around its transaction, both checked to
    have taken, and both restored afterwards whatever happened."""
    if not step.rebuild:
        yield
        return
    if conn.in_transaction:
        raise MigrationRefused(f"{module} step {step.version} rebuilds a table and cannot run inside a transaction")
    conn.execute("PRAGMA foreign_keys=OFF")
    conn.execute("PRAGMA legacy_alter_table=ON")
    try:
        if conn.execute("PRAGMA foreign_keys").fetchone()[0] != 0 \
                or conn.execute("PRAGMA legacy_alter_table").fetchone()[0] != 1:
            raise MigrationRefused(f"{module} step {step.version}: foreign keys could not be turned off for a rebuild")
        yield
    finally:
        conn.execute("PRAGMA legacy_alter_table=OFF")
        conn.execute("PRAGMA foreign_keys=ON")


def _check_keys(conn: sqlite3.Connection, step: Step, module: str) -> None:
    """Inside a ``rebuild`` step's transaction: any row ``foreign_key_check`` reports refuses the step (rolled back)."""
    if step.rebuild and conn.execute("PRAGMA foreign_key_check").fetchone() is not None:
        raise MigrationRefused(f"{module} step {step.version}: a rebuilt table breaks a foreign key; nothing changed")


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
        with _rebuilding(conn, step, spec.name), transaction(conn):
            run_script(conn, step.up)
            _check_keys(conn, step, spec.name)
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
        with _rebuilding(conn, step, spec.name), transaction(conn):
            run_script(conn, step.down)
            _check_keys(conn, step, spec.name)
            conn.execute("DELETE FROM schema_migrations WHERE module=? AND version=?", (spec.name, version))
        done.append(version)
    return done
