"""Web Push of the fake core (contracts/reader-core/v1, draft 11), as a mixin of `FakeReaderCore`.

The model follows the Reader API's cases: a subscription is bound to the session that registered it, an endpoint has
one owner, preferences are per user, and a push goes out for a new inbound message. The push service is a stand-in
that only records what it accepts (`World.push_log`): the fake makes no network call and encrypts nothing, so no
subscription key is ever used. The facade decides none of it, and delivers nothing.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import secrets
from typing import Any
from urllib.parse import urlsplit

from ..ports import Caller, CoreError, Page, PushSubscriptionResult
from ..validation import is_p256_point
from .world import Conversation, Message, Session, User, World, b64u, iso, now

PUSH_CLOCK = "2030-01-01T00:00:00Z"  # when the stand-in push service accepts a push (the cases' synthetic time)
MAX_ENDPOINT = 2048
MAX_PAYLOAD_BYTES = 3000
PUSH_TTL_S = 86400
TEST_THROTTLE_RETRY_S = 30
MAX_MUTED = 500
DEFAULTS = {"direct": True, "channels": False, "muted_conversation_ids": [], "revision": 0}


def endpoint_allowed(endpoint: str, hosts: tuple[str, ...]) -> bool:
    """https, a host of the allowlist, no user information, no port but 443, no fragment, at most 2048 characters."""
    if len(endpoint) > MAX_ENDPOINT or "#" in endpoint:
        return False
    try:
        u = urlsplit(endpoint)
        port = u.port
    except ValueError:
        return False
    return (u.scheme == "https" and u.hostname is not None and u.hostname in hosts and u.username is None
            and u.password is None and port in (None, 443) and "@" not in u.netloc)


def _payload_bytes(payload: dict[str, Any]) -> int:
    return len(json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))


def fit(payload: dict[str, Any]) -> dict[str, Any]:
    """The payload with its text cut, at a character boundary, until it is at most 3000 UTF-8 bytes; `truncated` says so."""
    if _payload_bytes(payload) <= MAX_PAYLOAD_BYTES:
        return payload
    text = payload["text"]
    lo, hi = 0, len(text)
    while lo < hi:  # the longest prefix that fits
        mid = (lo + hi + 1) // 2
        if _payload_bytes({**payload, "text": text[:mid], "truncated": True}) <= MAX_PAYLOAD_BYTES:
            lo = mid
        else:
            hi = mid - 1
    return {**payload, "text": text[:lo], "truncated": True}


# ---- world actions of the Web Push cases (the Reader API runner's; a push world only) ----

def live_subs(w: World, user: str) -> list[dict]:
    """The user's subscriptions whose session still lives, oldest first. An expired session takes its own away."""
    sessions = {s.id: s for s in w.sessions.values()}
    out = []
    for sub_id, sub in list(w.push_subs.items()):
        s = sessions.get(sub["session"])
        if s is None or s.revoked or s.expires_at <= now():
            del w.push_subs[sub_id]
        elif sub["user"] == user:
            out.append(sub)
    return out


def rotate_push_key(w: World) -> None:
    w.push_key_id = "vapid_" + secrets.token_hex(6)


def renew_session(w: World, credential: str) -> Session:
    """The same sign-in under a new session id: the subscriptions follow it, the old session no longer resolves."""
    old = w.sessions[credential]
    new = Session("ses_" + secrets.token_hex(8), secrets.token_urlsafe(32), old.user, old.expires_at)
    w.sessions[new.credential] = new
    for sub in w.push_subs.values():
        if sub["session"] == old.id:
            sub["session"] = new.id
    old.revoked = True  # not `World.revoke`: that would delete what the session's successor keeps
    return new


