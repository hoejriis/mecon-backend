"""The core's ``/gateway/ws`` endpoint (contracts/connector-hold/v1, sections 2 to 7): the socket a connector agent
holds one device on, in front of ``hold.HoldTransport``. Internal to the jobs module.

**Credential** (2.2). ``Authorization: Bearer <token>`` when that header is present; otherwise the subprotocol pair
``mecon-bridge`` and ``bearer.<token>``, both offered. A token is a bridge or connector token
(``tokens.api.verify_hold_token``: checked live against the tables, the device is the token's own). Every failure
(missing, unknown, expired, revoked, an agent token, ``bearer.`` without ``mecon-bridge``) is one answer: the upgrade
is refused before accept with HTTP 403, so the client gets no frame. The token is never logged.

**Accept** (2.3). ``mecon-bridge`` is selected when it was offered; the ``bearer.<token>`` entry never is. The token's
``last_used_at`` is touched through the core's writer (at most once a minute).

**Open socket.** ``HoldTransport`` writes through an adapter whose ``send_text`` and ``close`` are safe from any thread
(they queue onto the socket's event loop, where one writer task sends in order). Each text frame is decoded here; one
that is not JSON, not an object or without a string ``type`` is logged and skipped, the socket stays open (2.6, 7).
The rest go to ``HoldTransport.upload`` and its ``iface_ack`` is sent back. While the socket is open its token is
asked again every ``HOLD_RECHECK_S`` and before every request sent on it; once it no longer holds the transport sends ``refused`` "connector token
revoked" and closes 1008. When the socket ends, for any reason, the hold is released.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import threading
from typing import TYPE_CHECKING

from starlette.concurrency import run_in_threadpool
from starlette.responses import Response
from starlette.routing import WebSocketRoute
from starlette.websockets import WebSocket

from ..tokens import api as tokens_api
from .hold import HoldTransport

if TYPE_CHECKING:  # the core's service imports the registry, which imports this module through jobs.api
    from ..service import Core

LOG = logging.getLogger("mecon_core.jobs.holdsocket")
HOLD_RECHECK_S = 10.0  # how often an open socket's token is checked again
SUBPROTOCOL = "mecon-bridge"
BEARER_PREFIX = "bearer."


def presented_token(ws: WebSocket) -> str | None:
    """The token the handshake carries (2.2), or None. The header, when it is a Bearer one, wins and the subprotocol
    is not consulted; the subprotocol form needs both entries."""
    header = ws.headers.get("authorization")
    if header is not None:
        scheme, _, value = header.partition(" ")
        if scheme.lower() == "bearer":
            return value.strip() or None
    offered = ws.scope.get("subprotocols") or []
    if SUBPROTOCOL not in offered:
        return None
    for entry in offered:
        if entry.startswith(BEARER_PREFIX):
            return entry[len(BEARER_PREFIX):] or None
    return None


class SocketAdapter:
    """``hold.Socket`` over one WebSocket: calls from any thread queue onto the socket's loop, in order."""

    def __init__(self, loop: asyncio.AbstractEventLoop) -> None:
        self.loop = loop
        self.queue: asyncio.Queue[tuple] = asyncio.Queue()
        self._lock = threading.Lock()
        self._closed = False

    def _put(self, item: tuple) -> bool:
        try:
            self.loop.call_soon_threadsafe(self.queue.put_nowait, item)
        except RuntimeError:  # the loop is gone
            self._closed = True
            return False
        return True

    def send_text(self, text: str) -> bool:
        with self._lock:
            return not self._closed and self._put(("text", text))

    def close(self, code: int, reason: str) -> None:
        with self._lock:
            if not self._closed:
                self._closed = True
                self._put(("close", code, reason))

    def mark_closed(self) -> None:
        with self._lock:
            self._closed = True


