"""Bounded, in-memory rate limits. Internal to the identity module.

Each limit counts events per key in a fixed window. The table holds at most ``max_keys`` keys: when it is full, keys
whose window has passed go first, then the least recently used. A restart resets every count. Nothing is written to
disk, and the table cannot grow without limit.
"""
from __future__ import annotations

import math
import threading
from collections import OrderedDict
from collections.abc import Callable


class RateLimit:
    def __init__(self, limit: int, window_s: float, *, max_keys: int = 10_000,
                 clock: Callable[[], float]) -> None:
        if limit < 1 or window_s <= 0 or max_keys < 1:
            raise ValueError("a rate limit needs a positive limit, window and table size")
        self.limit, self.window_s, self.max_keys, self.clock = limit, window_s, max_keys, clock
        self._keys: OrderedDict[str, list[float]] = OrderedDict()  # key -> [window start, count]
        self._lock = threading.Lock()

    def __len__(self) -> int:
        return len(self._keys)

    def hit(self, key: str) -> int:
        """Count one event for ``key``. Returns 0 when it is within the limit, else the seconds until the window
        ends (at least 1); an event over the limit is not counted."""
        now = self.clock()
        with self._lock:
            entry = self._keys.get(key)
            if entry is None or now - entry[0] >= self.window_s:
                entry = [now, 0]
                self._keys[key] = entry
            self._keys.move_to_end(key)
            if entry[1] >= self.limit:
                return max(1, math.ceil(entry[0] + self.window_s - now))
            entry[1] += 1
            self._trim(now)
            return 0

    def _trim(self, now: float) -> None:
        if len(self._keys) <= self.max_keys:
            return
        for k in [k for k, (start, _) in self._keys.items() if now - start >= self.window_s]:
            del self._keys[k]
        while len(self._keys) > self.max_keys:
            self._keys.popitem(last=False)
