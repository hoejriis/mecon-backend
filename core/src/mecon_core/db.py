"""SQLite connections and transactions (core/README.md, "Storage").

Every connection uses ``journal_mode=WAL``, ``synchronous=FULL``, ``foreign_keys=ON`` and a busy timeout. A write is
one ``BEGIN IMMEDIATE`` ... ``COMMIT`` on one file; no transaction spans two files (WAL gives no atomic commit across
files). Reads use their own connections, opened ``query_only``.

A value that is removed leaves the files too: ``secure_delete`` overwrites the freed bytes of a page with zeros, and a
transaction that removed one asks for the write-ahead log to be emptied after its commit (``empty_wal_after_commit``),
since the log keeps the earlier versions of the pages it holds.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Callable, Iterator
from contextlib import contextmanager

from .errors import StartRefused

DEFAULT_BUSY_TIMEOUT_MS = 5000


class Connection(sqlite3.Connection):
    """A connection that remembers whether the write-ahead log still has to be emptied."""

    empty_wal = False


def connect(path: str, *, busy_timeout_ms: int = DEFAULT_BUSY_TIMEOUT_MS, read_only: bool = False) -> sqlite3.Connection:
    """A connection with the core's settings. ``isolation_level=None``: transactions are always explicit."""
    conn = sqlite3.connect(path, isolation_level=None, check_same_thread=False, factory=Connection)
    try:
        conn.execute(f"PRAGMA busy_timeout={int(busy_timeout_ms)}")
        mode = conn.execute("PRAGMA journal_mode=WAL").fetchone()[0]
        if str(mode).lower() != "wal":
            raise StartRefused(f"{path}: journal_mode is {mode!r}, not WAL")
        conn.execute("PRAGMA synchronous=FULL")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA secure_delete=ON")  # a deleted row is overwritten: an ended custody copy does not linger
        if read_only:
            conn.execute("PRAGMA query_only=ON")
    except BaseException:
        conn.close()
        raise
    return conn


def settings(conn: sqlite3.Connection) -> dict[str, object]:
    """The settings a connection runs with, for tests and the start log."""
    return {
        "journal_mode": conn.execute("PRAGMA journal_mode").fetchone()[0],
        "synchronous": conn.execute("PRAGMA synchronous").fetchone()[0],
        "foreign_keys": conn.execute("PRAGMA foreign_keys").fetchone()[0],
        "busy_timeout": conn.execute("PRAGMA busy_timeout").fetchone()[0],
        "secure_delete": conn.execute("PRAGMA secure_delete").fetchone()[0],
    }


def empty_wal_after_commit(conn: sqlite3.Connection) -> None:
    """Called in a transaction that removed a value which must not stay in the files."""
    if isinstance(conn, Connection):
        conn.empty_wal = True


def _empty_wal(conn: sqlite3.Connection) -> None:
    """Move the write-ahead log into the file and cut it to nothing. It never waits: while a reader still uses the log
    it is left as it is, and the next transaction of the connection tries again. The commit it follows stands
    whatever happens here."""
    if not isinstance(conn, Connection) or not conn.empty_wal:
        return
    wait = conn.execute("PRAGMA busy_timeout").fetchone()[0]
    try:
        conn.execute("PRAGMA busy_timeout=0")
        busy = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0]
        conn.empty_wal = busy != 0
    except sqlite3.Error:
        pass  # still to be done
    finally:
        conn.execute(f"PRAGMA busy_timeout={int(wait)}")


_after: dict[int, list[Callable[[], None]]] = {}  # by connection, only while its transaction is open


def after_commit(conn: sqlite3.Connection, fn: Callable[[], None]) -> None:
    """Call ``fn`` once the transaction ``conn`` is in has committed; never when it rolls back. For a log line that says a
    change was made: written inside the transaction, it would stay when the change does not."""
    _after.setdefault(id(conn), []).append(fn)


@contextmanager
def transaction(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """``BEGIN IMMEDIATE`` ... ``COMMIT``; any exception, the commit's included, rolls back and is raised again."""
    conn.execute("BEGIN IMMEDIATE")
    _after.pop(id(conn), None)
    try:
        yield conn
        conn.execute("COMMIT")
    except BaseException:
        _after.pop(id(conn), None)
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    _empty_wal(conn)
    for fn in _after.pop(id(conn), ()):
        fn()


def statements(sql: str) -> list[str]:
    """Split a script into complete statements (a trigger body's semicolons stay inside its statement)."""
    out: list[str] = []
    buf = ""
    for line in sql.splitlines(keepends=True):
        buf += line
        if sqlite3.complete_statement(buf):
            if buf.strip():
                out.append(buf.strip())
            buf = ""
    if buf.strip():
        raise ValueError(f"incomplete SQL statement: {buf.strip()[:80]!r}")
    return out


def run_script(conn: sqlite3.Connection, sql: str) -> None:
    """Run a script statement by statement inside the caller's transaction (``executescript`` would commit first)."""
    for stmt in statements(sql):
        conn.execute(stmt)
