"""The identity module's service: what the HTTP routes call. Internal to the module.

It holds the service token (read once from its file at start), the Origin allow-list, the bounded rate limits and
the optional mail queue. Reads use their own ``query_only`` connections; every write is a job of the file's writer.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from urllib.parse import quote

from starlette.concurrency import run_in_threadpool

from ..config import IdentityConfig, read_secret_file
from ..errors import CoreUnavailable
from ..migrations import current
from . import store, tokens
from .limits import RateLimit
from .mailer import MailQueue, SmtpMailer, link_mail

MODULE_NAME = "identity"
SERVICE_TOKEN_MIN_BYTES = 32
POLL_AFTER_MS = 2000
CAPABILITY_AREAS = ("devices", "messaging", "send", "events", "observations")


def iso(ts: int) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def origin_allowed(origin: str | None, sec_fetch_site: str | None, allow: tuple[str, ...]) -> bool:
    """The core's Origin rule: ``origin`` with one trailing ``/`` removed is on the allow-list, or the request is
    ``same-origin``."""
    if origin is not None:
        o = origin[:-1] if origin.endswith("/") else origin
        if o in allow:
            return True
    return sec_fetch_site == "same-origin"


def link_for(base_url: str, token: str) -> str:
    return f"{base_url}/login/link?token={quote(token, safe='')}"


@dataclass(frozen=True)
class Limits:
    """Per client address: login starts, polls and link confirmations; per account: mails."""
    start: tuple[int, float] = (10, 600.0)
    poll: tuple[int, float] = (120, 60.0)
    approve: tuple[int, float] = (30, 600.0)
    mail: tuple[int, float] = (5, 3600.0)
    max_keys: int = 10_000


class Identity:
    def __init__(self, core, cfg: IdentityConfig, *, mailer=None, limits: Limits = Limits(),
                 clock: Callable[[], float] | None = None, feed_poll_s: float = 0.5, heartbeat_s: float = 15.0,
                 sweep_s: float = 60.0) -> None:
        self.core = core
        self.cfg = cfg
        self.clock = clock or core.clock
        self.service_token = read_secret_file(cfg.token_file, what="identity.token_file",
                                              min_bytes=SERVICE_TOKEN_MIN_BYTES)
        if mailer is None and cfg.smtp is not None:
            s = cfg.smtp
            mailer = SmtpMailer(host=s.host, port=s.port, sender=s.sender, username=s.username,
                                password_file=s.password_file, tls=s.tls)
        self.mail = MailQueue(mailer) if mailer is not None else None
        lim = dict(max_keys=limits.max_keys, clock=self.clock)
        self.start_limit = RateLimit(*limits.start, **lim)
        self.poll_limit = RateLimit(*limits.poll, **lim)
        self.approve_limit = RateLimit(*limits.approve, **lim)
        self.mail_limit = RateLimit(*limits.mail, **lim)
        self.feed_poll_s, self.heartbeat_s, self.sweep_s = feed_poll_s, heartbeat_s, sweep_s
        self._csrf_key: bytes | None = None

    # -- plumbing ------------------------------------------------------------------------------------------------------

    def now(self) -> int:
        return int(self.clock())

    @property
    def writer(self):
        w = self.core.writers.get("core")
        if w is None:
            raise CoreUnavailable("the core's writer is not running")
        return w

    def _read(self, fn: Callable[[sqlite3.Connection], object]):
        try:
            with self.core.read() as conn:
                if current(conn, MODULE_NAME) < 1:
                    raise CoreUnavailable("the identity schema is behind its head")
                return fn(conn)
        except sqlite3.Error as e:
            raise CoreUnavailable(f"the identity tables cannot be read ({type(e).__name__})") from None

    async def read(self, fn: Callable[[sqlite3.Connection], object]):
        return await run_in_threadpool(self._read, fn)

    async def write(self, fn: Callable[[sqlite3.Connection], object]):
        try:
            return await self.writer.run(fn)
        except sqlite3.Error as e:
            raise CoreUnavailable(f"an identity write failed ({type(e).__name__})") from None

    async def csrf_key(self) -> bytes:
        if self._csrf_key is None:
            await self.read(lambda c: None)  # the schema must be at head first
            now = self.now()
            self._csrf_key = await self.write(lambda c: store.ensure_csrf_key(c, now))
        return self._csrf_key

    def service_token_ok(self, authorization: str | None) -> bool:
        return tokens.service_token_ok(self.service_token, authorization)

    # -- session lookup --------------------------------------------------------------------------------------------------

    async def lookup(self, body: dict) -> tuple[int, dict]:
        key = await self.csrf_key()
        view = await self.read(lambda c: store.lookup(c, body["credential"]))
        now = self.now()
        if view is None:
            return 403, {"reason": "unknown", "retryable": False}
        if view.ended_at is not None:
            return 403, {"reason": view.end_reason or "revoked", "retryable": False}
        if view.account_state != "active":
            return 403, {"reason": "revoked", "retryable": False}
        if view.expires_at <= now:
            return 403, {"reason": "expired", "retryable": False}
        if body["purpose"] == "write":
            if not origin_allowed(body["origin"], body["sec_fetch_site"], self.cfg.origins):
                return 403, {"reason": "origin_rejected", "retryable": False}
            if not tokens.csrf_ok(key, view.session_id, body.get("csrf_token")):
                return 403, {"reason": "csrf_failed", "retryable": False}
        caller = {
            "user_id": view.account_id,
            "session_ref": view.session_id,
            "role": "instance_admin" if view.instance_admin else "user",
            "break_glass": False,
            "display_name": view.display_name,
            # This core serves no device, messaging, send, event or observation routes yet: each says so.
            "capabilities": {area: "unavailable" for area in CAPABILITY_AREAS},
            "expires_at": iso(view.expires_at),
        }
        if body["purpose"] == "session":
            caller["csrf_token"] = tokens.csrf_for(key, view.session_id)
        return 200, caller

    async def revocations(self, is_disconnected: Callable[[], object]) -> AsyncIterator[bytes]:
        """The feed: ``subscribed`` first, then one ``revocation`` per session that ends after it, with a heartbeat
        comment at least every ``heartbeat_s`` while idle."""
        last = await self.read(store.last_revocation)
        yield b'data: {"type":"subscribed"}\n\n'
        quiet = 0.0
        while True:
            if await is_disconnected():
                return
            rows = await self.read(lambda c: store.revocations_after(c, last))
            for seq, session_id, reason in rows:
                last = seq
                item = {"type": "revocation", "session_ref": session_id, "reason": reason}
                yield f"data: {json.dumps(item, separators=(',', ':'))}\n\n".encode()
            if rows:
                quiet = 0.0
                continue
            await asyncio.sleep(self.feed_poll_s)
            quiet += self.feed_poll_s
            if quiet >= self.heartbeat_s:
                quiet = 0.0
                yield b": heartbeat\n\n"

    # -- login -----------------------------------------------------------------------------------------------------------

    async def start_login(self, body: dict) -> tuple[int, dict]:
        await self.csrf_key()  # availability
        wait = self.start_limit.hit(body["client_address"])
        if wait:
            return 429, {"code": "rate_limited", "retryable": True, "retry_after_s": wait}
        if not origin_allowed(body["origin"], body["sec_fetch_site"], self.cfg.origins):
            return 403, {"code": "origin_rejected", "retryable": False}
        address = store.normalize_address(body["email"])
        now = self.now()
        request_id, expires, account, token = await self.write(lambda c: store.start_login(c, address, now))
        if account is not None and token is not None and self.mail is not None:
            if not self.mail_limit.hit(account.account_id):
                self.mail.put(link_mail(account.address, link_for(self.cfg.public_base_url, token),
                                        purpose="login", lifetime="15 minutes"))
        return 202, {"request_id": request_id, "poll_after_ms": POLL_AFTER_MS, "expires_at": iso(expires)}

    async def poll_login(self, body: dict) -> tuple[int, dict]:
        await self.csrf_key()
        wait = self.poll_limit.hit(body["client_address"])
        if wait:
            return 429, {"code": "rate_limited", "retryable": True, "retry_after_s": wait}
        request_id, now = body["request_id"], self.now()
        state = {"state": await self.read(lambda c: store.peek(c, request_id, now))}
        if state["state"] == "approved":  # only a write hands the session out, and only once
            state = await self.write(lambda c: store.poll(c, request_id, now))
        if state["state"] == "approved":
            return 200, {"state": "approved", "credential": state["credential"],
                         "expires_at": iso(state["expires_at"])}
        out = {"state": state["state"]}
        if state["state"] == "pending":
            out["poll_after_ms"] = POLL_AFTER_MS
        return 200, out

    async def approve_link(self, body: dict) -> tuple[int, dict]:
        await self.csrf_key()
        wait = self.approve_limit.hit(body["client_address"])
        if wait:
            return 429, {"code": "rate_limited", "retryable": True, "retry_after_s": wait}
        if not origin_allowed(body["origin"], body["sec_fetch_site"], self.cfg.origins):
            return 403, {"code": "origin_rejected", "retryable": False}
        token, now = body["token"], self.now()
        result = await self.write(lambda c: store.approve(c, token, now))
        if result is None:
            return 404, {"code": "not_found", "retryable": False}
        if result["outcome"] == "signed_in":
            return 200, {"outcome": "signed_in", "credential": result["credential"],
                         "expires_at": iso(result["expires_at"])}
        return 200, {"outcome": "approved"}

    async def logout(self, body: dict) -> int:
        await self.csrf_key()
        ref, now = body["caller"], self.now()
        await self.write(lambda c: store.logout(c, ref["user_id"], ref["session_ref"], now))
        return 204

    async def sweep(self) -> int:
        now = self.now()
        await self.read(lambda c: None)
        return await self.write(lambda c: store.sweep(c, now))

    async def sweeper(self) -> None:
        """Runs for the life of the app: ends sessions whose time has passed (announced ``expired``) and prunes."""
        while True:
            try:
                await self.sweep()
            except CoreUnavailable:
                pass
            await asyncio.sleep(self.sweep_s)
