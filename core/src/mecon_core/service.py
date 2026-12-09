"""The core's start sequence, its writers and the operations on its files (core/README.md).

A start, in order:
1. Take the data directory's lock: one process at a time serves or migrates it.
2. For every database file: ``quick_check`` and ``foreign_key_check``; then the migration guard (an applied step
   changed, or a database newer than the code). Any failure refuses the start and says why; nothing is written.
3. Pending migrations are applied (``migrate_on_start``), after an online backup of any file that already holds
   applied steps. With ``migrate_on_start = false`` the core starts behind its head and ``/readyz`` says so.
4. One writer per file starts, and the operations module's instance record is created if there is none.
"""
from __future__ import annotations

import fcntl
import os
import sqlite3
import time
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager

from . import backup as B
from . import migrations as M
from .config import Config
from .db import connect
from .errors import StartRefused
from .integrity import full_check, start_check
from .operations import api as operations
from .registry import MODULES
from .writer import Writer

LOCK_NAME = "core.lock"


def _by_file(modules: Iterable[M.ModuleSpec]) -> dict[str, list[M.ModuleSpec]]:
    out: dict[str, list[M.ModuleSpec]] = {M.DEFAULT_FILE: []}
    for m in modules:
        out.setdefault(m.file, []).append(m)
    return out


class DataDirLock:
    """An exclusive ``flock`` on ``<data_dir>/core.lock``, held while serving or migrating."""

    def __init__(self, data_dir: str) -> None:
        self.path = os.path.join(data_dir, LOCK_NAME)
        self._fd: int | None = None

    def acquire(self) -> None:
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.close(fd)
            raise StartRefused(f"another mecon-core process is using {os.path.dirname(self.path)}") from None
        self._fd = fd

    def release(self) -> None:
        if self._fd is not None:
            os.close(self._fd)  # closing the descriptor drops the lock
            self._fd = None