def route(core: Core, transport: HoldTransport, *, recheck_s: float = HOLD_RECHECK_S) -> WebSocketRoute:
    file = tokens_api.MODULE.file

    def verify(secret: str) -> tokens_api.DeviceGrant | None:
        with core.read(file) as conn:
            return tokens_api.verify_hold_token(conn, secret, int(core.clock()))

    def live(token_id: str, device: str) -> bool:
        with core.read(file) as conn:
            return tokens_api.device_token_live(conn, token_id, device, int(core.clock()))

    async def refuse(ws: WebSocket) -> None:
        """Before accept, one answer for every failure: HTTP 403 and no frame."""
        try:
            await ws.send_denial_response(Response(status_code=403))
        except RuntimeError:  # a server without the denial extension closes the handshake, which it answers 403
            await ws.close(1008)

    async def writer(ws: WebSocket, adapter: SocketAdapter) -> None:
        try:
            while True:
                item = await adapter.queue.get()
                if item[0] == "text":
                    await ws.send_text(item[1])
                else:
                    await ws.close(item[1], item[2])
                    return
        except Exception:  # noqa: BLE001 - the peer is gone
            return
        finally:
            adapter.mark_closed()

    async def reader(ws: WebSocket, hold_id: str, device: str, adapter: SocketAdapter) -> None:
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                return
            text = msg.get("text")
            if text is None:
                LOG.info("hold %s: a frame that is not text was skipped", hold_id,
                         extra={"hold": hold_id, "device": device})
                continue
            try:
                frame = json.loads(text)
            except ValueError:
                LOG.info("hold %s: a frame that is not JSON was skipped", hold_id,
                         extra={"hold": hold_id, "device": device})
                continue
            if not isinstance(frame, dict) or not isinstance(frame.get("type"), str):
                LOG.info("hold %s: a frame without a string type was skipped", hold_id,
                         extra={"hold": hold_id, "device": device})
                continue
            try:
                ack = await run_in_threadpool(transport.upload, hold_id, frame)
            except Exception:  # noqa: BLE001 - a handler error stays on this frame
                LOG.exception("hold %s: an upload of type %s failed", hold_id, str(frame["type"])[:40],
                              extra={"hold": hold_id, "device": device, "frame_type": frame["type"][:40]})
                continue
            if ack is not None:
                adapter.send_text(json.dumps(ack))

    async def rechecker(hold_id: str, device: str, token_id: str) -> None:
        while True:
            await asyncio.sleep(recheck_s)
            try:
                ok = await run_in_threadpool(live, token_id, device)
            except Exception:  # noqa: BLE001 - not answered now: the socket stays, and is asked again
                LOG.exception("hold %s: the token check failed", hold_id, extra={"hold": hold_id, "device": device})
                continue
            if not ok:
                await run_in_threadpool(transport.revoke, hold_id)
                return

    async def endpoint(ws: WebSocket) -> None:
        secret = presented_token(ws)
        grant = None
        if secret is not None:
            try:
                grant = await run_in_threadpool(verify, secret)
            except Exception:  # noqa: BLE001 - never a different answer for a failed check
                LOG.exception("hold handshake: the token check failed")
        if grant is None:
            await refuse(ws)
            return
        if grant.stale:
            now = int(core.clock())
            try:
                await core.writers[file].run(lambda c: tokens_api.touch(c, grant.token_id, now))
            except Exception:  # noqa: BLE001 - last_used_at is a courtesy; the hold goes on
                LOG.warning("hold handshake: last_used_at was not recorded", extra={"device": grant.device_id})
        offered = ws.scope.get("subprotocols") or []
        await ws.accept(subprotocol=SUBPROTOCOL if SUBPROTOCOL in offered else None)
        adapter = SocketAdapter(asyncio.get_running_loop())
        sender = asyncio.create_task(writer(ws, adapter))
        hold_id = await run_in_threadpool(transport.attach, grant.device_id, adapter,
                                          lambda: live(grant.token_id, grant.device_id))
        if hold_id is None:  # refused and closed by the transport
            await sender
            return
        tasks = [sender, asyncio.create_task(reader(ws, hold_id, grant.device_id, adapter)),
                 asyncio.create_task(rechecker(hold_id, grant.device_id, grant.token_id))]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            adapter.mark_closed()
            for t in tasks:
                t.cancel()
            for t in tasks:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await t
            # The release runs to its end even if this handler is itself being cancelled (a server stopping).
            await asyncio.shield(asyncio.ensure_future(run_in_threadpool(transport.detach, hold_id)))

    return WebSocketRoute("/gateway/ws", endpoint)
