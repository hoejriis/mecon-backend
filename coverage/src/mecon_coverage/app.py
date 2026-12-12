"""The routes of contracts/coverage-ingestion/v1: uploadObservations, forwardMeshMapperBatch and
catchUpCoverageEvents (the last only for an authenticated peer of this Deployment).

A request is checked in the contract's order: the credential and consent, the size on the wire, the shape, an empty
batch, the batch bound and admission (429). Then every item is judged alone, and the request joins a group commit
(section 4.1): its records are written with the group's, and ``durable: true`` is answered only after the group's
commit has returned. A failed group write is 503 for every request in it, with nothing stored.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import math
import uuid
from collections.abc import Callable
from dataclasses import dataclass

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import Response
from starlette.routing import Route

from . import params as P
from .authority import Authority, Denied
from .federation import CatchUpError, parse_limit, serve
from .group import GroupCommitter
from .canon import dumps
from .items import Judged, judge_native, map_meshmapper_item
from .maintenance import Maintenance
from .store import ACCEPTED, DUPLICATE, StorageUnavailable, Store

PREFIX = "/api/coverage/v1"

_MESSAGES = {
    "unauthenticated": "No valid credential.",
    "credential_revoked": "The credential was revoked.",
    "wrong_credential_kind": "This credential is not accepted on this route.",
    "consent_required": "The source has no consent record.",
    "consent_withdrawn": "The source's consent was withdrawn.",
    "payload_too_large": "The request body is over the size bound.",
    "bad_request": "The request is not well formed.",
    "empty_batch": "The batch is empty.",
    "batch_too_large": "The batch has more items than the bound.",
    "rate_limited": "Too many requests. Nothing was stored.",
    "storage_unavailable": "The store could not take the batch. Nothing was stored.",
    "bad_cursor": "The cursor is not a cursor.",
    "cursor_expired": "The cursor is from a log that was rebuilt. Read again from the start.",
}


def denied(d: Denied) -> Response:
    """An authority's refusal. A 503 is the authority's own store being unreadable: nothing was judged or stored, and
    the same request may be sent again."""
    if d.status == 503:
        return error(503, d.code, retryable=True, retry_after=P.STORAGE_RETRY_AFTER_S)
    return error(d.status, d.code)


class Admission:
    """A bound on requests being judged or waiting for their group's write at once. Over it, a request is answered 429 before anything is stored.
    ``forced`` turns every request away (operations and tests)."""

    def __init__(self, max_in_flight: int = 64):
        self.max_in_flight = max_in_flight
        self.in_flight = 0
        self.forced = False

    def enter(self) -> bool:
        if self.forced or self.in_flight >= self.max_in_flight:
            return False
        self.in_flight += 1
        return True

    def leave(self) -> None:
        self.in_flight -= 1


def error(status: int, code: str, *, retryable: bool = False, retry_after: int | None = None) -> Response:
    body = {"code": code, "message": _MESSAGES.get(code, code), "request_id": uuid.uuid4().hex, "retryable": retryable}
    headers = {"Retry-After": str(retry_after)} if retry_after is not None else None
    return Response(dumps(body), status_code=status, media_type="application/json", headers=headers)


class _TooLarge(Exception):
    pass


async def _read_bounded(request: Request, limit: int) -> bytes:
    declared = request.headers.get("content-length")
    if declared is not None and declared.isdigit() and int(declared) > limit:
        raise _TooLarge
    buf = bytearray()
    async for chunk in request.stream():
        buf += chunk
        if len(buf) > limit:
            raise _TooLarge
    return bytes(buf)


def _no_constants(name: str):
    raise ValueError(f"not JSON: {name}")


def _parse(raw: bytes):
    """Strict JSON: no NaN or Infinity, and a number too large for a double is refused like the rest."""
    v = json.loads(raw.decode("utf-8"), parse_constant=_no_constants)
    _finite(v)
    return v


def _finite(v) -> None:
    if isinstance(v, float) and not math.isfinite(v):
        raise ValueError("number out of range")
    if isinstance(v, dict):
        for x in v.values():
            _finite(x)
    elif isinstance(v, list):
        for x in v:
            _finite(x)


@dataclass
class Ingest:
    store: Store
    authority: Authority
    admission: Admission
    group: GroupCommitter

    def catch_up(self, request: Request) -> Response:
        """Served only to an authenticated peer of this Deployment."""
        granted = self.authority.authenticate(self._credential(request, "peer"), "peer")
        if isinstance(granted, Denied):
            return denied(granted)
        try:
            limit = parse_limit(request.query_params.get("limit"))
            page = serve(self.store, request.query_params.get("after"), limit)
        except CatchUpError as e:
            return error(e.status, e.code)
        except StorageUnavailable:
            return error(503, "storage_unavailable", retryable=True, retry_after=P.STORAGE_RETRY_AFTER_S)
        return Response(dumps(page), status_code=200, media_type="application/json")

    def _credential(self, request: Request, kind: str) -> str | None:
        if kind == "adapter":
            return request.headers.get("x-api-key")
        auth = request.headers.get("authorization", "")
        scheme, _, value = auth.partition(" ")
        return value.strip() if scheme.lower() == "bearer" and value.strip() else None

    async def handle(self, request: Request, *, kind: str, field: str, bound: int,
                     judge: Callable[..., Judged]) -> Response:
        granted = self.authority.authenticate(self._credential(request, kind), kind)
        if isinstance(granted, Denied):
            return denied(granted)
        try:
            raw = await _read_bounded(request, P.MAX_BODY_BYTES)
        except _TooLarge:
            return error(413, "payload_too_large")
        try:
            body = _parse(raw)
        except (ValueError, UnicodeDecodeError):
            return error(400, "bad_request")
        if not isinstance(body, dict) or not isinstance(body.get(field), list):
            return error(400, "bad_request")
        items = body[field]
        if not items:
            return error(400, "empty_batch")
        if len(items) > bound:
            return error(413, "batch_too_large")
        if not self.admission.enter():
            return error(429, "rate_limited", retryable=True, retry_after=P.RATE_LIMITED_RETRY_AFTER_S)
        try:
            return await self._commit(items, granted, judge)
        finally:
            self.admission.leave()

    async def _commit(self, items: list, granted, judge) -> Response:
        now = self.store.clock()
        judged = [judge(item, source_id=granted.source_id, now=now, contact_opt_in=granted.contact_opt_in)
                  for item in items]  # judged before joining: a bad item never fails another request's write
        to_store = [j.record for j in judged if j.record is not None]
        try:
            outcomes = iter(await self.group.submit(to_store))
        except StorageUnavailable:
            return error(503, "storage_unavailable", retryable=True, retry_after=P.STORAGE_RETRY_AFTER_S)
        # the group's commit has returned: only now is anything acknowledged
        results = []
        for index, j in enumerate(judged):
            if j.ignored_type:
                results.append({"index": index, "status": "ignored", "reason": j.ignored_type})
                continue
            if j.rejected:
                results.append({"index": index, "status": "rejected", "reason": j.rejected, "retryable": False})
                continue
            outcome = next(outcomes)
            r: dict = {"index": index, "observation_id": j.record["observation_id"]}
            if outcome in (ACCEPTED, DUPLICATE):
                r["status"] = outcome
                if j.ignored_fields:
                    r["ignored_fields"] = j.ignored_fields
                if j.dropped_fields:
                    r["dropped_fields"] = j.dropped_fields
            else:
                r.update(status="rejected", reason=outcome, retryable=False)
            results.append(r)

        def count(s: str) -> int:
            return sum(1 for r in results if r["status"] == s)

        body = {"durable": True, "accepted": count("accepted"), "duplicate": count("duplicate"),
                "rejected": count("rejected"), "ignored": count("ignored"), "results": results}
        return Response(dumps(body), status_code=200, media_type="application/json")


def create_app(store: Store, authority: Authority, admission: Admission | None = None,
               group: GroupCommitter | None = None, maintenance: Maintenance | None = None) -> Starlette:
    """The ingest routes. With ``maintenance``, its passes run on a schedule for as long as the app runs."""
    ingest = Ingest(store=store, authority=authority, admission=admission or Admission(),
                    group=group or GroupCommitter(store))

    async def native(request: Request) -> Response:
        return await ingest.handle(request, kind="native", field="observations", bound=P.NATIVE_MAX_BATCH,
                                   judge=judge_native)

    async def adapter(request: Request) -> Response:
        return await ingest.handle(request, kind="adapter", field="data", bound=P.ADAPTER_MAX_BATCH,
                                   judge=map_meshmapper_item)

    async def catch_up(request: Request) -> Response:
        return ingest.catch_up(request)

    @contextlib.asynccontextmanager
    async def lifespan(app):
        task = asyncio.create_task(maintenance.run()) if maintenance else None
        try:
            yield
        finally:
            if task:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task

    app = Starlette(lifespan=lifespan, routes=[
        Route(f"{PREFIX}/observations", native, methods=["POST"]),
        Route(f"{PREFIX}/forward/meshmapper", adapter, methods=["POST"]),
        Route(f"{PREFIX}/federation/events", catch_up, methods=["GET"]),
    ])
    app.state.ingest = ingest
    app.state.maintenance = maintenance
    return app
