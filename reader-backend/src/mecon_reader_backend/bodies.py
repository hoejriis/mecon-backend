"""How the facade reads a request body: never more than a bound (Issue #486), and only valid Unicode (Issue #262)."""
from __future__ import annotations

import json
from typing import Any

from starlette.requests import Request

MAX_BODY_BYTES = 1024 * 1024  # the default bound of every body, the same as the proxy's in front
MAX_DIAGNOSTICS_BYTES = 64 * 1024  # the contract's own bound of a `POST /diagnostics` body (Reader API draft 29)


class BodyTooLarge(Exception):
    """The request's body is over the bound."""


async def read_body(request: Request, limit: int) -> bytes:
    """The whole body, at most `limit` bytes; otherwise BodyTooLarge. A declared length over the bound is refused before
    anything is read, and the bytes are counted as they arrive, so a wrong or missing Content-Length changes nothing."""
    declared = request.headers.get("content-length", "")
    if declared.isascii() and declared.isdigit() and (len(declared) > 18 or int(declared) > limit):
        raise BodyTooLarge
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > limit:
            raise BodyTooLarge
        raw += chunk
    return bytes(raw)


def scalar_values_only(parsed: Any) -> Any:
    """The parsed body, if every string in it (keys too) is valid Unicode; otherwise ValueError.

    JSON allows a lone UTF-16 surrogate escape such as "\\ud800", and json.loads accepts it, but it is no Unicode
    scalar value: the body could not be encoded again to forward it to the core (httpx raises UnicodeEncodeError,
    which would read as a retryable core outage). A body holding one is the caller's fault, refused as unparseable.
    """
    try:
        json.dumps(parsed, ensure_ascii=False).encode("utf-8")
    except (UnicodeEncodeError, RecursionError):
        raise ValueError("a string is not valid Unicode") from None
    return parsed