class Core:
    def __init__(self, cfg: Config, modules: Iterable[M.ModuleSpec] = MODULES,
                 clock: Callable[[], float] = time.time) -> None:
        self.cfg = cfg
        self.modules = tuple(modules)
        self.clock = clock
        self.files = _by_file(self.modules)
        self.writers: dict[str, Writer] = {}
        self.integrity_ok = False
        self.instance: dict | None = None
        self.last_backup: str | None = None
        self.lock = DataDirLock(cfg.data_dir)

    def path(self, file: str) -> str:
        return os.path.join(self.cfg.data_dir, f"{file}.sqlite3")

    def _connect(self, file: str, read_only: bool = False) -> sqlite3.Connection:
        return connect(self.path(file), busy_timeout_ms=self.cfg.busy_timeout_ms, read_only=read_only)

    @contextmanager
    def read(self, file: str = M.DEFAULT_FILE) -> Iterator[sqlite3.Connection]:
        """A read connection of its own (``query_only``), closed afterwards."""
        conn = self._connect(file, read_only=True)
        try:
            yield conn
        finally:
            conn.close()

    # -- start and stop ------------------------------------------------------------------------------------------------

    def open(self) -> "Core":
        os.makedirs(self.cfg.data_dir, mode=0o700, exist_ok=True)
        self.lock.acquire()
        try:
            self.check_start()
            if self.cfg.migrate_on_start:
                self.migrate_up()
            self.integrity_ok = True
            for file in self.files:
                w = Writer(file, self.path(file), bound=self.cfg.writer_queue,
                           busy_timeout_ms=self.cfg.busy_timeout_ms)
                w.start()
                self.writers[file] = w
            if self._operations_applied():  # behind its head (migrate_on_start = false) there is no table yet
                self.instance = self.writers[operations.MODULE.file].call(
                    lambda c: operations.ensure_instance(c, int(self.clock())), timeout=60)
        except BaseException:
            self.close()
            raise
        return self

    def _operations_applied(self) -> bool:
        with self.read(operations.MODULE.file) as conn:
            return M.current(conn, operations.MODULE.name) >= 1

    def close(self) -> None:
        for w in self.writers.values():
            w.stop()
        self.writers.clear()
        self.lock.release()

    def check_start(self) -> None:
        """Integrity, then the migration guard, for every file; then the framework's tables. Raises ``StartRefused``."""
        for file, specs in self.files.items():
            conn = self._connect(file)
            try:
                try:
                    problems = start_check(conn)
                except sqlite3.DatabaseError as e:
                    problems = [str(e)]
                if problems:
                    raise StartRefused(f"{file}: the integrity check failed at start: {'; '.join(problems[:5])}")
                M.verify(conn, specs, file)
                M.ensure_framework(conn)
            finally:
                conn.close()

    # -- migrations ----------------------------------------------------------------------------------------------------

    def _holds_applied_steps(self) -> bool:
        for file in self.files:
            if os.path.exists(self.path(file)):
                with self.read(file) as conn:
                    if M.applied(conn):
                        return True
        return False

    def _backup_first(self) -> None:
        """An online backup before a migration, unless no file holds an applied step yet (nothing to lose)."""
        if self._holds_applied_steps():
            self.last_backup = B.backup({f: self.path(f) for f in self.files}, self.cfg.backup_dir,
                                        busy_timeout_ms=self.cfg.busy_timeout_ms, clock=self.clock,
                                        label="pre-migrate")

    def migrate_up(self, module: str | None = None, to: int | None = None) -> dict[str, list[int]]:
        targets = [self.module(module)] if module else list(self.modules)
        if to is not None and module is None:
            raise ValueError("--to needs --module: each module has its own versions")
        todo = []
        for spec in targets:
            with self.read(spec.file) as conn:
                if (to if to is not None else spec.head) > M.current(conn, spec.name):
                    todo.append(spec)
        done: dict[str, list[int]] = {}
        if not todo:
            return done
        self._backup_first()
        for spec in todo:
            conn = self._connect(spec.file)
            try:
                done[spec.name] = M.up(conn, spec, to, clock=lambda: int(self.clock()))
            finally:
                conn.close()
        return done

    def migrate_down(self, module: str, to: int | None = None) -> dict[str, list[int]]:
        spec = self.module(module)
        with self.read(spec.file) as conn:
            cur = M.current(conn, spec.name)
        target = max(cur - 1, 0) if to is None else to
        if target >= cur:
            if target > cur:
                raise ValueError(f"{module} is at {cur}; down cannot go to {target}")
            return {}
        self._backup_first()
        conn = self._connect(spec.file)
        try:
            return {spec.name: M.down(conn, spec, target)}
        finally:
            conn.close()

    def module(self, name: str) -> M.ModuleSpec:
        for m in self.modules:
            if m.name == name:
                return m
        raise ValueError(f"no module {name!r}; the modules are {', '.join(m.name for m in self.modules)}")

    # -- state ---------------------------------------------------------------------------------------------------------

    def schema_versions(self) -> dict[str, int]:
        out = {}
        for file, specs in self.files.items():
            with self.read(file) as conn:
                for s in specs:
                    out[s.name] = M.current(conn, s.name)
        return out

    def at_head_missing(self) -> list[str]:
        """Modules whose applied version is below the code's head."""
        versions = self.schema_versions()
        return [m.name for m in self.modules if versions.get(m.name, 0) < m.head]

    def full_queues(self) -> list[str]:
        return [name for name, w in self.writers.items() if w.depth() >= w.bound]

    def full_check(self) -> dict[str, list[str]]:
        """``integrity_check`` and ``foreign_key_check`` of every existing file, plus the migration guard."""
        out: dict[str, list[str]] = {}
        for file, specs in self.files.items():
            if not os.path.exists(self.path(file)):
                continue
            with self.read(file) as conn:
                try:
                    problems = full_check(conn)
                except sqlite3.DatabaseError as e:
                    problems = [str(e)]
                if not problems:
                    try:
                        M.verify(conn, specs, file)
                    except M.MigrationRefused as e:
                        problems = [str(e)]
            out[file] = problems
        return out

    def backup(self, out_dir: str) -> str:
        return B.backup({f: self.path(f) for f in self.files}, out_dir,
                        busy_timeout_ms=self.cfg.busy_timeout_ms, clock=self.clock)


def write_probe(now: int) -> Callable[[sqlite3.Connection], None]:
    def job(conn: sqlite3.Connection) -> None:
        conn.execute("INSERT INTO write_probe (id, at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET at = excluded.at",
                     (now,))
    return job
