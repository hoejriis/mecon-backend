"""Web Push subscriptions and preferences (Reader API, "Web Push"): the seven reader-core operations.

    POST /reader/push/key/get                getPushKey                {caller}
    POST /reader/push/subscriptions/list     listPushSubscriptions     {caller}
    POST /reader/push/subscriptions/create   createPushSubscription    {caller, request}
    POST /reader/push/subscriptions/delete   deletePushSubscription    {caller, subscription_id}
    POST /reader/push/subscriptions/test     testPushSubscription      {caller, subscription_id}
    POST /reader/push/preferences/get        getPushPreferences        {caller}
    POST /reader/push/preferences/update     updatePushPreferences     {caller, request}

Served while ``[web_push] enabled = true``; else each is 404 ``not_found``. What the module adds to the contract:

- A subscription is a row bound to its session. It goes with the session (a trigger, ``identity.migrations`` step 4)
  and with the account. An agent token has no session and is refused (the capability has no area).
- An endpoint is kept in one form (scheme and host in lower case, no ``:443``), so two spellings of one endpoint are one
  subscription with one owner.
- An account holds at most ``PER_ACCOUNT`` subscriptions; a new one beyond that replaces its oldest.
- A subscription belongs to the VAPID key it was made with, and a push service refuses any other key for it. The start
  with a new key therefore removes the ones made with an old key, and each Reader subscribes again when it next opens.
- The endpoint and the keys are in no answer, no refusal and no log line.

Muting asks the ``readable`` port whether the caller can read a conversation. Until one is wired, no conversation is
readable, so a muted id is refused.
"""
from __future__ import annotations

import json
import logging
import re
import secrets
import sqlite3
from collections.abc import Callable
from urllib.parse import urlsplit

from starlette.concurrency import run_in_threadpool
from starlette.routing import Route

from .. import access
from ..errors import CoreUnavailable
from .limits import RateLimit
from .service import iso
from .webpush_send import VapidKey, is_p256_point, post, push_request

log = logging.getLogger("mecon_core.identity.webpush")

CAPABILITY = "push_web.manage"
ENDPOINT_MAX = 2048
MUTED_MAX = 500
PER_ACCOUNT = 50
TEST_RATE = (5, 60.0)  # test pushes per account, seconds
P256DH = re.compile(r"[A-Za-z0-9_-]{87}")
AUTH = re.compile(r"[A-Za-z0-9_-]{22}")
VISIBLE = re.compile(r"[\x21-\x7e]+")
DEFAULTS = {"direct": True, "channels": False, "muted_conversation_ids": [], "revision": 0}

_LIVE = ("identity_web_push p JOIN identity_sessions s ON s.session_id = p.session_id "
         "WHERE s.ended_at IS NULL AND s.expires_at > ? AND p.account_id = ?")


class Refusal(Exception):
    """A refusal the contract names; the transaction it is raised in records nothing."""

    def __init__(self, status: int, code: str) -> None:
        super().__init__(code)
        self.status, self.code = status, code


def no_conversation(conn: sqlite3.Connection, account_id: str, conversation_ids: list[str]) -> bool:
    """The ``readable`` port of a core that serves no conversation: none can be read."""
    return not conversation_ids


class WebPush:
    """What the operations need: the switch, the VAPID key, the hosts a push may go to and the two ports. ``send(host,
    target, headers, body)`` answers the push service's status, or 0 for no answer."""

    def __init__(self, enabled: bool, key: VapidKey | None, subject: str, hosts: tuple[str, ...], *, clock,
                 send: Callable[[str, str, dict, bytes], int] = post,
                 readable: Callable[[sqlite3.Connection, str, list[str]], bool] = no_conversation) -> None:
        self.enabled, self.key, self.subject, self.hosts = enabled, key, subject, hosts
        self.send, self.readable = send, readable
        self.test_limit = RateLimit(*TEST_RATE, clock=clock)


# -- the endpoint ------------------------------------------------------------------------------------------------------

def host_allowed(host: str, hosts: tuple[str, ...]) -> bool:
    """``host`` is on the list, or under an entry ``*.name`` (never ``name`` itself)."""
    return any(host.endswith(h[1:]) and len(host) > len(h) - 1 if h.startswith("*.") else host == h for h in hosts)


