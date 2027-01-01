"""The service's logging: one JSON object per line on stderr, at a configured level.

    {"ts":1700000000.123,"level":"info","logger":"mecon_core.jobs.broker","msg":"broker b1 attached","broker":"b1"}

``ts``, ``level``, ``logger`` and ``msg`` are on every line; the fields a call passes in ``extra=`` follow under their own
names, and ``exc`` holds a traceback. The level names, the length bound and the refused field names are those of the
connector's, capture's and processing's ``logutil``, so one search reads every service's log. A field whose name looks like
a credential's is written as ``<refused>``: the line is kept, the value is not.

The core, the Reader facade and the coverage service are separate packages, so each has its own copy of this file. The
three copies are identical: change them together.
"""
from __future__ import annotations

import json
import logging
import sys
from typing import TextIO

LEVELS = {"debug": logging.DEBUG, "info": logging.INFO, "warn": logging.WARNING, "error": logging.ERROR}
FORBIDDEN = ("password", "secret", "token", "key", "payload", "cookie")  # as logutil
MAX_VALUE = 200
# What every record carries, and what the formatter or uvicorn adds: not fields of the call.
_STANDARD = frozenset(vars(logging.makeLogRecord({}))) | {"message", "asctime", "taskName", "color_message"}


def _level_name(levelno: int) -> str:
    return next((name for name in ("error", "warn", "info") if levelno >= LEVELS[name]), "debug")


def _value(name: str, value: object) -> object:
    if any(word in name.lower() for word in FORBIDDEN):
        return "<refused>"
    if isinstance(value, (bytes, bytearray)):
        return f"<{len(value)} bytes>"
    if value is None or isinstance(value, (bool, int, float)):
        return value
    text = str(value)
    return text if len(text) <= MAX_VALUE else text[:MAX_VALUE] + "..."


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        line: dict[str, object] = {"ts": round(record.created, 3), "level": _level_name(record.levelno),
                                   "logger": record.name, "msg": record.getMessage()}
        for name, value in vars(record).items():
            if name not in _STANDARD and name not in line:
                line[name] = _value(name, value)
        if record.exc_info:
            line["exc"] = self.formatException(record.exc_info)
        return json.dumps(line, separators=(",", ":"))


def configure(level: str, package: str, *, server_level: str = "info", stream: TextIO | None = None) -> None:
    """Send every log line to stderr as JSON. ``package``'s own loggers write from ``level`` up. Other libraries write from
    ``warn`` up, whatever ``level`` is: an HTTP client's own lines hold whole URLs, and its debug lines hold headers.
    uvicorn, started with ``log_config=None, log_level=None`` so that it leaves this alone, writes from ``server_level`` or
    ``level`` up, whichever is higher. A second call replaces the first."""
    handler = logging.StreamHandler(stream or sys.stderr)
    handler.setFormatter(JsonFormatter())
    root = logging.getLogger()
    for old in [h for h in root.handlers if isinstance(h.formatter, JsonFormatter)]:
        root.removeHandler(old)
    root.addHandler(handler)
    root.setLevel(max(LEVELS[level], logging.WARNING))
    logging.getLogger(package).setLevel(LEVELS[level])
    logging.getLogger("uvicorn").setLevel(max(LEVELS[level], LEVELS[server_level]))
