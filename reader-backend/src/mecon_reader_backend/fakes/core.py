"""A fake ReaderCore over the in-memory world. It scopes every answer to the caller, as a real core must."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import re
import secrets
from datetime import timedelta
from typing import Any

from ..ports import (Caller, CoreError, EventBatch, LocalSendResult, LoginApproval, LoginConfirmed, LoginPoll,
                     Page, SendResult)
from .world import Conversation, Link, LoginRequest, Message, User, World, b64u, iso, now
from .discovery import DiscoveryMixin
from .offers import OffersMixin
from .push import PushMixin
from .reports import ReportsMixin
from .writes import WritesMixin

LEASE_LIFETIME = timedelta(days=7)
CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"  # no 0, O, 1, I or L
CODE_ATTEMPTS = 5  # codes a login request takes; the fifth wrong one ends it
LEASE_PREFIX = b"MECON-LEASE-1\x00"
# The fake's login request ids: rq_<start time, hex>_<96 random bits, hex><32-bit tag, hex>. The tag (a MAC under a
# per-core key) tells an id this core issued from a well-formed one it never issued (a facade's decoy, a guess).
_REQUEST_ID = re.compile(r"rq_([0-9a-f]{8})_([0-9a-f]{24})([0-9a-f]{8})")
REQUEST_ID_FUTURE_SKEW_S = 60


def canonical_json(obj: Any) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def _offset_page(items: list[dict], cursor: str | None, limit: int) -> tuple[list[dict], str | None]:
    start = 0
    if cursor:
        # A cursor this list did not issue is refused, never read from the start.
        digits = cursor.removeprefix("off_")
        if not cursor.startswith("off_") or not (digits.isascii() and digits.isdigit()):
            raise CoreError("invalid", "invalid", "cursor was not issued for this list")
        start = int(digits, 10)
    chunk = items[start:start + limit]
    nxt = f"off_{start + limit}" if start + limit < len(items) else None
    return chunk, nxt


class FakeReaderCore(WritesMixin, PushMixin, ReportsMixin, OffersMixin, DiscoveryMixin):
    def __init__(self, world: World, poll_wait_tick_s: float = 0.02, login_origins: list[str] | None = None):
        self.world = world
        self.tick = poll_wait_tick_s
        self.login_origins = login_origins  # None: the Reader's own origin(s), as the world records them
        self.unavailable = False  # tests flip this to model a core that cannot answer (contracts/reader-core/v1)
        self.login_limited: set[str] = set()  # client addresses over the login limit (exhaust_login_limit)
        self.token_limited: dict[str, int] = {}  # agent token id -> retry_after_s: over its per-minute limit
        self._request_id_key = secrets.token_bytes(16)

    def _request_tag(self, started: int, rand: str) -> str:
        return hmac.new(self._request_id_key, f"{started}:{rand}".encode(), hashlib.sha256).hexdigest()[:8]

    def _new_request_id(self) -> str:
        started, rand = int(now().timestamp()), secrets.token_hex(12)
        return f"rq_{started:08x}_{rand}{self._request_tag(started, rand)}"

    def unissued_request_id(self, age_s: int = 0) -> str:
        """A well-formed login request id this core never issued, as if started `age_s` seconds ago (the
        `unissued-request-id` runner action): its tag is not the one this core would have made."""
        started, rand = int(now().timestamp()) - age_s, secrets.token_hex(12)
        tag = int(self._request_tag(started, rand), 16) ^ 1
        return f"rq_{started:08x}_{rand}{tag:08x}"

    def _unknown_state(self, request_id: str) -> str:
        """A request id with no request: ``pending`` while a request started at the id's time would still be alive if
        this core never issued it (so a confirm or a poll cannot tell a never-issued id from a request for no account:
        no account oracle), ``expired`` otherwise (malformed, too old or too new, or issued here and since dropped)."""
        m = _REQUEST_ID.fullmatch(request_id)
        if m is None:
            return "expired"
        started, rand, tag = int(m[1], 16), m[2], m[3]
        if hmac.compare_digest(tag, self._request_tag(started, rand)):
            return "expired"
        t = now().timestamp()
        if started > t + REQUEST_ID_FUTURE_SKEW_S or t >= started + self.world.login_lifetime.total_seconds():
            return "expired"
        return "pending"

    def _login_origin_allowed(self, origin: str | None, sec_fetch_site: str | None) -> bool:
        # The core's rule: a listed Origin (trailing "/" stripped) OR Sec-Fetch-Site "same-origin".
        allow = list(self.world.reader_origins) if self.login_origins is None else self.login_origins
        return (origin is not None and origin.rstrip("/") in allow) or sec_fetch_site == "same-origin"

    def exhaust_login_limit(self, client_address: str) -> None:
        """What many login starts and polls from one client address do: the next one is over the limit."""
        self.login_limited.add(client_address)

    def _login_limit(self, client_address: str) -> None:
        if client_address in self.login_limited:
            raise CoreError("throttled", "rate_limited", "too many login requests from this address",
                            retry_after_s=60)

    def _available(self) -> None:
        if self.unavailable:
            raise CoreError("unavailable", "core_unavailable", "the core cannot answer now")

    def _user(self, caller: Caller):
        """The caller's user, once the caller reference names a live session of that user (reader-core v1: the
        core re-checks it on every call). Only `user_id` and `session_ref` of the Caller are read."""
        self._available()
        u = self.world.user_by_id(caller.user_id)
        s = self.world.session_by_ref(caller.session_ref)
        if s is None and u is not None:
            # An agent token's id as the session_ref (session lookup draft 9): checked live, then its rate limit.
            t = self.world.agent_token_by_id(caller.session_ref)
            if t is None or t.user != u.name or t.revoked or t.expires_at <= now():
                raise CoreError("forbidden", "session_ended", "the token no longer holds", retryable=False)
            if t.id in self.token_limited:
                raise CoreError("throttled", "rate_limited", "over the token's per-minute limit",
                                retry_after_s=self.token_limited[t.id])
            return u
        if u is None or s is None or s.user != u.name or s.revoked or s.expires_at <= now():
            raise CoreError("forbidden", "session_ended", "the session has ended", retryable=False)
        return u

    # ---- session ----

    async def health(self) -> dict[str, Any]:
        self._available()
        return {"status": "ok", "commit": None}

    async def start_login(self, email: str, *, origin: str | None, sec_fetch_site: str | None,
                          client_address: str) -> dict[str, Any]:
        self._available()
        self._login_limit(client_address)
        w = self.world
        if not self._login_origin_allowed(origin, sec_fetch_site):
            raise CoreError("forbidden", "origin_rejected", "origin not allowed")
        user = next((u.name for u in w.users.values()
                     if u.email.lower() == email.lower() and u.state == "active"), None)
        req = self._new_request_id()  # independent of the approve token
        expires = now() + w.login_lifetime
        # A request for no account is recorded too, so its polls read exactly like a real one's; only a request for
        # an account has a link (the mail carries it) and a code (the link's page shows it, never the mail).
        w.logins[req] = LoginRequest(req, user, expires, requested_at=now())
        if user is not None:
            tok = secrets.token_urlsafe(32)
            w.logins[req].link_token = tok
            w.logins[req].code = "".join(secrets.choice(CODE_ALPHABET) for _ in range(8))
            w.links[tok] = Link("login", user, expires, request_id=req)
        return {"request_id": req, "poll_after_ms": 2000, "expires_at": iso(expires)}

    def approve_login(self, request_id: str) -> str | None:
        """What confirming the mailed link does, out of band (the link is used). Returns the code its page shows."""
        r = self.world.logins.get(request_id)
        if r is not None and r.user is not None and r.state == "pending":
            r.state = "approved"
            if r.link_token in self.world.links:
                self.world.links[r.link_token].used = True
            return r.code
        return None

    def login_link(self, request_id: str) -> str | None:
        """The approve token the mail of this login request carries; None for a request with no account."""
        r = self.world.logins.get(request_id)
        return r.link_token if r is not None else None

    def sign_in_link(self, user: str) -> str:
        """A printed bearer link that signs its confirmer in as `user` (a first admin, a recovery)."""
        tok = secrets.token_urlsafe(32)
        self.world.links[tok] = Link("signin", user, now() + self.world.login_lifetime)
        return tok

    def invite_link(self, email: str) -> str:
        """A mailed invitation for a new account at `email`: the account is invited until the link is confirmed."""
        w = self.world
        name = "invited_" + secrets.token_hex(4)
        w.users[name] = User(name, "usr_" + secrets.token_hex(8), email, email, "", [], [], state="invited")
        tok = secrets.token_urlsafe(32)
        w.links[tok] = Link("invite", name, now() + timedelta(days=7))
        return tok

    async def approve_link(self, token: str, *, origin: str | None, sec_fetch_site: str | None,
                           client_address: str) -> LoginApproval:
        self._available()
        self._login_limit(client_address)
        if not self._login_origin_allowed(origin, sec_fetch_site):
            raise CoreError("forbidden", "origin_rejected", "origin not allowed")
        w = self.world
        link = w.links.get(token)
        if link is None or link.used or link.expires_at <= now() or link.user not in w.users:
            raise CoreError("not_found", "not_found", "no such link")
        u = w.users[link.user]
        if link.kind == "invite":
            if u.state != "invited":
                raise CoreError("not_found", "not_found", "no such link")
            link.used = True
            u.state = "active"
            return LoginApproval("activated")
        if u.state != "active":
            raise CoreError("not_found", "not_found", "no such link")
        if link.kind == "login":
            r = w.logins.get(link.request_id)
            if r is None or r.state != "pending" or r.expires_at <= now():
                raise CoreError("not_found", "not_found", "no such link")
            link.used = True
            r.state = "approved"
            return LoginApproval("approved", code=r.code, requested_at=r.requested_at)
        link.used = True
        s = w.mint_session(link.user)
        return LoginApproval("signed_in", credential=s.credential, expires_at=s.expires_at)

    async def poll_login(self, request_id: str, *, client_address: str) -> LoginPoll:
        self._available()
        self._login_limit(client_address)
        r = self.world.logins.get(request_id)
        if r is None:
            state = self._unknown_state(request_id)
            return LoginPoll(state, poll_after_ms=2000 if state == "pending" else None)
        if r.expires_at <= now() or r.state == "dead":
            return LoginPoll("expired")
        if r.state in ("approved", "delivered"):
            return LoginPoll(r.state)  # never a session: confirm_login releases it on the code
        return LoginPoll("pending", poll_after_ms=2000)

    async def confirm_login(self, request_id: str, code: str, *, client_address: str) -> LoginConfirmed:
        self._available()
        self._login_limit(client_address)
        w = self.world
        r = w.logins.get(request_id)
        if r is None and self._unknown_state(request_id) == "pending":
            # A well-formed, young id this core never issued answers as a real unapproved request does (no account
            # oracle); malformed and old ids are not found.
            raise CoreError("conflict", "not_approved", "the link is not confirmed yet")
        if r is None or r.expires_at <= now() or r.state in ("dead", "delivered"):
            raise CoreError("not_found", "not_found", "no login to confirm")
        if r.state == "pending":
            raise CoreError("conflict", "not_approved", "the link is not confirmed yet")
        if not hmac.compare_digest(code.strip().upper().encode(), r.code.encode()):
            r.attempts += 1
            left = max(0, CODE_ATTEMPTS - r.attempts)
            if left == 0:
                r.state = "dead"
            raise CoreError("invalid", "code_rejected", "wrong code", extra={"attempts_left": left})
        r.state = "delivered"
        s = w.mint_session(r.user)
        return LoginConfirmed(s.credential, s.expires_at)

    async def logout(self, caller: Caller) -> None:
        # Ends the session only when it is the caller's user's; never session_ended (a repeat is not an error).
        self._available()
        u = self.world.user_by_id(caller.user_id)
        s = self.world.session_by_ref(caller.session_ref)
        if u is not None and s is not None and s.user == u.name and not s.revoked:
            self.world.revoke(s, "logout")

    # ---- devices and messaging reads ----

    def _device(self, name: str) -> dict:
        d = self.world.devices[name]
        return {"id": self.world.id_of("devices", name), "role": d.get("role", "unknown"), "label": d["label"],
                "capability_evidence": {}, "battery_pct": None,
                "reachability": "online" if d.get("reachable") else "unknown",
                "last_seen": iso(now()) if d.get("reachable") else None, "firmware_version": None,
                "enrolment_state": "enrolled" if d.get("reachable") else "not_enrolled", "observed_at": iso(now())}

    async def list_devices(self, caller: Caller, cursor: str | None, limit: int) -> Page:
        u = self._user(caller)
        items, nxt = _offset_page([self._device(n) for n in u.devices], cursor, limit)
        return Page(items, nxt, now())

    async def list_identities(self, caller: Caller) -> Page:
        u = self._user(caller)
        w = self.world
        items = []
        for n in u.identities:
            i = w.identities[n]
            item = {"id": w.id_of("identities", n), "display_name": i["display_name"],
                    "public_key_prefix": i["public_key_prefix"],
                    "device_id": w.id_of("devices", i["device"]) if i.get("device") else None,
                    "can_send": bool(i.get("can_send")) and w.switches.get("sending") == "on"}
            if w.extensions:
                # The chat send extensions' members: the primary is the first sendable identity of the user.
                paths = self._paths(n)
                item.update(primary=n == self._primary(u), send_authorization=self._authorization(n),
                            paths={"backend": paths["backend"]["state"], "direct": paths["direct"]["state"]})
            items.append(item)
        return Page(items, None, now())

    def _device_gone(self, identity: str) -> bool:
        """Whether the Companion that carries this identity is no longer its user's (it was given to somebody else)."""
        device = self.world.identities[identity].get("device")
        return bool(device) and not any(identity in u.identities and device in u.devices for u in self.world.users.values())

    def _authorization(self, identity: str) -> str:
        ident = self.world.identities[identity]
        if ident.get("send_authorization") == "device_absent" or not ident.get("device") or self._device_gone(identity):
            return "device_absent"
        return "authorized" if ident.get("can_send") else "receive_only"

    def _primary(self, u) -> str | None:
        """The lowest-id sendable identity of the user: the first one listed that may send, never another."""
        return next((n for n in u.identities if self._authorization(n) == "authorized"), None)

    def _paths(self, identity: str) -> dict[str, dict]:
        """`paths.backend` (whether a send as this identity is offered now) and `paths.direct` (whether the Backend
        authorizes a Bluetooth or USB send through its device); neither says a device is connected."""
        w = self.world
        auth = self._authorization(identity)
        refusal = {"receive_only": "identity_receive_only", "device_absent": "identity_device_absent"}.get(auth)
        if auth != "authorized":
            return {"backend": {"state": "unavailable", "reason": refusal},
                    "direct": {"state": "not_permitted", "device_id": None, "reason": refusal}}
        device = w.identities[identity].get("device")
        backend = ({"state": "unavailable", "reason": "sending_disabled"} if w.switches.get("sending") != "on"
                   else {"state": "available", "reason": None})
        return {"backend": backend,
                "direct": {"state": "permitted", "device_id": w.id_of("devices", device) if device else None,
                           "reason": None}}

    def _conversation(self, u, c: Conversation) -> dict:
        w = self.world
        kind, ident, target = c.key
        msgs = [m for m in w.messages if m.conv_key == c.key]
        last = max([m.observed_at for m in msgs], default=c.created_at)
        if kind == "contact":
            # Reader API draft 23: the caller's own label for the contact, else its display_name (Issue #532).
            label = w.contact_state.get((u.name, target), {}).get("label")
            tid, title = w.id_of("contacts", target), label or w.contacts[target]["display_name"]
        else:
            tid, title = w.id_of("channels", target), w.channels[target]["name"]
        return {"id": w.conversation_id(u, c.key), "identity_id": w.id_of("identities", ident),
                "target": {"kind": kind, "id": tid}, "title": title, "unread_count": w.unread(c),
                "last_activity_at": iso(last)}

    async def list_conversations(self, caller: Caller, cursor: str | None, limit: int) -> Page:
        u = self._user(caller)
        convs = sorted((self._conversation(u, c) for c in self.world.user_conversations(u)),
                       key=lambda x: x["last_activity_at"], reverse=True)
        items, nxt = _offset_page(convs, cursor, limit)
        return Page(items, nxt, now())

    def _visible(self, caller: Caller, conversation_id: str) -> tuple[Any, Conversation]:
        u = self._user(caller)
        c = self.world.conversation_for(u, conversation_id)
        if c is None:
            raise CoreError("not_found")
        return u, c

    async def get_conversation(self, caller: Caller, conversation_id: str) -> dict[str, Any]:
        u, c = self._visible(caller, conversation_id)
        return self._conversation(u, c)

    def _message(self, u, m: Message) -> dict:
        w = self.world
        channel = m.conv_key[0] == "channel"
        return {"message_id": m.id, "conversation_id": w.conversation_id(u, m.conv_key),
                "identity_id": None if channel else w.id_of("identities", m.identity),
                "direction": m.direction, "sender_label": m.sender_label, "source_path": m.source_path,
                "observed_at": iso(m.observed_at), "content": {"kind": "text", "text": m.text},
                "attempt_id": m.attempt_id,
                **({"packet_hash": m.packet_hash} if m.packet_hash else {}),
                **({"heard": m.heard} if m.heard else {})}

    async def list_messages(self, caller: Caller, conversation_id: str, cursor: str | None, limit: int) -> Page:
        u, c = self._visible(caller, conversation_id)
        msgs = sorted((m for m in self.world.messages if m.conv_key == c.key), key=lambda m: m.seq, reverse=True)
        items, nxt = _offset_page([self._message(u, m) for m in msgs], cursor, limit)
        return Page(items, nxt, now())

    async def mark_read(self, caller: Caller, conversation_id: str, up_to: str) -> None:
        u, c = self._visible(caller, conversation_id)
        m = next((m for m in self.world.messages if m.id == up_to and m.conv_key == c.key), None)
        if m is None:
            raise CoreError("invalid", "validation_failed", "up_to is not a message in this conversation")
        if m.seq > c.read_mark:
            c.read_mark = m.seq
            self.world.emit({u.name}, "conversation", c.key)

    async def list_contacts(self, caller: Caller, cursor: str | None, limit: int) -> Page:
        u = self._user(caller)
        w = self.world
        items = [self._contact_shape(u, n) for n in w.visible_contacts(u)]
        page, nxt = _offset_page(items, cursor, limit)
        return Page(page, nxt, now())

    async def list_channels(self, caller: Caller) -> Page:
        u = self._user(caller)
        w = self.world
        return Page([self._channel_shape(u, n) for n in w.visible_channels(u)], None, now())

    # ---- sends ----

    def _scopes_for(self, target_kind: str, fleet: str) -> list[dict[str, Any]]:
        """The scopes a send to this kind of target may use, narrowest first, with exactly one default: the fleet's
        configured default for the kind when it is offered for it, else the narrowest scope offered."""
        w = self.world
        offered = sorted(((n, s) for n, s in w.scopes.items() if target_kind in s["targets"]),
                         key=lambda x: x[1]["breadth"])
        if not offered:
            return []
        configured = w.fleet_default_scopes.get(fleet, {}).get(target_kind)
        default = next((x for x in offered if x[0] == configured), offered[0])
        return [{"name": n, "id": w.id_of("scopes", n), "label": sc["label"], "breadth": sc["breadth"],
                 "scope_bytes": sc["scope_bytes"], "default": n == default[0],
                 "wider_than_default": sc["breadth"] > default[1]["breadth"]} for n, sc in offered]

    def _scope_for(self, scope_id: str | None, target_kind: str, fleet: str) -> dict[str, Any] | None:
        """The scope a send uses: the one named, else the default; a scope this send cannot use is refused (422
        scope_not_available), never widened. A world with no scopes offers none, so a named one is refused."""
        if not self.world.scopes:
            if scope_id is not None:
                raise CoreError("invalid", "scope_not_available", "this scope cannot be used for this send", retryable=False)
            return None
        scopes = self._scopes_for(target_kind, fleet)
        chosen = next((s for s in scopes if (scope_id is None and s["default"]) or s["id"] == scope_id), None)
        if chosen is None:
            raise CoreError("invalid", "scope_not_available", "this scope cannot be used for this send", retryable=False)
        return chosen

    def _budget(self, identity: str, target_kind: str, scope_bytes: int) -> dict[str, Any]:
        radio = self.world.radio
        label = 0
        if target_kind == "channel":
            label = len(self.world.identities[identity].get("sender_label", "").encode()) + radio["label_separator_bytes"]
        return {"unit": "bytes", "encoding": "utf-8",
                "max_bytes": radio["native_payload_bytes"] - radio["framing_bytes"] - scope_bytes - label,
                "native_payload_bytes": radio["native_payload_bytes"],
                "overhead": {"sender_label_bytes": label, "scope_bytes": scope_bytes,
                             "framing_bytes": radio["framing_bytes"]}}

    def _check_budget(self, request: dict[str, Any], identity: str, target_kind: str,
                      scope: dict[str, Any] | None) -> None:
        """Refuse a text that does not fit the world's radio profile: 422 over_budget with the budget and the UTF-8
        bytes used. A world with no profile enforces none. The budget is native payload - framing - scope - the
        sender label (channel messages only, with its separator)."""
        radio = self.world.radio
        if radio is None:
            return
        budget = self._budget(identity, target_kind, scope["scope_bytes"] if scope else radio["scope_bytes"])
        used = len(request["content"]["text"].encode())
        if used > budget["max_bytes"]:
            raise CoreError("invalid", "over_budget", f"The text is {used} bytes; at most {budget['max_bytes']} fit.",
                            retryable=False, extra={"budget": budget, "used_bytes": used})

    def _check_identity_may_send(self, identity: str) -> None:
        """The caller's own identity that may not send is refused, never replaced by another: a delegate a Companion
        only stores answers 403 identity_receive_only, one no Companion carries 403 identity_device_absent."""
        auth = self._authorization(identity)
        if auth == "authorized":
            return
        if auth == "device_absent":
            raise CoreError("forbidden", "identity_device_absent", "no Companion carries this identity", retryable=False)
        raise CoreError("forbidden", "identity_receive_only", "this identity only receives", retryable=False)

    def _resolve(self, u, identity_id: str, target: dict[str, Any]) -> tuple[str, str]:
        """The caller's own identity and the target it names, as symbolic names. An identity that is not the caller's
        or does not exist, and a target the caller cannot address, get one answer: no existence oracle."""
        w = self.world
        ident = w.name_of("identities", identity_id)
        if ident is None or ident not in u.identities:
            raise CoreError("not_found")
        if target["kind"] == "contact":
            tname = w.name_of("contacts", target["id"])
            if tname is None or tname not in w.visible_contacts(u):
                raise CoreError("not_found")
        else:
            tname = w.name_of("channels", target["id"])
            if tname is None or tname not in w.visible_channels(u):
                raise CoreError("not_found")
        return ident, tname

    def _holds(self, identity: str, contact: str) -> bool:
        """Whether the Companion that carries this identity holds the contact: a direct message goes only through one."""
        return self.world.identities[identity].get("device") in self.world.holders(contact)

    def _new_conversation(self, u, conv_key: tuple) -> None:
        w = self.world
        if conv_key not in w.conversations:
            w.conversations[conv_key] = Conversation(conv_key, now())  # the first message creates it, once
            w.emit({u.name}, "conversation", conv_key)

    def _add_message(self, u, conv_key: tuple, ident: str, text: str, source_path: str, attempt_id: str,
                     packet_hash: str | None = None, heard: dict | None = None) -> Message:
        """An outbound message in the history: from a send the core transmitted, or from a report of a send that went out."""
        w = self.world
        self._new_conversation(u, conv_key)
        m = Message("msg_" + secrets.token_hex(8), next(w._seq), ident, conv_key, "outbound", text, None, now(), True,
                    source_path, attempt_id, packet_hash, heard)
        w.messages.append(m)
        w.emit({u.name}, "message", conv_key)
        return m

    async def create_send_attempt(self, caller: Caller, request: dict[str, Any]) -> SendResult:
        w = self.world
        u = self._user(caller)  # the session first (reader-core v1's order of checks)
        # Then an attempt the caller already holds under this id, before anything that may have changed since it was
        # accepted: a repeat after a lost 201 must never read as a refusal, or the message is sent twice (Issue #434).
        key = (u.name, request["client_attempt_id"])
        if key in w.reports:
            # One key is one attempt on one path: a key a local send report holds is never sent by the core as well.
            raise CoreError("conflict", "path_conflict", "this attempt id holds a local send report")
        if key in w.attempt_index:
            aid = w.attempt_index[key]
            if canonical_json(w.attempt_requests[aid]) != canonical_json(request):
                raise CoreError("conflict", "conflict", "this attempt id was used with a different request")
            return SendResult(w.attempts[aid], created=False)
        # Then, in the contract's order: not_found for an identity that is not the caller's or does not exist and for
        # a target the caller cannot address (so with sending off a foreign identity is still 404), sending_disabled,
        # the identity refusals, scope_not_available, over_budget. Nothing is recorded before the last of them.
        ident, tname = self._resolve(u, request["identity_id"], request["target"])
        target = request["target"]
        if w.switches.get("sending") != "on":
            # Before anything about the attempt is recorded.
            raise CoreError("forbidden", "sending_disabled", "Reader sending is switched off", retryable=False)
        self._check_identity_may_send(ident)
        scope = self._scope_for(request.get("scope_id"), target["kind"], u.fleet)
        self._check_budget(request, ident, target["kind"], scope)  # before anything is recorded
        conv_key = (target["kind"], ident, tname)
        t = iso(now())
        aid = "att_" + secrets.token_hex(8)
        attempt = {"id": aid, "client_attempt_id": request["client_attempt_id"], "path": "backend",
                   "identity_id": request["identity_id"], "status": "queued",
                   "status_evidence": {"accepted_at": t, "first_transmitted_at": None, "transmissions": 0,
                                       "acked_at": None, "detail": None, "source": "device"},
                   "created_at": t, "updated_at": t}
        message = None
        if w.extensions:
            attempt["scope_id"] = scope["id"]
            if target["kind"] == "contact" and not self._holds(ident, tname):
                # A direct message goes only through a Companion that holds the contact: accepted, then failed, with
                # nothing transmitted and no message.
                attempt["status"] = "failed"
                attempt["status_evidence"]["detail"] = f"contact_not_held: {w.contacts[tname]['display_name']}"
            elif w.switches.get("transmission", "on") == "on":
                # The core transmits at once: one transmission, and from then on one history message, heard by no one yet.
                attempt["status"] = "transmitted"
                attempt["status_evidence"].update(first_transmitted_at=t, transmissions=1)
                digest = hashlib.sha256(f"{u.name}/{request['client_attempt_id']}".encode()).hexdigest()
                message = digest[:16].upper()
        if message is not None:
            self._add_message(u, conv_key, ident, request["content"]["text"], "backend", aid, message,
                              {"count": 0, "first_heard_at": None})
        elif not (w.extensions and attempt["status"] == "failed"):
            self._new_conversation(u, conv_key)
        w.attempts[aid] = attempt
        w.attempt_index[key] = aid
        w.attempt_requests[aid] = dict(request)
        w.attempt_owner[aid] = u.name
        w.emit({u.name}, "attempt_status", aid)
        return SendResult(attempt, created=True)

    async def get_send_options(self, caller: Caller, identity_id: str, target: dict[str, Any],
                               scope_id: str | None) -> dict[str, Any]:
        """What a send as this identity to this target can carry, before it is sent. Reads, sends nothing."""
        w = self.world
        u = self._user(caller)
        if not w.extensions:
            raise CoreError("not_found", "not_found", "this core does not serve the chat send extensions")
        ident, tname = self._resolve(u, identity_id, target)
        auth = self._authorization(ident)
        paths = self._paths(ident)
        if auth == "authorized" and target["kind"] == "contact" and not self._holds(ident, tname):
            # Both paths are refused for a contact the identity's Companion does not hold; a send anyway ends failed.
            paths["direct"] = {**paths["direct"], "state": "not_permitted", "reason": "contact_not_held"}
            if paths["backend"]["state"] == "available":
                paths["backend"] = {"state": "unavailable", "reason": "contact_not_held"}
        out = {"identity_id": identity_id, "target": target, "send_authorization": auth, "paths": paths,
               "as_of": iso(now())}
        if auth != "authorized":
            return {**out, "scope_id": None, "scopes": [], "budget": None}
        scope = self._scope_for(scope_id, target["kind"], u.fleet)
        scopes = [{k: sc[k] for k in ("id", "label", "breadth", "default", "wider_than_default")}
                  for sc in self._scopes_for(target["kind"], u.fleet)]
        return {**out, "scope_id": scope["id"], "scopes": scopes,
                "budget": self._budget(ident, target["kind"], scope["scope_bytes"])}

    async def report_local_send(self, caller: Caller, report: dict[str, Any]) -> LocalSendResult:
        """Record a send the caller's own device made over Bluetooth or USB. A record, never a send."""
        w = self.world
        u = self._user(caller)
        if not w.extensions:
            raise CoreError("not_found", "not_found", "this core does not serve the chat send extensions")
        ident, tname = self._resolve(u, report["identity_id"], report["target"])
        key = (u.name, report["client_attempt_id"])
        if key in w.attempt_index:
            raise CoreError("conflict", "path_conflict", "this attempt id holds a Backend attempt")
        if key in w.reports:
            if canonical_json(w.report_requests[key]) != canonical_json(report):
                raise CoreError("conflict", "conflict", "this attempt id was reported with a different report")
            return LocalSendResult(w.reports[key], created=False)
        auth = self._authorization(ident)
        if auth != "authorized":
            # No such local send can have been made; nothing is recorded.
            self._check_identity_may_send(ident)
        t = iso(now())
        rid = "lsr_" + secrets.token_hex(8)
        conv_key = (report["target"]["kind"], ident, tname)
        self._new_conversation(u, conv_key)
        message_id = None
        if report["status"] in ("transmitted", "acked"):
            # Only a send that went out is part of the history; a failed, timed-out or unknown one is recorded only.
            packet = report.get("packet_hash")
            m = self._add_message(u, conv_key, ident, report["content"]["text"],
                                  "ble" if report["local_path"] == "ble" else "unknown", rid,
                                  packet.upper() if packet else None)
            message_id = m.id
        record = {"id": rid, "client_attempt_id": report["client_attempt_id"], "path": report["local_path"],
                  "identity_id": report["identity_id"], "status": report["status"], "matched": False,
                  "message_id": message_id, "backend_transmissions": 0, "created_at": t, "updated_at": t}
        w.reports[key] = record
        w.report_requests[key] = dict(report)
        return LocalSendResult(record, created=True)

    async def get_send_attempt(self, caller: Caller, attempt_id: str) -> dict[str, Any]:
        u = self._user(caller)
        if self.world.attempt_owner.get(attempt_id) != u.name:
            raise CoreError("not_found")
        return self.world.attempts[attempt_id]

    # ---- events ----

    def _envelope(self, u, e) -> dict:
        w = self.world
        if e.kind in ("message", "conversation"):
            rid = w.conversation_id(u, e.resource)
        elif e.kind == "device_status":
            rid = w.id_of("devices", e.resource)
        else:
            rid = e.resource
        return {"event_id": w.cursor(e.seq), "kind": e.kind, "occurred_at": iso(e.occurred_at),
                "resource_id": rid, "version": 1}

    async def read_events(self, caller: Caller, cursor: str | None, wait_s: float) -> EventBatch:
        u = self._user(caller)
        w = self.world
        if cursor is None:
            start = w.event_seq
        else:
            start = w.parse_cursor(cursor)
            if start is None:
                raise CoreError("gone", "cursor_expired", "cursor expired; reload and reconnect without one")
        loop = asyncio.get_running_loop()
        deadline = loop.time() + wait_s
        while True:
            held = [e for e in w.events if e.seq > start and u.name in e.users]
            # A device's status reaches a user who held the device when it was recorded (e.users) and holds it at
            # this read: a former assignee's older cursor replays none, and a new assignee gets none of the former's.
            held = [e for e in held if e.kind != "device_status" or e.resource in u.devices]
            if held or loop.time() >= deadline:
                return EventBatch([self._envelope(u, e) for e in held], w.cursor(w.event_seq))
            await asyncio.sleep(self.tick)

    def checkpoint(self) -> str:
        return self.world.cursor(self.world.event_seq)

    # ---- leases ----

    def _lease_switch(self) -> None:
        if self.world.switches.get("lease_signing", "on") == "absent":
            raise CoreError("not_found", "not_found", "this Backend does not issue leases")

    async def create_lease(self, caller: Caller) -> dict[str, Any]:
        u = self._user(caller)  # the session first (reader-core v1's order of checks)
        self._lease_switch()
        w = self.world
        key = w.active_key()
        if w.switches.get("lease_signing") != "on" or key is None:
            raise CoreError("unavailable", "lease_signing_unavailable", "lease signing is unavailable", retryable=False)
        sending = w.switches.get("sending") == "on"
        identities = []
        for n in u.identities:
            ops = ["receive"]
            if sending and w.identities[n].get("can_send"):
                ops += ["send.direct", "send.channel"]
            identities.append({"identity_id": w.id_of("identities", n), "operations": ops})
        issued = now()
        expires = issued + LEASE_LIFETIME
        payload = {"lease_id": "lse_" + secrets.token_hex(8), "user_id": u.id, "issued_at": iso(issued),
                   "expires_at": iso(expires), "key_id": key.key_id, "contract_version": "1.0",
                   "identities": identities, "devices": [w.id_of("devices", d) for d in u.devices],
                   "channels": [w.id_of("channels", c) for c in w.visible_channels(u)]}
        body = canonical_json(payload)
        sig = key.private.sign(LEASE_PREFIX + body)
        return {"lease": f"{b64u(body)}.{b64u(sig)}", "expires_at": iso(expires)}

    async def list_lease_keys(self, caller: Caller) -> dict[str, Any]:
        self._user(caller)
        self._lease_switch()
        w = self.world
        horizon = now() - LEASE_LIFETIME
        keys = [{"key_id": k.key_id, "algorithm": "Ed25519", "public_key": k.public_b64u,
                 "status": "active" if k.not_after is None else "retired",
                 "not_before": iso(k.not_before), "not_after": iso(k.not_after)}
                for k in w.lease_keys if k.not_after is None or k.not_after > horizon]
        return {"keys": keys, "as_of": iso(now())}