def endpoint_form(endpoint: str, hosts: tuple[str, ...]) -> tuple[str, str]:
    """``(host, target)`` of an endpoint the core may send to: https, an allowed host, no user information, no port but
    443, no fragment. Anything else is refused ``push_endpoint_rejected``."""
    rejected = Refusal(422, "push_endpoint_rejected")
    if len(endpoint) > ENDPOINT_MAX or VISIBLE.fullmatch(endpoint) is None or "#" in endpoint or "\\" in endpoint:
        raise rejected
    try:
        u = urlsplit(endpoint)
        host, port = u.hostname, u.port
    except ValueError:
        raise rejected from None
    if u.scheme != "https" or host is None or "@" in u.netloc or port not in (None, 443) \
            or not host_allowed(host, hosts):
        raise rejected
    return host, (u.path or "/") + (f"?{u.query}" if u.query else "")


# -- the store ---------------------------------------------------------------------------------------------------------

def forget_other_keys(conn: sqlite3.Connection, key_id: str) -> int:
    """Remove the subscriptions made with any other VAPID key: no push service takes a push for them any more."""
    return conn.execute("DELETE FROM identity_web_push WHERE key_id <> ?", (key_id,)).rowcount


def _session(conn: sqlite3.Connection, account_id: str, session_ref: str, now: int) -> str:
    row = conn.execute("SELECT session_id FROM identity_sessions WHERE session_ref = ? AND account_id = ? "
                       "AND ended_at IS NULL AND expires_at > ?", (session_ref, account_id, now)).fetchone()
    if row is None:  # it ended between the resolver's read and this one
        raise Refusal(403, "session_ended")
    return row[0]


def _shape(row: tuple, session_id: str) -> dict:
    sub_id, host, sid, created_at, delivered_at = row
    return {"id": sub_id, "endpoint_origin": f"https://{host}", "current": sid == session_id,
            "created_at": iso(created_at), "last_delivered_at": None if delivered_at is None else iso(delivered_at)}


_COLUMNS = "p.subscription_id, p.host, p.session_id, p.created_at, p.last_delivered_at"


def subscriptions(conn: sqlite3.Connection, account_id: str, session_ref: str, now: int) -> list[dict]:
    sid = _session(conn, account_id, session_ref, now)
    return [_shape(r, sid) for r in conn.execute(f"SELECT {_COLUMNS} FROM {_LIVE} ORDER BY p.seq", (now, account_id))]


