"""The last log events of this process, kept in memory for an operator to read (``GET /api/admin/v1/events``).

A ``Ring`` is a logging handler on the package's own logger. It keeps the newest ``size`` events from info up, in the shape
of the log line (``jsonlog``): the time, level, logger, message and the call's fields, with the same field names refused.
Three things differ, because this copy leaves the host:

- a traceback is not kept, only the exception's class (``exc_type``): its text can quote the data that broke;
- a message is cut to ``MAX_MSG`` characters and an event keeps at most ``MAX_FIELDS`` fields, so the ring's size is bounded;
- a library's lines (an HTTP client, the web server) are not kept at all: they can hold whole URLs.

**Times.** Each event's ``ts`` is later than every ``ts`` kept or answered before it, in whole microseconds. ``read`` says
the time its answer is complete ``through``: no event read later is at or before it, so reading on from there misses none.

The ring starts empty with the process and is lost with it. The core and the Reader facade are separate packages, so each has
its own copy of this file. The two copies are identical: change them together.
"""
from __future__ import annotations

import logging
import math
import time
from collections import deque
from collections.abc import Callable

from .jsonlog import _STANDARD, _level_name, _value

DEFAULT_SIZE = 2000
MAX_SIZE = 20_000
MAX_MSG = 500
MAX_FIELDS = 20
US = 1_000_000
ACCESS = ".access"  # how the name of the logger of the access lines ends


def to_us(seconds: float) -> int:
    return round(seconds * US)


def _plain(value: object) -> object:
    """As it can be sent: one value JSON or UTF-8 cannot carry would otherwise fail every answer that holds its event."""
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    return value.encode("utf-8", "replace").decode("utf-8") if isinstance(value, str) else value


def entry_of(record: logging.LogRecord) -> dict[str, object]:
    msg = _plain(record.getMessage())
    fields: dict[str, object] = {}
    for name, value in vars(record).items():
        if name not in _STANDARD and len(fields) < MAX_FIELDS:
            fields[_plain(name[:64])] = _plain(_value(name, value))
    if record.exc_info and record.exc_info[0] is not None:
        fields["exc_type"] = record.exc_info[0].__name__
    return {"level": _level_name(record.levelno), "logger": record.name,
            "msg": msg if len(msg) <= MAX_MSG else msg[:MAX_MSG] + "...", "fields": fields}


class Ring(logging.Handler):
    def __init__(self, size: int = DEFAULT_SIZE, *, clock: Callable[[], float] = time.time) -> None:
        super().__init__(logging.INFO)
        self._clock = clock
        self._events: deque[tuple[int, dict[str, object]]] = deque(maxlen=size)
        self._last = to_us(clock())
        self.started_us = self._last
        self._held_from = self._last

    def emit(self, record: logging.LogRecord) -> None:  # ``handle`` holds the handler's lock around this
        try:
            entry = entry_of(record)
        except Exception:  # noqa: BLE001 - a call whose arguments do not fit its text: the log line reports it
            return
        self._last = max(to_us(record.created), self._last + 1)
        if len(self._events) == self._events.maxlen:
            self._held_from = self._events[0][0] + 1  # the oldest goes: what is held starts after it
        self._events.append((self._last, entry))

    def read(self, *, since_us: int = 0, device: str | None = None, request_id: str | None = None,
             account: str | None = None, limit: int = 200) -> dict[str, object]:
        """The oldest ``limit`` events after ``since_us`` that match, oldest first; the time the answer is complete
        ``through``; when the ring ``started_at`` and the time from which it still holds every event (``held_from``).
        With ``account``, only the access lines (``accesslog``) of that account's requests match."""
        self.acquire()
        try:
            self._last = max(self._last, to_us(self._clock()))  # a later event is after this answer
            through, held_from, kept = self._last, self._held_from, list(self._events)
        finally:
            self.release()
        out: list[dict[str, object]] = []
        for ts, e in kept:
            fields = e["fields"]
            if ts <= since_us or device is not None and fields.get("device") != device \
                    or request_id is not None and fields.get("request_id") != request_id \
                    or account is not None and not (e["logger"].endswith(ACCESS) and fields.get("account") == account):
                continue
            if len(out) == limit:
                through = to_us(out[-1]["ts"])  # type: ignore[arg-type]
                break
            out.append({"ts": ts / US, **e})
        return {"started_at": self.started_us / US, "held_from": held_from / US, "through": through / US, "events": out}


def attach(package: str, size: int = DEFAULT_SIZE) -> Ring:
    """A new ring on ``package``'s logger, in place of an earlier one. It keeps what that logger writes: with the log level
    set above info, nothing below that level reaches it."""
    logger = logging.getLogger(package)
    for old in [h for h in logger.handlers if isinstance(h, Ring)]:
        logger.removeHandler(old)
    ring = Ring(size)
    logger.addHandler(ring)
    return ring
