"""Scheduled store work (README section 7.7, ADR-025): finishing unfinished follow-ups, forgetting old guards,
deleting expired day files, and compacting a log that is mostly dead.

One pass runs in this order (0 is only with a Backend that retires sources, ``retirements``: the sources it has retired
are retired in the store, so their records go):

0. ``retirements``, when given.
1. ``finish_pending``: a follow-up that failed with a database error (not a crash) is tried again, so a deletion is
   never late by more than one interval. A group commit also tries them first whenever any is unfinished.
2. ``prune``: tombstones and retirements kept for retention plus 30 days are forgotten. Every copy of a record stored
   before its tombstone is already past retention then, so a resend is refused as ``expired``.
3. ``expire_files``: day files whose records are all past retention go, once no live guard's event is in them.
   Pruning first lets a file whose only reason to stay was a just-forgotten guard go in the same pass.
4. Compaction, only when the log holds at least ``COMPACT_MIN_EVENTS`` events and more than ``COMPACT_DEAD_SHARE`` of
   them would not be sent. It starts a new epoch, which sends every peer back to the start, so it is kept rare.

All of it runs on the event loop's thread, like every group write, so a pass never interleaves with a write or a
catch-up read.
"""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from dataclasses import dataclass, field

from . import params as P
from .store import Store

log = logging.getLogger(__name__)


@dataclass
class Maintenance:
    store: Store
    interval_s: float = P.MAINTENANCE_INTERVAL_S
    compact_min_events: int = P.COMPACT_MIN_EVENTS
    compact_dead_share: float = P.COMPACT_DEAD_SHARE
    retirements: Callable[[Store], int] | None = None  # sources the Backend retired, applied to the store each pass
    passes: int = 0
    failed_passes: int = 0
    last: dict = field(default_factory=dict)

    def should_compact(self) -> bool:
        events = self.store.event_count()
        if events < self.compact_min_events:
            return False
        return events - self.store.live_count() > self.compact_dead_share * events

    def run_once(self) -> dict:
        s = self.store
        retired = self.retirements(s) if self.retirements is not None else 0
        unfinished = s.finish_pending()
        s.prune()
        expired = s.expire_files()
        compacted = False
        if self.should_compact():
            with s.transaction() as tx:
                tx.compact()
            compacted = True
        self.passes += 1
        self.last = {"unfinished": unfinished, "expired_days": expired, "compacted": compacted}
        if self.retirements is not None:
            self.last["retired"] = retired
        return self.last

    async def run(self) -> None:
        """Runs a pass every ``interval_s`` until cancelled. A pass that fails, for any reason, is logged and counted,
        and the next one runs on schedule: the schedule carries the deletion retries, so it never ends on an error."""
        while True:
            await asyncio.sleep(self.interval_s)
            try:
                self.run_once()
            except Exception as e:  # never only database errors: any escape would end the task silently
                self.failed_passes += 1
                log.warning("coverage maintenance pass failed (%s): %s", type(e).__name__, e)
