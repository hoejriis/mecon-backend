"""The request id and the access line of every HTTP request.

``AccessLog`` wraps the whole application, so it covers every answer: a refusal, a 404, a 500, a stream.

- The request id is the request's ``X-Request-Id`` when there is exactly one and it is a UUID, byte for byte, else a UUID
  made here. The response carries it, ``request.state.request_id`` holds it, and ``outgoing()`` gives it to a call made on
  the request's behalf. It is the client's choice, so it is not unique: log it and search for it, never key a record on it.
- The access line is written when the answer ends (a stream's when the stream does): ``method``, ``route`` (the route's
  template, null when none matched), ``status`` (null when no answer was started), ``duration_ms``, ``account``
  (``request.state.account``, null when unknown) and ``request_id``. The path, the query string, the other headers and the
  bodies are never in it: a path can hold an id, a query a search text, a header a credential.

The core and the Reader facade are separate packages, so each has its own copy of this file. The copies are identical:
change them together.
"""
from __future__ import annotations

import logging
import re
import time
import uuid
from contextvars import ContextVar

HEADER = "X-Request-Id"
_NAME = HEADER.lower().encode()
_UUID = re.compile(rb"[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
_current: ContextVar[str | None] = ContextVar("request_id", default=None)


def _request_id(headers) -> str:
    sent = [value for name, value in headers if name.lower() == _NAME]
    if len(sent) == 1 and _UUID.fullmatch(sent[0]):
        return sent[0].decode("ascii")
    return str(uuid.uuid4())


def outgoing() -> dict[str, str]:
    """The header that carries the current request's id to another service; empty outside a request."""
    rid = _current.get()
    return {} if rid is None else {HEADER: rid}


class AccessLog:
    """``quiet``: route templates (health probes) whose successful answers are logged at debug."""

    def __init__(self, app, logger: logging.Logger, *, quiet: tuple[str, ...] = ()):
        self.app, self.logger, self.quiet = app, logger, quiet

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        rid = _request_id(scope["headers"])
        state = scope.setdefault("state", {})
        state["request_id"] = rid
        status: int | None = None

        async def send_with_id(message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
                headers = [(k, v) for k, v in message.get("headers", ()) if k.lower() != _NAME]
                message = {**message, "headers": [*headers, (_NAME, rid.encode())]}
            await send(message)

        current = _current.set(rid)
        started = time.monotonic()
        try:
            await self.app(scope, receive, send_with_id)
        finally:
            _current.reset(current)
            route = getattr(scope.get("route"), "path", None)
            level = logging.DEBUG if route in self.quiet and status is not None and status < 400 else logging.INFO
            self.logger.log(level, "request", extra={
                "method": scope["method"], "route": route, "status": status,
                "duration_ms": round((time.monotonic() - started) * 1000, 1), "account": state.get("account"),
                "request_id": rid})