def receive_message(w: World, identity: str, text: str, *, peer: str | None = None, channel: str | None = None,
                    sender_label: str | None = None, direction: str = "inbound", packet_hash: str | None = None) -> None:
    """A new message arrives at the Backend, as it would from a Companion, and goes into the conversation. An inbound
    one is pushed to the user's live subscriptions as the preferences allow; the user's own message never is."""
    u = next(x for x in w.users.values() if identity in x.identities)
    key = ("contact", identity, peer) if peer is not None else ("channel", identity, channel)
    if key not in w.conversations:
        w.conversations[key] = Conversation(key, now())
        w.emit({u.name}, "conversation", key)
    if packet_hash is not None and any(m.conv_key == key and m.packet_hash == packet_hash for m in w.messages):
        return  # the same packet heard again (Reader API draft 26): one packet is one message
    inbound = direction == "inbound"
    label = sender_label if channel is not None else None
    w.messages.append(Message("msg_" + secrets.token_hex(8), next(w._seq), identity, key, direction, text, label,
                              now(), not inbound, packet_hash=packet_hash))
    w.emit({u.name}, "message", key)
    if inbound and w.push_on:
        _push_message(w, u, key, w.contacts[peer]["display_name"] if peer is not None else (sender_label or ""), text)


def _topic(w: World, u: User, conversation_id: str) -> str:
    mac = hmac.new(w.observer_secret, f"push-topic|{u.id}|{conversation_id}".encode(), hashlib.sha256).digest()
    return b64u(mac[:24])  # 32 base64url characters: no conversation, user or message id


def _push_message(w: World, u: User, key: tuple, sender_label: str, text: str) -> None:
    prefs = {**DEFAULTS, **w.push_prefs.get(u.name, {})}
    cid = w.conversation_id(u, key)
    if not prefs["direct" if key[0] == "contact" else "channels"] or cid in prefs["muted_conversation_ids"]:
        return
    payload = fit({"v": 1, "kind": "message", "conversation_id": cid, "conversation_kind": key[0],
                   "sender_label": sender_label, "text": text, "truncated": False, "sent_at": PUSH_CLOCK})
    topic = _topic(w, u, cid)
    for sub in live_subs(w, u.name):
        _hand_over(w, sub, payload, topic=topic, urgency="high")


def _hand_over(w: World, sub: dict, payload: dict[str, Any], *, topic: str | None, urgency: str) -> bool:
    """Give one push to the stand-in push service; 410 Gone deletes the subscription. True: accepted."""
    if sub["endpoint"] in w.push_gone:
        w.push_subs.pop(sub["id"], None)
        return False
    w.push_log.append({"endpoint": sub["endpoint"], "kind": payload["kind"], "conversation_id": payload.get("conversation_id"),
                       "conversation_kind": payload.get("conversation_kind"), "sender_label": payload.get("sender_label"),
                       "text": payload.get("text"), "truncated": payload.get("truncated"), "topic": topic,
                       "urgency": urgency, "ttl": PUSH_TTL_S, "bytes": _payload_bytes(payload)})
    sub["last_delivered_at"] = PUSH_CLOCK
    return True


