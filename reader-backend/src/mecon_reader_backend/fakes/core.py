"""A fake ReaderCore over the in-memory world. It scopes every answer to the caller, as a real core must."""
from __future__ import annotations

import asyncio
import json
import secrets
from datetime import timedelta
from typing import Any

from ..ports import Caller, CoreError, EventBatch, LoginPoll, Page, SendResult
from .world import Conversation, LoginRequest, Message, World, b64u, iso, now

LEASE_LIFETIME = timedelta(days=7)
LEASE_PREFIX = b"MECON-LEASE-1\x00"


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


class FakeReaderCore:
    def __init__(self, world: World, poll_wait_tick_s: float = 0.02, login_origins: list[str] | None = None):
        self.world = world
        self.tick = poll_wait_tick_s
        self.login_origins = login_origins  # None: the Reader's own origin(s), as the world records them
        self.unavailable = False  # tests flip this to model a core that cannot answer (contracts/reader-core/v1)
        self.login_limited: set[str] = set()  # client addresses over the login limit (exhaust_login_limit)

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
        user = next((u.name for u in w.users.values() if u.email.lower() == email.lower()), None)
        req = secrets.token_urlsafe(24)
        expires = now() + w.login_lifetime
        # A request for no account is recorded too, so its polls read exactly like a real one's.
        w.logins[req] = LoginRequest(req, user, expires)
        return {"request_id": req, "poll_after_ms": 2000, "expires_at": iso(expires)}

    def approve_login(self, request_id: str) -> None:
        """What opening the mailed link does (out of band)."""
        r = self.world.logins.get(request_id)
        if r is not None and r.user is not None and r.state == "pending":
            r.state = "approved"

    async def poll_login(self, request_id: str, *, client_address: str) -> LoginPoll:
        self._available()
        self._login_limit(client_address)
        w = self.world
        r = w.logins.get(request_id)
        if r is None or r.expires_at <= now():
            return LoginPoll("expired")
        if r.state == "approved":
            r.state = "delivered"
            s = w.mint_session(r.user)
            return LoginPoll("approved", credential=s.credential, expires_at=s.expires_at)
        if r.state == "delivered":
            return LoginPoll("delivered")
        return LoginPoll("pending", poll_after_ms=2000)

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
                "reachability": "online" if d.get("reachable") else "unknown", "observed_at": iso(now())}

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
            items.append({"id": w.id_of("identities", n), "display_name": i["display_name"],
                          "public_key_prefix": i["public_key_prefix"],
                          "device_id": w.id_of("devices", i["device"]) if i.get("device") else None,
                          "can_send": bool(i.get("can_send")) and w.switches.get("sending") == "on"})
        return Page(items, None, now())

    def _conversation(self, u, c: Conversation) -> dict:
        w = self.world
        kind, ident, target = c.key
        msgs = [m for m in w.messages if m.conv_key == c.key]
        last = max([m.observed_at for m in msgs], default=c.created_at)
        if kind == "contact":
            tid, title = w.id_of("contacts", target), w.contacts[target]["display_name"]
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
                "attempt_id": m.attempt_id}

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
        items = []
        for n in w.visible_contacts(u):
            ct = w.contacts[n]
            items.append({"id": w.id_of("contacts", n), "display_name": ct["display_name"],
                          "public_key_prefix": ct["public_key_prefix"], "kind": ct.get("kind", "unknown"),
                          "favourite": False, "last_heard_at": None})
        page, nxt = _offset_page(items, cursor, limit)
        return Page(page, nxt, now())

    async def list_channels(self, caller: Caller) -> Page:
        u = self._user(caller)
        w = self.world
        items = [{"id": w.id_of("channels", n), "name": w.channels[n]["name"],
                  "visibility": w.channels[n]["visibility"], "favourite": False, "hash": None}
                 for n in w.visible_channels(u)]
        return Page(items, None, now())

    # ---- sends ----

    def _default_scope_bytes(self, radio: dict[str, Any], target_kind: str, fleet: str) -> int:
        """The default scope's overhead: the fleet's configured default for the target kind when it is offered
        for it, else the narrowest scope offered for it. A world with no scopes states one `scope_bytes`."""
        scopes = self.world.scopes
        if not scopes:
            return radio["scope_bytes"]
        offered = {n: s for n, s in scopes.items() if target_kind in s["targets"]}
        named = self.world.fleet_default_scopes.get(fleet, {}).get(target_kind)
        chosen = named if named in offered else min(offered, key=lambda n: offered[n]["breadth"])
        return offered[chosen]["scope_bytes"]

    def _check_budget(self, request: dict[str, Any], identity: str, target_kind: str, fleet: str) -> None:
        """Refuse a text that does not fit the world's radio profile: 422 over_budget with the budget and the UTF-8
        bytes used. A world with no profile enforces none. The budget is native payload - framing - scope - the
        sender label (channel messages only, with its separator)."""
        radio = self.world.radio
        if radio is None:
            return
        label = 0
        if target_kind == "channel":
            label = len(self.world.identities[identity].get("sender_label", "").encode()) + radio["label_separator_bytes"]
        scope = self._default_scope_bytes(radio, target_kind, fleet)
        max_bytes = radio["native_payload_bytes"] - radio["framing_bytes"] - scope - label
        used = len(request["content"]["text"].encode())
        if used > max_bytes:
            budget = {"unit": "bytes", "encoding": "utf-8", "max_bytes": max_bytes,
                      "native_payload_bytes": radio["native_payload_bytes"],
                      "overhead": {"sender_label_bytes": label, "scope_bytes": scope,
                                   "framing_bytes": radio["framing_bytes"]}}
            raise CoreError("invalid", "over_budget", f"The text is {used} bytes; at most {max_bytes} fit.",
                            retryable=False, extra={"budget": budget, "used_bytes": used})

    def _check_identity_may_send(self, identity: str) -> None:
        """The caller's own identity that may not send is refused, never replaced by another: a delegate a Companion
        only stores answers 403 identity_receive_only, one no Companion carries 403 identity_device_absent."""
        ident = self.world.identities[identity]
        if ident.get("can_send"):
            return
        if ident.get("send_authorization") == "device_absent" or not ident.get("device"):
            raise CoreError("forbidden", "identity_device_absent", "no Companion carries this identity", retryable=False)
        raise CoreError("forbidden", "identity_receive_only", "this identity only receives", retryable=False)

    def _check_scope(self, request: dict[str, Any], target_kind: str) -> None:
        """A named scope_id this send cannot use is refused 422 scope_not_available; the send never goes in a wider
        scope. The fake lists no scope ids, so every named one is unavailable."""
        if request.get("scope_id") is not None:
            raise CoreError("invalid", "scope_not_available", "this scope cannot be used for this send", retryable=False)

    async def create_send_attempt(self, caller: Caller, request: dict[str, Any]) -> SendResult:
        w = self.world
        u = self._user(caller)  # the session first (reader-core v1's order of checks)
        # Then, in the contract's order: not_found for an identity that is not the caller's or does not exist and for
        # a target the caller cannot address (so with sending off a foreign identity is still 404), sending_disabled,
        # the identity refusals, scope_not_available, over_budget. Nothing is recorded before the last of them.
        # A foreign or missing identity and an out-of-scope target get one answer: no existence oracle.
        ident = w.name_of("identities", request["identity_id"])
        if ident is None or ident not in u.identities:
            raise CoreError("not_found")
        target = request["target"]
        if target["kind"] == "contact":
            tname = w.name_of("contacts", target["id"])
            if tname is None or tname not in w.visible_contacts(u):
                raise CoreError("not_found")
        else:
            tname = w.name_of("channels", target["id"])
            if tname is None or tname not in w.visible_channels(u):
                raise CoreError("not_found")
        if w.switches.get("sending") != "on":
            # Before anything about the attempt is recorded.
            raise CoreError("forbidden", "sending_disabled", "Reader sending is switched off", retryable=False)
        self._check_identity_may_send(ident)
        self._check_scope(request, target["kind"])
        self._check_budget(request, ident, target["kind"], u.fleet)  # before anything is recorded
        key = (u.name, request["client_attempt_id"])
        if key in w.attempt_index:
            aid = w.attempt_index[key]
            if canonical_json(w.attempt_requests[aid]) != canonical_json(request):
                raise CoreError("conflict", "conflict", "this attempt id was used with a different request")
            return SendResult(w.attempts[aid], created=False)
        conv_key = (target["kind"], ident, tname)
        if conv_key not in w.conversations:
            w.conversations[conv_key] = Conversation(conv_key, now())  # first send creates it, once
            w.emit({u.name}, "conversation", conv_key)
        t = iso(now())
        aid = "att_" + secrets.token_hex(8)
        attempt = {"id": aid, "client_attempt_id": request["client_attempt_id"], "path": "backend",
                   "identity_id": request["identity_id"], "status": "queued",
                   "status_evidence": {"accepted_at": t, "first_transmitted_at": None, "transmissions": 0,
                                       "acked_at": None, "detail": None, "source": "device"},
                   "created_at": t, "updated_at": t}
        w.attempts[aid] = attempt
        w.attempt_index[key] = aid
        w.attempt_requests[aid] = dict(request)
        w.attempt_owner[aid] = u.name
        w.emit({u.name}, "attempt_status", aid)
        return SendResult(attempt, created=True)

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