def subscribe(conn: sqlite3.Connection, push: WebPush, account_id: str, session_ref: str, request: dict,
              now: int) -> tuple[int, dict]:
    """Register the endpoint for the caller's live session. Runs in the caller's write transaction."""
    sid = _session(conn, account_id, session_ref, now)
    keys = request["keys"]
    if not is_p256_point(keys["p256dh"]):
        raise Refusal(422, "invalid")
    if request.get("key_id", push.key.key_id) != push.key.key_id:
        raise Refusal(422, "invalid")
    host, target = endpoint_form(request["endpoint"], push.hosts)
    mine = conn.execute(f"SELECT p.seq FROM {_LIVE} AND p.host = ? AND p.target = ?",
                        (now, account_id, host, target)).fetchone()
    values = (sid, keys["p256dh"], keys["auth"], push.key.key_id, request.get("expiration_time"))
    if mine is not None:
        conn.execute("UPDATE identity_web_push SET session_id = ?, p256dh = ?, auth = ?, key_id = ?, "
                     "expiration_ms = ? WHERE seq = ?", (*values, mine[0]))
        seq = mine[0]
    else:
        # One endpoint, one owner: another account's hold of it goes, and so does one of an expired session.
        conn.execute("DELETE FROM identity_web_push WHERE host = ? AND target = ?", (host, target))
        seq = conn.execute("INSERT INTO identity_web_push (subscription_id, account_id, host, target, session_id, "
                           "p256dh, auth, key_id, expiration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                           ("psub_" + secrets.token_hex(16), account_id, host, target, *values, now)).lastrowid
        conn.execute("DELETE FROM identity_web_push WHERE account_id = ? AND seq NOT IN (SELECT seq FROM "
                     "identity_web_push WHERE account_id = ? ORDER BY seq DESC LIMIT ?)",
                     (account_id, account_id, PER_ACCOUNT))
    row = conn.execute(f"SELECT {_COLUMNS} FROM identity_web_push p WHERE p.seq = ?", (seq,)).fetchone()
    return (200 if mine is not None else 201), _shape(row, sid)


def unsubscribe(conn: sqlite3.Connection, account_id: str, subscription_id: str, now: int) -> bool:
    if _target(conn, account_id, subscription_id, now) is None:
        return False
    conn.execute("DELETE FROM identity_web_push WHERE subscription_id = ?", (subscription_id,))
    return True


def _target(conn: sqlite3.Connection, account_id: str, subscription_id: str, now: int) -> tuple | None:
    """``(host, target, p256dh, auth, expiration_ms)`` of the caller's own live subscription, or None."""
    return conn.execute(f"SELECT p.host, p.target, p.p256dh, p.auth, p.expiration_ms FROM {_LIVE} "
                        "AND p.subscription_id = ?", (now, account_id, subscription_id)).fetchone()


def gone(conn: sqlite3.Connection, subscription_id: str, auth: str) -> int:
    """The push service says the endpoint is gone. One registered again since (a new secret) stays."""
    return conn.execute("DELETE FROM identity_web_push WHERE subscription_id = ? AND auth = ?",
                        (subscription_id, auth)).rowcount


def delivered(conn: sqlite3.Connection, subscription_id: str, now: int) -> None:
    conn.execute("UPDATE identity_web_push SET last_delivered_at = ? WHERE subscription_id = ?", (now, subscription_id))


def preferences(conn: sqlite3.Connection, account_id: str) -> dict:
    row = conn.execute("SELECT direct, channels, muted, revision FROM identity_web_push_prefs WHERE account_id = ?",
                       (account_id,)).fetchone()
    if row is None:
        return {**DEFAULTS, "muted_conversation_ids": []}
    return {"direct": bool(row[0]), "channels": bool(row[1]), "muted_conversation_ids": json.loads(row[2]),
            "revision": row[3]}


def change_preferences(conn: sqlite3.Connection, push: WebPush, account_id: str, request: dict) -> dict:
    muted = request.get("muted_conversation_ids")
    if muted is not None and not push.readable(conn, account_id, muted):
        raise Refusal(422, "invalid")
    old = preferences(conn, account_id)
    if request.get("expected_revision", old["revision"]) != old["revision"]:
        raise Refusal(409, "revision_conflict")
    new = {**old, **{k: request[k] for k in ("direct", "channels") if k in request}}
    if muted is not None and set(muted) != set(old["muted_conversation_ids"]):
        new["muted_conversation_ids"] = list(muted)
    if new == old:
        return old
    new["revision"] += 1
    conn.execute("INSERT INTO identity_web_push_prefs (account_id, direct, channels, muted, revision) "
                 "VALUES (?, ?, ?, ?, ?) ON CONFLICT (account_id) DO UPDATE SET direct = excluded.direct, "
                 "channels = excluded.channels, muted = excluded.muted, revision = excluded.revision",
                 (account_id, new["direct"], new["channels"], json.dumps(new["muted_conversation_ids"]),
                  new["revision"]))
    return new


# -- the requests ------------------------------------------------------------------------------------------------------

def _members(b: object, names: set[str]) -> dict:
    if not isinstance(b, dict) or set(b) != names:
        raise access.Malformed()
    return b


def _whole(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value < 2**63


def _opaque(value: object) -> bool:
    return isinstance(value, str) and 1 <= len(value) <= 128


def _need(ok: bool) -> None:
    if not ok:
        raise access.Malformed()


def _create(b: object) -> dict:
    r = _members(b, {"caller", "request"})["request"]
    _need(isinstance(r, dict) and {"endpoint", "keys"} <= set(r) <= {"endpoint", "keys", "expiration_time", "key_id"})
    k = r["keys"]
    _need(isinstance(r["endpoint"], str) and 9 <= len(r["endpoint"]) <= ENDPOINT_MAX)
    _need(isinstance(k, dict) and set(k) == {"p256dh", "auth"} and all(isinstance(v, str) for v in k.values()))
    _need(P256DH.fullmatch(k["p256dh"]) is not None and AUTH.fullmatch(k["auth"]) is not None)
    _need(r.get("expiration_time") is None or _whole(r["expiration_time"]))
    _need("key_id" not in r or _opaque(r["key_id"]))
    return b  # type: ignore[return-value]


def _one(b: object) -> dict:
    s = _members(b, {"caller", "subscription_id"})["subscription_id"]
    _need(_opaque(s))
    return b  # type: ignore[return-value]


def _update(b: object) -> dict:
    r = _members(b, {"caller", "request"})["request"]
    changes = {"direct", "channels", "muted_conversation_ids"}
    _need(isinstance(r, dict) and bool(changes & set(r)) and set(r) <= changes | {"expected_revision"})
    _need(all(isinstance(r[k], bool) for k in ("direct", "channels") if k in r))
    _need("expected_revision" not in r or _whole(r["expected_revision"]))
    if "muted_conversation_ids" in r:
        m = r["muted_conversation_ids"]
        _need(isinstance(m, list) and len(m) <= MUTED_MAX)
        _need(all(map(_opaque, m)) and len(set(m)) == len(m))
    return b  # type: ignore[return-value]


# -- the operations ----------------------------------------------------------------------------------------------------

def routes(identity) -> list[Route]:
    def before(body: dict, ref: access.CallerRef) -> tuple[int, dict] | None:
        push = identity.web_push
        return None if push is not None and push.enabled else (404, access.NOT_FOUND)

    def caller_only(b: object) -> dict:
        return _members(b, {"caller"})

    def ref(body: dict) -> str:
        return body["caller"]["session_ref"]

    async def key(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        k = identity.web_push.key
        return 200, {"public_key": k.public_key, "key_id": k.key_id}

    async def listing(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        items = await identity.read(lambda c: subscriptions(c, allowed.account_id, ref(body), now))
        return 200, {"items": items, "next_cursor": None, "as_of": iso(now)}

    async def create(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        push, now = identity.web_push, identity.now()
        status, out = await identity.write(
            lambda c: subscribe(c, push, allowed.account_id, ref(body), body["request"], now))
        log.info("web push subscription %s", "added" if status == 201 else "renewed")
        return status, out

    async def delete(allowed: access.Allowed, body: dict) -> tuple[int, dict | None]:
        now = identity.now()
        if not await identity.write(lambda c: unsubscribe(c, allowed.account_id, body["subscription_id"], now)):
            return 404, access.NOT_FOUND
        log.info("web push subscription removed")
        return 204, None

    async def test(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        push, sub_id, now = identity.web_push, body["subscription_id"], identity.now()
        row = await identity.read(lambda c: _target(c, allowed.account_id, sub_id, now))
        if row is None:
            return 404, access.NOT_FOUND
        wait = push.test_limit.hit(allowed.account_id)
        if wait:
            return 429, {"code": "throttled", "retryable": True, "retry_after_s": wait}
        host, target, p256dh, auth, expiration_ms = row
        if expiration_ms is not None and expiration_ms <= now * 1000:  # the browser said it ends then
            status = 410
        else:
            headers, sealed = push_request(push.key, push.subject, host, p256dh, auth,
                                           {"v": 1, "kind": "test", "sent_at": iso(now)}, now=now, urgency="normal")
            status = await run_in_threadpool(push.send, host, target, headers, sealed)
        now = identity.now()
        if status in (404, 410):
            await identity.write(lambda c: gone(c, sub_id, auth))
            log.info("web push: a subscription is gone and was removed")
            return 404, access.NOT_FOUND
        if not 200 <= status < 300:
            log.warning("web push: %s did not take a test push (status %d)", host, status)
            raise CoreUnavailable("the push service did not take the push")
        await identity.write(lambda c: delivered(c, sub_id, now))
        return 202, {"subscription_id": sub_id, "accepted_at": iso(now)}

    async def prefs(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        return 200, await identity.read(lambda c: preferences(c, allowed.account_id))

    async def update(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        push = identity.web_push
        return 200, await identity.write(
            lambda c: change_preferences(c, push, allowed.account_id, body["request"]))

    def op(path, name, request, answer):
        async def refusable(allowed: access.Allowed, body: dict):
            try:
                return await answer(allowed, body)
            except Refusal as r:
                return r.status, {"code": r.code, "retryable": False}
        return access.core_operation(identity, "/reader/push/" + path, name, capability=CAPABILITY, request=request,
                                     answer=refusable, before=before)

    return [op("key/get", "getPushKey", caller_only, key),
            op("subscriptions/list", "listPushSubscriptions", caller_only, listing),
            op("subscriptions/create", "createPushSubscription", _create, create),
            op("subscriptions/delete", "deletePushSubscription", _one, delete),
            op("subscriptions/test", "testPushSubscription", _one, test),
            op("preferences/get", "getPushPreferences", caller_only, prefs),
            op("preferences/update", "updatePushPreferences", _update, update)]
