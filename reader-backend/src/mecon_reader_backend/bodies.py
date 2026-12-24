"""What every body parser of the facade checks after json.loads (Issue #262)."""
from __future__ import annotations

import json
from typing import Any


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
