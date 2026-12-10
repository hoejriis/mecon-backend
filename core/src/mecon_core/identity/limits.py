"""Bounded, in-memory rate limits. Internal to the identity module.

Each limit counts events per key in a fixed window. The table holds at most ``max_keys`` keys. When a new key finds
it full, keys whose window has passed are dropped; if it is still full, the new key is refused as over its limit
(fail closed), so a flood of new keys can never push out, and so reset, the counts of keys still in their window. A
restart resets every count. Nothing is written to disk, and the table cannot grow without limit.

A client address is counted as itself for IPv4 and as its /64 for IPv6 (``client_key``): one host usually holds a
whole /64.
"""
from __future__ import annotations

import ipaddress
import math
import threading
from collections import OrderedDict
from collections.abc import Callable


def client_key(address: str) -> str:
    """The rate-limit key of a client address: an IPv4 address (or an IPv4-mapped IPv6 one) as itself, an IPv6
    address as its /64."""
    try:
        a = ipaddress.ip_address(address)
    except ValueError:
        return address
    if isinstance(a, ipaddress.IPv6Address):
        if a.ipv4_mapped is not None:
            return str(a.ipv4_mapped)
        return str(ipaddress.IPv6Network((a, 64), strict=False))
    return str(a)


class RateLimit:
    def __init__(self, limit: int, window_s: float, *, max_keys: int = 10_000,
                 clock: Callable[[], float]) -> None:
        if limit < 1 or window_s <= 0 or max_keys < 1:
            raise ValueError("a rate limit needs a positive limit, window and table size")
        self.limit, self.window_s, self.max_keys, self.clock = limit, window_s, max_keys, clock
        self._keys: OrderedDict[str, list[float]] = OrderedDict()  # key -> [window start, count]
        self._lock = threading.Lock()
        self.refused_full = 0  # new keys refused because the table was full

    def __len__(self) -> int:
        return len(self._keys)

    def hit(self, key: str) -> int:
        """Count one event for ``key``. Returns 0 when it is within the limit, else the seconds until it may try
        again (at least 1); an event over the limit is not counted."""
        now = self.clock()
        with self._lock:
            entry = self._keys.get(key)
            if entry is None:
                if len(self._keys) >= self.max_keys:
                    self._drop_passed(now)
                if len(self._keys) >= self.max_keys:
                    self.refused_full += 1
                    oldest = next(iter(self._keys.values()))
                    return max(1, math.ceil(oldest[0] + self.window_s - now))
                entry = [now, 0]
                self._keys[key] = entry
            elif now - entry[0] >= self.window_s:
                entry[0], entry[1] = now, 0
            self._keys.move_to_end(key)
            if entry[1] >= self.limit:
                return max(1, math.ceil(entry[0] + self.window_s - now))
            entry[1] += 1
            return 0

    def _drop_passed(self, now: float) -> None:
        for k in [k for k, (start, _) in self._keys.items() if now - start >= self.window_s]:
            del self._keys[k]


class MinuteLimit:
    """Per key, a limit given with each event, counted by clock minute (``floor(now / 60)``): the limit of an agent
    token (contracts/access-tokens/v1). An event over the limit is not counted and answers the seconds to the next
    minute. Bounded and fail closed like ``RateLimit``: a new key that finds the table full of keys counted in this
    minute is refused."""

    def __init__(self, *, max_keys: int = 10_000) -> None:
        if max_keys < 1:
            raise ValueError("a rate limit needs a positive table size")
        self.max_keys = max_keys
        self._keys: dict[str, list[int]] = {}  # key -> [minute, count]
        self._lock = threading.Lock()

    def __len__(self) -> int:
        return len(self._keys)

    def hit(self, key: str, limit: int, now: int) -> int:
        minute, wait = now // 60, 60 - now % 60
        with self._lock:
            entry = self._keys.get(key)
            if entry is None:
                if len(self._keys) >= self.max_keys:
                    for k in [k for k, (m, _) in self._keys.items() if m != minute]:
                        del self._keys[k]
                if len(self._keys) >= self.max_keys:
                    return wait
                entry = self._keys[key] = [minute, 0]
            elif entry[0] != minute:
                entry[0], entry[1] = minute, 0
            if entry[1] >= limit:
                return wait
            entry[1] += 1
            return 0