class PushMixin:
    """Methods of FakeReaderCore; `self.world` is the World and `self._user` resolves a caller."""

    world: World

    def _push(self, caller: Caller) -> tuple[User, Session]:
        u = self._user(caller)
        s = self.world.session_by_ref(caller.session_ref)
        if not self.world.push_on or s is None:  # a subscription is bound to a browser session, never to a token
            raise CoreError("not_found", message="Web Push is not served")
        return u, s

    @staticmethod
    def _sub_shape(sub: dict, session: Session) -> dict[str, Any]:
        host = urlsplit(sub["endpoint"]).hostname
        return {"id": sub["id"], "endpoint_origin": f"https://{host}", "current": sub["session"] == session.id,
                "created_at": sub["created_at"], "last_delivered_at": sub["last_delivered_at"]}

    def _own_sub(self, u: User, sub_id: str) -> dict:
        sub = self.world.push_subs.get(sub_id)
        if sub is None or sub["user"] != u.name or sub not in live_subs(self.world, u.name):
            raise CoreError("not_found")
        return sub

    async def get_push_key(self, caller: Caller) -> dict[str, Any]:
        self._push(caller)
        raw = hashlib.sha256(("vapid|" + self.world.push_key_id).encode()).digest()
        return {"public_key": b64u(b"\x04" + raw + raw), "key_id": self.world.push_key_id}

    async def list_push_subscriptions(self, caller: Caller):
        u, s = self._push(caller)
        return Page([self._sub_shape(x, s) for x in live_subs(self.world, u.name)], None, now())

    async def create_push_subscription(self, caller: Caller, request: dict[str, Any]):
        u, s = self._push(caller)
        w = self.world
        if not is_p256_point(request["keys"]["p256dh"]):  # reader-core draft 16: a key no push service can encrypt to
            raise CoreError("invalid", "invalid", "keys.p256dh is not an uncompressed P-256 point")
        if request.get("key_id", w.push_key_id) != w.push_key_id:
            raise CoreError("invalid", "invalid", "subscribe again with the current key")
        if not endpoint_allowed(request["endpoint"], w.push_hosts):
            raise CoreError("invalid", "push_endpoint_rejected", "the endpoint is not allowed")
        keys = {"p256dh": request["keys"]["p256dh"], "auth": request["keys"]["auth"]}
        mine = next((x for x in live_subs(w, u.name) if x["endpoint"] == request["endpoint"]), None)
        if mine is not None:
            mine.update(keys=keys, session=s.id, expiration_time=request.get("expiration_time"))
            return PushSubscriptionResult(self._sub_shape(mine, s), created=False)
        for other_id, other in list(w.push_subs.items()):  # one endpoint, one owner: it moves to the caller
            if other["endpoint"] == request["endpoint"]:
                del w.push_subs[other_id]
        sub = {"id": "psub_" + secrets.token_hex(8), "user": u.name, "session": s.id, "endpoint": request["endpoint"],
               "keys": keys, "expiration_time": request.get("expiration_time"), "created_at": iso(now()),
               "last_delivered_at": None}
        w.push_subs[sub["id"]] = sub
        return PushSubscriptionResult(self._sub_shape(sub, s), created=True)

    async def delete_push_subscription(self, caller: Caller, subscription_id: str) -> None:
        u, _ = self._push(caller)
        del self.world.push_subs[self._own_sub(u, subscription_id)["id"]]

    async def test_push_subscription(self, caller: Caller, subscription_id: str) -> dict[str, Any]:
        u, _ = self._push(caller)
        sub = self._own_sub(u, subscription_id)
        if self.world.switches.get("push_throttle") == "on":
            raise CoreError("throttled", "throttled", retry_after_s=TEST_THROTTLE_RETRY_S)
        if not _hand_over(self.world, sub, {"v": 1, "kind": "test", "sent_at": PUSH_CLOCK}, topic=None, urgency="normal"):
            raise CoreError("not_found")  # the push service said gone: the subscription is deleted
        return {"subscription_id": sub["id"], "accepted_at": PUSH_CLOCK}

    def _prefs(self, u: User) -> dict[str, Any]:
        return {**DEFAULTS, "muted_conversation_ids": [], **self.world.push_prefs.get(u.name, {})}

    async def get_push_preferences(self, caller: Caller) -> dict[str, Any]:
        u, _ = self._push(caller)
        return dict(self._prefs(u))

    async def update_push_preferences(self, caller: Caller, request: dict[str, Any]) -> dict[str, Any]:
        u, _ = self._push(caller)
        w = self.world
        if not any(k in request for k in ("direct", "channels", "muted_conversation_ids")):
            raise CoreError("invalid", "invalid", "nothing to change")
        muted = request.get("muted_conversation_ids")
        if muted is not None and (len(muted) > MAX_MUTED or len(set(muted)) != len(muted)
                                  or any(w.conversation_for(u, c) is None for c in muted)):
            raise CoreError("invalid", "invalid", "a muted id is not a conversation the caller can read")
        now_prefs = self._prefs(u)
        if request.get("expected_revision", now_prefs["revision"]) != now_prefs["revision"]:
            raise CoreError("conflict", "revision_conflict", "the preferences changed since expected_revision")
        new = dict(now_prefs)
        for k in ("direct", "channels"):
            if k in request:
                new[k] = request[k]
        if muted is not None:
            new["muted_conversation_ids"] = list(muted)
        if {k: v for k, v in new.items() if k != "revision"} != {k: v for k, v in now_prefs.items() if k != "revision"}:
            new["revision"] = now_prefs["revision"] + 1
        w.push_prefs[u.name] = new
        return dict(new)
