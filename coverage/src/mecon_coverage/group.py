"""Group commit (README section 4.1, ADR-025): uploads that arrive close together share one durable write.

A request joins the open group once its items are judged. One writer takes the whole group into one
``BEGIN IMMEDIATE`` ... ``COMMIT`` and stores each request's records in the order the requests joined, so when two of
them carry one identifier the first to join is ``accepted`` and the later one ``duplicate``. Every request's answer
waits for that commit to return. If the write fails, every request in the group gets ``StorageUnavailable`` (503) and
nothing of any of them is stored.

A write starts as soon as the writer is free, or after at most ``linger_s`` (never over 1 second) when a linger is
set; at once when the group holds ``max_items`` items. While a write runs, new requests form the next group. All
database work runs on the event loop's thread, on the store's one connection, so a write never interleaves with a
catch-up read.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field

from .store import StorageUnavailable, Store

MAX_LINGER_S = 1.0
MAX_GROUP_ITEMS = 5000


@dataclass
class _Joined:
    records: list[dict]
    future: asyncio.Future


@dataclass
class GroupCommitter:
    store: Store
    linger_s: float = 0.0
    max_items: int = MAX_GROUP_ITEMS
    groups_written: int = 0
    _queue: list[_Joined] = field(default_factory=list)
    _queued_items: int = 0
    _writer: asyncio.Task | None = None
    _full: asyncio.Event | None = None
    _loop: asyncio.AbstractEventLoop | None = None
    _in_write: list[_Joined] = field(default_factory=list)

    def __post_init__(self) -> None:
        if not 0 <= self.linger_s <= MAX_LINGER_S:
            raise ValueError(f"linger_s must be 0 to {MAX_LINGER_S} s")
        if self.max_items < 1:
            raise ValueError("max_items must be at least 1")

    async def submit(self, records: list[dict]) -> list[str]:
        """Joins the open group and waits for its commit. Returns one outcome per record, in order: ``accepted``,
        ``duplicate`` or a store rejection. Raises ``StorageUnavailable`` if the group's write failed."""
        loop = asyncio.get_running_loop()
        if self._loop is not loop:  # first use, or a new event loop: nothing of the old one carries over
            self._loop, self._full, self._writer = loop, asyncio.Event(), None
        joined = _Joined(records, loop.create_future())
        self._queue.append(joined)
        self._queued_items += len(records)
        if self._queued_items >= self.max_items:
            self._full.set()
        if self._writer is None or self._writer.done():
            self._writer = loop.create_task(self._run())
        return await joined.future

    async def _run(self) -> None:
        try:
            await self._drain()
        except BaseException as e:  # the writer itself failed: no queued request is left waiting for ever
            stranded = self._in_write + self._queue
            self._in_write, self._queue, self._queued_items = [], [], 0
            for j in stranded:
                if not j.future.done():
                    j.future.set_exception(StorageUnavailable(f"group writer stopped: {e!r}"))
            if not isinstance(e, Exception):
                raise

    async def _drain(self) -> None:
        loop = asyncio.get_running_loop()
        while self._queue:
            if self.linger_s and self._queued_items < self.max_items:
                deadline = loop.time() + self.linger_s
                self._full.clear()
                try:
                    await asyncio.wait_for(self._full.wait(), timeout=max(0.0, deadline - loop.time()))
                except asyncio.TimeoutError:
                    pass
            group, n = [], 0
            while self._queue and (not group or n + len(self._queue[0].records) <= self.max_items):
                j = self._queue.pop(0)
                group.append(j)
                n += len(j.records)
            self._queued_items -= n
            if self._queued_items < self.max_items:
                self._full.clear()
            self._in_write = group
            self._write(group)
            self._in_write = []
            await asyncio.sleep(0)  # let requests that arrived during the write join the next group

    def _write(self, group: list[_Joined]) -> None:
        try:
            with self.store.transaction() as tx:
                outcomes = [[tx.store(r) for r in j.records] for j in group]
        except StorageUnavailable as e:
            for j in group:
                if not j.future.done():
                    j.future.set_exception(StorageUnavailable(str(e)))
            return
        except BaseException as e:  # a defect: no request in the group is answered as stored
            for j in group:
                if not j.future.done():
                    j.future.set_exception(e)
            return
        # the commit has returned: only now is any request in the group answered
        self.groups_written += 1
        for j, o in zip(group, outcomes):
            if not j.future.done():
                j.future.set_result(o)
