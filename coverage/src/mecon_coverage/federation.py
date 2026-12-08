"""Same-Deployment catch-up (README section 7, operation catchUpCoverageEvents).

A full peer reads another's events in log order, in bounded pages, and applies them. Events are records, tombstones
and source retirements, never database pages. ``serve`` answers one page; ``pull`` is the reading side, keeping its
cursor in the store so a stopped reader resumes where it was. How the request crosses between peers (the shared
federation transport and its instance keys) is the federation contract's, not this package's: ``pull`` takes a
``fetch`` callable.
"""
from __future__ import annotations

import re
from collections.abc import Callable

from . import params as P
from .store import Store

CURSOR = re.compile(r"c([0-9]+)\.([0-9]+)")
CURSOR_MAX_LEN = 64
_OBS_ID = re.compile(r"[na]_[0-9a-f]{32}")
_SOURCE_ID = re.compile(r"src_[0-9a-f]{16}")


class CatchUpError(Exception):
    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status, self.code = status, code


def parse_limit(raw: str | None) -> int:
    if raw is None:
        return P.CATCHUP_DEFAULT_LIMIT
    if not re.fullmatch(r"[0-9]{1,4}", raw) or not 1 <= int(raw) <= P.CATCHUP_MAX_LIMIT:
        raise CatchUpError(400, "bad_request")
    return int(raw)


def serve(store: Store, after: str | None, limit: int) -> dict:
    """One page after the cursor ``after`` (None for the start). Raises ``CatchUpError`` for a cursor that is not one
    (400) or one from a rebuilt or shorter log (410), and ``StorageUnavailable`` when the store cannot be read."""
    with store.snapshot():
        epoch, length = store.epoch(), store.log_length()
        start = 0
        if after is not None:
            m = CURSOR.fullmatch(after) if len(after) <= CURSOR_MAX_LEN else None
            if not m:
                raise CatchUpError(400, "bad_cursor")
            if int(m[1]) != epoch or int(m[2]) > length:
                raise CatchUpError(410, "cursor_expired")
            start = int(m[2])
        events, last, more = store.read_events(start, limit)
    return {"events": events, "next_cursor": f"c{epoch}.{last}", "has_more": more}


class BadPage(Exception):
    pass


def _check_event(e) -> None:
    """The least a received event must be before it is applied: a known type and the identifiers it names."""
    if not isinstance(e, dict):
        raise BadPage("event is not an object")
    t = e.get("type")
    if t == "observation":
        r = e.get("record")
        if not (isinstance(r, dict) and isinstance(r.get("observation_id"), str) and _OBS_ID.fullmatch(r["observation_id"])
                and isinstance(r.get("source_id"), str) and _SOURCE_ID.fullmatch(r["source_id"])
                and isinstance(r.get("captured_at"), int) and not isinstance(r["captured_at"], bool)):
            raise BadPage("observation event without a usable record")
    elif t == "tombstone":
        if not (isinstance(e.get("observation_id"), str) and _OBS_ID.fullmatch(e["observation_id"])):
            raise BadPage("tombstone without an identifier")
    elif t == "source_retired":
        if not (isinstance(e.get("source_id"), str) and _SOURCE_ID.fullmatch(e["source_id"])):
            raise BadPage("retirement without a source")
    else:
        raise BadPage(f"unknown event type {t!r}")


def _check_page(body) -> None:
    if not (isinstance(body, dict) and isinstance(body.get("events"), list) and isinstance(body.get("has_more"), bool)
            and isinstance(body.get("next_cursor"), str) and CURSOR.fullmatch(body["next_cursor"])):
        raise BadPage("not a catch-up page")
    for e in body["events"]:
        _check_event(e)


Fetch = Callable[[str | None, int], tuple[int, dict]]


def pull(store: Store, fetch: Fetch, peer: str, *, limit: int = P.CATCHUP_DEFAULT_LIMIT,
         max_pages: int | None = None) -> dict:
    """Reads ``peer`` until it has nothing more (or ``max_pages`` pages). Each page is applied and its cursor saved
    in one transaction, so a page is applied whole or not at all and never counted twice. A cursor the peer no longer
    knows (410) is dropped and the log read again from the start; applying is idempotent, so nothing is applied twice.
    Returns ``{"pages", "done"}`` or ``{"pages", "status", "error"}``."""
    key = f"cursor:{peer}"
    pages = 0
    seen = None  # the cursor the previous page of this run ended on
    while max_pages is None or pages < max_pages:
        cursor = store.get_meta(key)
        status, body = fetch(cursor, limit)
        if status == 410 and isinstance(body, dict) and body.get("code") == "cursor_expired" and cursor is not None:
            with store.transaction() as tx:
                tx.set_meta(key, None)
            continue
        if status != 200:
            return {"pages": pages, "status": status, "error": body}
        try:
            _check_page(body)
            if body["has_more"] and body["next_cursor"] in (cursor, seen):
                raise BadPage("the page says there is more, and the cursor did not move")
        except BadPage as e:
            return {"pages": pages, "status": status, "error": {"code": "bad_page", "message": str(e)}}
        with store.transaction() as tx:
            for e in body["events"]:
                tx.apply(e)
            tx.set_meta(key, body["next_cursor"])
        seen = body["next_cursor"]
        pages += 1
        if not body["has_more"]:
            return {"pages": pages, "done": True}
    return {"pages": pages, "done": False}
