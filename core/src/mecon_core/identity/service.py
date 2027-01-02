"""The identity module's service: what the HTTP routes call. Internal to the module.

It holds the service token and the HMAC key (each read once from its file at start), the Origin allow-list, the
bounded rate limits and the optional mail queue. Reads use their own ``query_only`` connections; every write is a job of the file's writer.
"""
from __future__ import annotations

import asyncio
import json
import logging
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
from .limits import MinuteLimit, RateLimit, client_key
from .mailer import Mail, MailQueue, SmtpMailer, link_mail

MODULE_NAME = "identity"
SERVICE_TOKEN_MIN_BYTES = 32
HMAC_KEY_MIN_BYTES = 32
log = logging.getLogger("mecon_core.identity")
POLL_AFTER_MS = 2000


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
    """A link's URL. The token is in the fragment, which no browser sends to a server, so it is in no access log."""
    return f"{base_url}/login/link#token={quote(token, safe='')}"


class MailCapped(store.IdentityRefused):
    """A cap on the mails an offer may cause is reached: nothing was issued."""


@dataclass(frozen=True)
class Limits:
    """(count, window in seconds) of each limit. Per client address (an IPv6 one by its /64): login starts, polls,
    link confirmations, code confirmations and the mails its starts may cause. Per request id: polls. Per account:
    mails. Instance-wide, persisted across restarts: mails (logged at warning when it trips). Per account that offers devices to addresses,
    persisted: its offers to an address, each of which may cause a mail."""
    start: tuple[int, float] = (10, 600.0)
    poll: tuple[int, float] = (120, 60.0)
    poll_request: tuple[int, float] = (600, 900.0)
    approve: tuple[int, float] = (30, 600.0)
    confirm: tuple[int, float] = (30, 600.0)
    mail_account: tuple[int, float] = (3, 900.0)
    mail_client: tuple[int, float] = (10, 3600.0)
    mail_global: tuple[int, int] = (200, 3600)
    offer_account: tuple[int, int] = (50, 86400)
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
        self.csrf_key, self.code_key = tokens.derive_keys(
            read_secret_file(cfg.hmac_key_file, what="identity.hmac_key_file", min_bytes=HMAC_KEY_MIN_BYTES))
        if mailer is None and cfg.smtp is not None:
            s = cfg.smtp
            mailer = SmtpMailer(host=s.host, port=s.port, sender=s.sender, username=s.username,
                                password_file=s.password_file, tls=s.tls)
        self.mail = MailQueue(mailer) if mailer is not None else None
        lim = dict(max_keys=limits.max_keys, clock=self.clock)
        self.limits = limits
        self.start_limit = RateLimit(*limits.start, **lim)
        self.poll_limit = RateLimit(*limits.poll, **lim)
        self.poll_request_limit = RateLimit(*limits.poll_request, **lim)
        self.approve_limit = RateLimit(*limits.approve, **lim)
        self.confirm_limit = RateLimit(*limits.confirm, **lim)
        self.mail_account_limit = RateLimit(*limits.mail_account, **lim)
        self.mail_client_limit = RateLimit(*limits.mail_client, **lim)
        self.feed_poll_s, self.heartbeat_s, self.sweep_s = feed_poll_s, heartbeat_s, sweep_s
        self.mail_global_tripped = 0  # starts whose mail the instance-wide cap held back
        self.agent_rates = MinuteLimit(max_keys=limits.max_keys)  # agent tokens' per-minute limits, by token id
        # The native coverage credential capability: None when not configured (omitted from a lookup, every operation
        # 404), else its switch. A test or an operator hook may flip it while the core runs.
        self.coverage_sources: bool | None = getattr(core.cfg, "coverage_sources", None)
        # Device assignment offers, the offered account's half: None when the core has no ``[assignment_offers]`` (not
        # served, not reported: a facade before session lookup draft 14 refuses a lookup that names it), else its switch.
        # Reported ``unavailable`` even when on, since ``available`` promises the accept too (Issue #491).
        self.assignment_offers: bool | None = getattr(core.cfg, "assignment_offers", None)
        # The native push token capability (Reader API draft 28): served while [identity] is, with no configuration. A
        # test or an operator hook may flip it while the core runs; off, every operation is 404 and the lookup says so.
        self.push_native = True
        # Offline leases: set by the app when the core has ``[leases]``; None, and both lease operations are 404.
        self.leases = None
        # Endpoint discovery (``ses-stale``): ``stale_check(now)`` is set by the app when the core has discovery. A write
        # on an exchanged session is denied ``authorization_stale`` while it is True; a core without it is never stale.
        self.stale_check: Callable[[int], bool] | None = None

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

    async def available(self) -> None:
        """Raises ``CoreUnavailable`` when the identity tables cannot be read or are behind their head."""
        await self.read(lambda c: None)

    @staticmethod
    def limited(limit: RateLimit, key: str) -> tuple[int, dict] | None:
        wait = limit.hit(key)
        if wait:
            return 429, {"code": "rate_limited", "retryable": True, "retry_after_s": wait}
        return None

    def service_token_ok(self, authorization: str | None) -> bool:
        return tokens.service_token_ok(self.service_token, authorization)

    # -- session lookup --------------------------------------------------------------------------------------------------

    async def lookup(self, body: dict) -> tuple[int, dict]:
        if body.get("credential_kind") == "agent_token":
            return await self.lookup_agent_token(body)
        key = self.csrf_key
        from .. import access  # the framework's resolver; imported here, since it imports this module's api

        def read(c):
            v = store.lookup(c, body["credential"])
            # The areas come from the resolver, in the same read; they are returned only for a live session.
            return v, (access.areas(c, v.account_id) if v is not None else None)
        view, capabilities = await self.read(read)
        if capabilities is not None and self.coverage_sources is not None:
            capabilities = {**capabilities, "coverage_sources": "available" if self.coverage_sources else "unavailable"}
        if capabilities is not None:
            capabilities = {**capabilities, "push_native": "available" if self.push_native else "unavailable"}
        if capabilities is not None and self.assignment_offers is not None:
            capabilities = {**capabilities, "assignment_offers": "unavailable"}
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
        if body["purpose"] == "write" and view.exchanged and self.stale_check is not None and self.stale_check(now):
            return 403, {"reason": "authorization_stale", "retryable": False}
        caller = {
            "user_id": view.account_id,
            "session_ref": view.session_ref,
            "role": "instance_admin" if view.instance_admin else "user",
            "break_glass": False,
            "display_name": view.display_name,
            "capabilities": capabilities,
            "expires_at": iso(view.expires_at),
        }
        if view.exchanged:
            caller["exchanged"] = True
        if body["purpose"] == "session":
            caller["csrf_token"] = tokens.csrf_for(key, view.session_id)
        return 200, caller

    async def lookup_agent_token(self, body: dict) -> tuple[int, dict]:
        """Session lookup draft 9: ``credential_kind: agent_token``. The token is checked live, with no cache (an
        unknown, expired, revoked or unbound token, or one of another class, is ``unknown``); then a ``write`` with a
        ``read`` token is ``out_of_scope``. No Origin and no CSRF check: a bearer is not an ambient credential, and
        no CSRF token is ever returned. The Caller is the minting account, with the token id as ``session_ref`` and
        every area outside the token ``forbidden``."""
        from .. import access  # the framework's resolver; imported here, since it imports this module's api
        now = self.now()

        def read(c):
            found = access.agent_caller(c, body["credential"], now)
            return found, (store.account_by_id(c, found[0].account_id) if found is not None else None)
        found, acct = await self.read(read)
        if found is None or acct is None:
            return 403, {"reason": "unknown", "retryable": False}
        grant, capabilities = found
        if self.coverage_sources is not None:  # the area the reads need is `observations`; outside it, forbidden
            capabilities = {**capabilities, "coverage_sources": (
                "forbidden" if "observations" not in grant.areas else "available" if self.coverage_sources
                else "unavailable")}
        capabilities = {**capabilities, "push_native": "forbidden"}  # a token has no session to bind a push token to
        if self.assignment_offers is not None:  # an answer to an offer is a person's own act
            capabilities = {**capabilities, "assignment_offers": "forbidden"}
        if body["purpose"] == "write" and grant.access != "write":
            return 403, {"reason": "out_of_scope", "retryable": False}
        if grant.stale:
            await self.write(lambda c: access.token_used(c, grant, now))
        return 200, {
            "user_id": grant.account_id,
            "session_ref": grant.token_id,
            "role": "instance_admin" if acct.instance_admin else "user",
            "break_glass": False,
            "display_name": acct.display_name,
            "capabilities": capabilities,
            "expires_at": iso(grant.expires_at),
            "credential": "agent_token",
        }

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
        await self.available()
        client = client_key(body["client_address"])
        refused = self.limited(self.start_limit, client)
        if refused:
            return refused
        if not origin_allowed(body["origin"], body["sec_fetch_site"], self.cfg.origins):
            return 403, {"code": "origin_rejected", "retryable": False}
        address = store.normalize_address(body["email"])
        now = self.now()
        request_id, expires, account, token = await self.write(lambda c: store.start_login(c, address, now))
        if account is not None and token is not None and self.mail is not None:
            await self._mail_login(account, token, client, now)
        return 202, {"request_id": request_id, "poll_after_ms": POLL_AFTER_MS, "expires_at": iso(expires)}

    async def _mail_login(self, account, token: str, client: str, now: int) -> None:
        """Mail the link unless a cap holds it back: per account, per client address, or instance-wide (persisted).
        The start answers the same 202 either way."""
        if self.mail_account_limit.hit(account.account_id) or self.mail_client_limit.hit(client):
            return
        limit, window = self.limits.mail_global
        if not await self.write(lambda c: store.take_counter(c, "mail_global", limit, window, now)):
            self.mail_global_tripped += 1
            log.warning("identity: the instance-wide mail cap (%d per %d s) is reached; a sign-in mail was not sent",
                        limit, window, extra={"limit": limit, "window_s": window})
            return
        self.mail.put(link_mail(account.address, link_for(self.cfg.public_base_url, token),  # type: ignore[union-attr]
                                purpose="login", lifetime="15 minutes"))

    def invite_to_offer(self, c: sqlite3.Connection, address: str, actor: str, now: int) -> Mail | None:
        """In the caller's write transaction: the invitation for a device offered to ``address`` by the account ``actor``,
        as a mail for ``self.mail.put`` once the transaction has committed, or None when the address needs none.

        The caps are counted for every address before it is looked up, so neither a refusal (``MailCapped``) nor what is
        left of a cap says whether an address has an account."""
        for name, (limit, window) in ((f"offer_to_address:{actor}", self.limits.offer_account),
                                      ("mail_global", self.limits.mail_global)):
            if not store.take_counter(c, name, limit, window, now):
                log.warning("identity: a cap on offers to an address (%d per %d s) is reached; an offer was refused",
                            limit, window)
                raise MailCapped("too many offers to an address")
        token = store.invite_to_offer(c, address, actor, now)
        if token is None:
            return None
        return link_mail(address, link_for(self.cfg.public_base_url, token), purpose="invite", lifetime="7 days")

    async def poll_login(self, body: dict) -> tuple[int, dict]:
        await self.available()
        request_id, now = body["request_id"], self.now()
        refused = (self.limited(self.poll_limit, client_key(body["client_address"]))
                   or self.limited(self.poll_request_limit, request_id))
        if refused:
            return refused
        state = await self.read(lambda c: store.peek(c, request_id, now))
        out = {"state": state}
        if state == "pending":
            out["poll_after_ms"] = POLL_AFTER_MS
        return 200, out

    async def confirm_login(self, body: dict) -> tuple[int, dict]:
        await self.available()
        refused = self.limited(self.confirm_limit, client_key(body["client_address"]))
        if refused:
            return refused
        request_id, code, now = body["request_id"], body["code"], self.now()
        result = await self.write(lambda c: store.confirm(c, request_id, code, self.code_key, now))
        if result[0] == "ok":
            return 200, {"credential": result[1].credential, "expires_at": iso(result[1].expires_at)}
        if result[0] == "rejected":
            return 422, {"code": "code_rejected", "retryable": False, "attempts_left": result[1]}
        if result[0] == "not_approved":
            return 409, {"code": "not_approved", "retryable": False}
        return 404, {"code": "not_found", "retryable": False}

    async def approve_link(self, body: dict) -> tuple[int, dict]:
        await self.available()
        refused = self.limited(self.approve_limit, client_key(body["client_address"]))
        if refused:
            return refused
        if not origin_allowed(body["origin"], body["sec_fetch_site"], self.cfg.origins):
            return 403, {"code": "origin_rejected", "retryable": False}
        token, now = body["token"], self.now()
        result = await self.write(lambda c: store.approve(c, token, self.code_key, now))
        if result is None:
            return 404, {"code": "not_found", "retryable": False}
        if result["outcome"] == "signed_in":
            return 200, {"outcome": "signed_in", "credential": result["credential"],
                         "expires_at": iso(result["expires_at"])}
        if result["outcome"] == "approved":
            return 200, {"outcome": "approved", "code": result["code"], "requested_at": iso(result["requested_at"])}
        return 200, {"outcome": "activated"}

    # -- endpoint discovery: the identity half of a grant ----------------------------------------------------------------

    async def session_end(self, user_id: str, session_ref: str) -> int | None:
        """The end of the caller's live session (Unix seconds), or None when it is not live."""
        now = self.now()
        return await self.read(lambda c: store.session_end(c, user_id, session_ref, now))

    async def accept_grant(self, issuer: str, jti: str, grant_exp: int, skew_s: int, user_id: str, session_exp: int,
                           max_s: int, stale: bool) -> tuple[int, dict]:
        """``acceptEndpointGrant`` after the grant's own checks: the replay record, the user, the staleness and the new
        session, in one write. 200 ``{credential, expires_at}`` (the session, once), 409 ``grant_replayed``, or 403
        ``user_not_authorized`` or ``authorization_stale``. Nothing is logged: not the grant, not its ``jti``, not the
        session."""
        await self.available()
        now = self.now()
        result = await self.write(lambda c: store.accept_grant(c, issuer, jti, grant_exp, skew_s, user_id, session_exp,
                                                              max_s, stale, now))
        if result[0] == "ok":
            return 200, {"credential": result[1].credential, "expires_at": iso(result[1].expires_at),
                         "expires": result[1].expires_at}
        if result[0] == "grant_replayed":
            return 409, {"code": "grant_replayed", "retryable": False}
        return 403, {"code": result[0], "retryable": False}

    async def logout(self, body: dict) -> int:
        await self.available()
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
