"""One writer per database file, behind a bounded queue (core/README.md, "Storage").

The writer owns the file's only write connection and runs on its own thread. Each job is a function of that
connection and runs inside one ``BEGIN IMMEDIATE`` ... ``COMMIT``; its result (or exception) comes back through a
future only after the commit (or rollback) has returned. A job is taken in the order it was queued.

The queue is bounded. When it is full, ``submit`` raises ``CoreUnavailable`` at once and nothing of the job is done:
the caller answers 503 ``core_unavailable``, retryable. A writer that has stopped refuses the same way.
"""
from __future__ import annotations

import asyncio
import queue
import sqlite3
import threading
from collections.abc import Callable
from concurrent.futures import Future
from typing import Any, TypeVar

from .db import connect, transaction
from .errors import CoreUnavailable

T = TypeVar("T")
_STOP = object()


class Writer:
    def __init__(self, name: str, path: str, *, bound: int, busy_timeout_ms: int) -> None:
        if bound < 1:
            raise ValueError("a writer queue holds at least one job")
        self.name, self.path, self.bound = name, path, bound
        self._busy_timeout_ms = busy_timeout_ms
        self._queue: queue.Queue = queue.Queue(maxsize=bound)
        self._lock = threading.Lock()
        self._stopping = False
        self._thread: threading.Thread | None = None
        self._conn: sqlite3.Connection | None = None

    # -- life ----------------------------------------------------------------------------------------------------------

    def start(self) -> None:
        self._conn = connect(self.path, busy_timeout_ms=self._busy_timeout_ms)
        self._thread = threading.Thread(target=self._loop, name=f"writer-{self.name}", daemon=True)
        self._thread.start()

    def stop(self, timeout: float = 30.0) -> None:
        """Refuse new jobs, finish the queued ones, then close the connection."""
        with self._lock:
            if self._stopping:
                return
            self._stopping = True
        if self._thread is not None:
            self._queue.put(_STOP)  # behind every queued job; blocks only while the queue drains
            self._thread.join(timeout)
        if self._conn is not None:
            self._conn.close()
            self._conn = None

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive() and not self._stopping

    def depth(self) -> int:
        """Jobs waiting (not counting the one being written)."""
        return self._queue.qsize()

    # -- jobs ----------------------------------------------------------------------------------------------------------

    def submit(self, job: Callable[[sqlite3.Connection], T]) -> Future:
        fut: Future = Future()
        with self._lock:
            if self._stopping or self._thread is None:
                raise CoreUnavailable(f"the {self.name} writer is not running")
            try:
                self._queue.put_nowait((job, fut))
            except queue.Full:
                raise CoreUnavailable(f"the {self.name} writer queue is full ({self.bound})") from None
        return fut

    def call(self, job: Callable[[sqlite3.Connection], T], timeout: float | None = None) -> T:
        return self.submit(job).result(timeout)

    async def run(self, job: Callable[[sqlite3.Connection], T]) -> T:
        return await asyncio.wrap_future(self.submit(job))

    def _loop(self) -> None:
        conn = self._conn
        assert conn is not None
        while True:
            item: Any = self._queue.get()
            if item is _STOP:
                return
            job, fut = item
            if not fut.set_running_or_notify_cancel():
                continue
            try:
                with transaction(conn):
                    result = job(conn)
            except BaseException as e:  # the job's own error, or the commit's; either way it rolled back
                fut.set_exception(e)
            else:
                fut.set_result(result)
