"""The facade's own rules, tested apart from the published cases."""
import asyncio
import logging
import json
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from mecon_reader_backend import FacadeConfig, create_app
from mecon_reader_backend.app import COOKIE, PREFIX
from mecon_reader_backend.fakes import build
from mecon_reader_backend.ports import CoreError, Denied, Revocation
from replay import BASE, SAME_ORIGIN, WORLDS, asgi_get_stream, parse_sse, schema_validator

ERROR_KEYS = {"code", "message", "request_id", "retryable"}


class Rig:
    def __init__(self, lookup_wrap=None, **cfg):
        self.world, self.lookup, self.core = build(WORLDS["worlds"]["two-fleets"])
        self.world.reader_origins = (SAME_ORIGIN,)
        self.port = lookup_wrap(self.lookup) if lookup_wrap else self.lookup
        cfg.setdefault("reader_origins", (SAME_ORIGIN,))
        self.app = create_app(self.port, self.core, FacadeConfig(**cfg))

    def client(self, user=None):
        c = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url=BASE,
                              headers={"Origin": SAME_ORIGIN})
        if user:
            self.session = self.world.mint_session(user)
            c.cookies.set(COOKIE, self.session.credential, domain="reader.example.test", path="/")
        return c

    async def feed_up(self, c):
        """Start the revocation feed with a first request and wait until it is confirmed (caching on)."""
        await c.get(PREFIX + "/health")
        await c.get(PREFIX + "/session")
        for _ in range(50):
            if self.app.state.sessions.feed_up:
                return
            await asyncio.sleep(0.01)
        raise AssertionError("the revocation feed never subscribed")

    async def csrf(self, c):
        r = await c.get(PREFIX + "/session")
        assert r.status_code == 200
        return r.json()["csrf_token"]


def run(coro):
    return asyncio.run(coro)


class Recording:
    """Wraps a lookup and records every resolve call."""

    def __init__(self, inner):
        self.inner, self.calls, self.extra = inner, [], []

    async def resolve(self, credential, purpose, *, csrf_token=None, origin=None, sec_fetch_site=None):
        self.calls.append({"purpose": purpose, "csrf_token": csrf_token, "origin": origin})
        self.extra.append({"purpose": purpose, "sec_fetch_site": sec_fetch_site, "origin": origin})
        return await self.inner.resolve(credential, purpose, csrf_token=csrf_token, origin=origin,
                                        sec_fetch_site=sec_fetch_site)

    def revocations(self):
        return self.inner.revocations()


def assert_error(r, status, code=None, retryable=None):
    assert r.status_code == status, r.text
    body = r.json()
    assert set(body) == ERROR_KEYS
    assert isinstance(body["retryable"], bool)
    if code is not None:
        assert body["code"] == code
    if retryable is not None:
        assert body["retryable"] is retryable
    assert r.headers.get("cache-control") == "no-store"


# ---- fail closed on every lookup denial ----

@pytest.mark.parametrize("path", ["/session", "/devices", "/conversations", "/leases/keys"])
def test_core_unavailable_is_503_retryable_and_keeps_the_cookie(path):
    async def go():
        rig = Rig()
        async with rig.client("alice") as c:
            rig.lookup.unavailable = True
            r = await c.get(PREFIX + path)
            assert_error(r, 503, "unavailable", True)
            assert "set-cookie" not in r.headers
    run(go())


def test_core_unavailable_refuses_a_write_and_the_stream():
    async def go():
        rig = Rig()
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            rig.lookup.unavailable = True
            r = await c.post(PREFIX + "/logout", headers={"X-CSRF-Token": token})
            assert_error(r, 503, "unavailable", True)
            assert rig.world.sessions[rig.session.credential].revoked is False
            status, _, raw = await asgi_get_stream(rig.app, PREFIX + "/events",
                                                   {"Cookie": f"{COOKIE}={rig.session.credential}"},
                                                   bound_s=1.0, until_heartbeat=True)
            assert status == 503 and b"heartbeat" not in raw
    run(go())


class Raising:
    def __init__(self, inner, exc=None, delay=None, answer=None):
        self.inner, self.exc, self.delay, self.answer = inner, exc, delay, answer

    async def resolve(self, credential, purpose, **kw):
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.exc:
            raise self.exc
        if self.answer is not None:
            return self.answer(await self.inner.resolve(credential, purpose, **kw))
        return await self.inner.resolve(credential, purpose, **kw)

    def revocations(self):
        return self.inner.revocations()


@pytest.mark.parametrize("kind", ["error", "timeout", "malformed", "unknown_reason", "short_csrf"])
def test_lookup_failures_fail_closed(kind):
    wraps = {
        "error": lambda inner: Raising(inner, exc=RuntimeError("down")),
        "timeout": lambda inner: Raising(inner, delay=0.5),
        "malformed": lambda inner: Raising(inner, answer=lambda a: {"user_id": "x"}),
        "unknown_reason": lambda inner: Raising(inner, answer=lambda a: Denied("maybe")),
        "short_csrf": lambda inner: Raising(inner, answer=lambda a: replace(a, csrf_token="short")),
    }

    async def go():
        rig = Rig(lookup_wrap=wraps[kind], lookup_timeout_s=0.1)
        async with rig.client("alice") as c:
            assert_error(await c.get(PREFIX + "/session"), 503, "unavailable", True)
    run(go())


def _with_caps(**extra):
    return lambda inner: Raising(inner, answer=lambda a: replace(a, capabilities={**a.capabilities, **extra}))


@pytest.mark.parametrize("extra", [{"fleet": "maybe"}, {"admin": None}, {"fleets": "available"}, {"fleet": 1}])
def test_a_caller_with_a_bad_session_role_fails_closed(extra):
    async def go():
        rig = Rig(lookup_wrap=_with_caps(**extra))
        async with rig.client("alice") as c:
            assert_error(await c.get(PREFIX + "/session"), 503, "unavailable", True)
    run(go())


def test_the_session_relays_the_roles_the_core_reports_and_omits_those_it_does_not():
    async def go():
        rig = Rig(lookup_wrap=_with_caps(fleet="available", admin="forbidden"))
        async with rig.client("alice") as c:
            caps = (await c.get(PREFIX + "/session")).json()["capabilities"]
            assert (caps["fleet"], caps["admin"]) == ("available", "forbidden")
        rig = Rig(lookup_wrap=_with_caps(admin="available"))
        async with rig.client("alice") as c:
            caps = (await c.get(PREFIX + "/session")).json()["capabilities"]
            assert caps["admin"] == "available" and "fleet" not in caps
        rig = Rig()  # the two-fleets world names no role: the core omits both, and so does the facade
        async with rig.client("alice") as c:
            caps = (await c.get(PREFIX + "/session")).json()["capabilities"]
            assert not {"fleet", "admin"} & set(caps)
    run(go())


def test_an_expired_caller_is_never_served_and_the_cookie_is_cleared():
    past = datetime.now(timezone.utc) - timedelta(seconds=1)

    async def go():
        rig = Rig(lookup_wrap=lambda inner: Raising(inner, answer=lambda a: replace(a, expires_at=past)))
        async with rig.client("alice") as c:
            r = await c.get(PREFIX + "/devices")
            assert_error(r, 401, "unauthenticated", False)
            assert COOKIE in r.headers.get("set-cookie", "") and "max-age=0" in r.headers["set-cookie"].lower()
    run(go())


@pytest.mark.parametrize("how", ["revoked", "expired", "unknown"])
def test_denials_are_401_and_clear_the_cookie(how):
    async def go():
        rig = Rig()
        async with rig.client("alice") as c:
            s = rig.session
            if how == "revoked":
                s.revoked = True
            elif how == "expired":
                s.expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
            else:
                c.cookies.set(COOKIE, "not-a-session", domain="reader.example.test", path="/")
            r = await c.get(PREFIX + "/session")
            assert_error(r, 401, "unauthenticated", False)
            assert "max-age=0" in r.headers.get("set-cookie", "").lower()
    run(go())


# ---- writes always reach the lookup with their CSRF token and Origin ----

def test_every_write_reaches_the_lookup_with_token_and_origin():
    async def go():
        rig = Rig(lookup_wrap=Recording)
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            await c.get(PREFIX + "/session")  # a cached read
            rig.port.calls.clear()
            r = await c.post(PREFIX + "/leases", headers={"X-CSRF-Token": token})
            assert r.status_code == 200
            r = await c.post(PREFIX + "/leases", headers={"X-CSRF-Token": token})
            assert r.status_code == 200
            assert rig.port.calls == [{"purpose": "write", "csrf_token": token, "origin": SAME_ORIGIN}] * 2
            rig.port.calls.clear()
            r = await c.post(PREFIX + "/logout", headers={"X-CSRF-Token": "w" * 43, "Origin": "https://foreign.example.test"})
            assert_error(r, 403, "origin_rejected")
            assert rig.port.calls == [{"purpose": "write", "csrf_token": "w" * 43, "origin": "https://foreign.example.test"}]
    run(go())


def test_reads_are_cached_briefly_and_dropped_on_logout():
    async def go():
        rig = Rig(lookup_wrap=Recording)
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            await rig.feed_up(c)
            rig.port.calls.clear()
            await c.get(PREFIX + "/devices")
            await c.get(PREFIX + "/devices")
            reads = [x for x in rig.port.calls if x["purpose"] == "read"]
            assert len(reads) == 1  # the second read came from the cache
            assert (await c.post(PREFIX + "/logout", headers={"X-CSRF-Token": token})).status_code == 204
            c.cookies.set(COOKIE, rig.session.credential, domain="reader.example.test", path="/")
            # A plain read goes through the read cache: only a dropped entry makes it ask the lookup and get 401.
            # (The core would refuse the ended session too; the lookup call proves the facade's own drop.)
            rig.port.calls.clear()
            assert_error(await c.get(PREFIX + "/devices"), 401, "unauthenticated")
            assert [x["purpose"] for x in rig.port.calls] == ["read"], "the cached caller was served after logout"
            assert_error(await c.get(PREFIX + "/session"), 401, "unauthenticated")
    run(go())


def test_a_revocation_from_the_feed_drops_the_cached_caller():
    async def go():
        rig = Rig()
        async with rig.client("alice") as c:
            await rig.feed_up(c)
            assert (await c.get(PREFIX + "/session")).status_code == 200  # now cached
            assert rig.session.credential in rig.app.state.sessions._cache
            rig.world.revoke(rig.session)
            await asyncio.sleep(0.05)
            assert_error(await c.get(PREFIX + "/session"), 401, "unauthenticated")
    run(go())


def test_the_cache_bound_is_five_seconds_by_default():
    assert FacadeConfig().lookup_cache_s == 5.0


# ---- Idempotency-Key ----

def _send_body(rig, key="att_k1"):
    w = rig.world
    return {"client_draft_id": "drf_1", "client_attempt_id": key, "identity_id": w.id_of("identities", "alice_id"),
            "target": {"kind": "contact", "id": w.id_of("contacts", "bob")}, "content": {"kind": "text", "text": "hi"}}


@pytest.mark.parametrize("key", [None, "att_other", ""])
def test_idempotency_key_must_equal_the_attempt_id(key):
    async def go():
        rig = Rig()
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            headers = {"X-CSRF-Token": token}
            if key is not None:
                headers["Idempotency-Key"] = key
            r = await c.post(PREFIX + "/send-attempts", headers=headers, json=_send_body(rig))
            assert_error(r, 422, "invalid", False)
            assert rig.world.attempts == {}
            headers["Idempotency-Key"] = "att_k1"
            r = await c.post(PREFIX + "/send-attempts", headers=headers, json=_send_body(rig))
            assert r.status_code == 201
    run(go())


# ---- headers, cookie, errors ----

def test_no_store_on_every_answer():
    async def go():
        rig = Rig()
        async with rig.client("alice") as c:
            for path in ("/health", "/session", "/devices", "/identities", "/conversations", "/contacts",
                         "/channels", "/leases/keys", "/conversations/nope"):
                r = await c.get(PREFIX + path)
                assert r.headers.get("cache-control") == "no-store", path
    run(go())


def test_the_session_cookie_is_host_only_secure_httponly():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            r = await c.post(PREFIX + "/login", json={"email": "alice@example.test"})
            req = r.json()["request_id"]
            code = rig.core.approve_login(req)
            r = await c.get(PREFIX + "/login/" + req)
            assert r.json()["state"] == "approved" and "set-cookie" not in r.headers
            r = await c.post(PREFIX + "/login/" + req + "/confirm", json={"code": code})
            assert r.status_code == 204
            sc = r.headers["set-cookie"]
            attrs = [a.strip().lower() for a in sc.split(";")]
            assert sc.startswith(COOKIE + "=")
            assert "secure" in attrs and "httponly" in attrs and "path=/" in attrs
            assert not any(a.startswith("domain") for a in attrs)
            assert "samesite=strict" in attrs
    run(go())


@pytest.mark.parametrize("origin", [None, "https://foreign.example.test", "null"])
def test_login_needs_the_readers_origin(origin):
    async def go():
        rig = Rig()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=rig.app), base_url=BASE) as c:
            headers = {"Origin": origin} if origin else {}
            r = await c.post(PREFIX + "/login", headers=headers, json={"email": "alice@example.test"})
            assert_error(r, 403, "origin_rejected")
    run(go())


def test_malformed_poll_ids_read_expired():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            r = await c.get(PREFIX + "/login/short")
            assert r.status_code == 200 and r.json() == {"state": "expired"}
    run(go())


@pytest.mark.parametrize("q", ["limit=0", "limit=201", "limit=x", "cursor=" + "c" * 513])
def test_bad_query_parameters_are_422(q):
    async def go():
        rig = Rig()
        async with rig.client("alice") as c:
            assert_error(await c.get(PREFIX + "/devices?" + q), 422, "invalid", False)
    run(go())


def test_a_core_error_the_operation_does_not_declare_is_not_passed_on():
    from mecon_reader_backend.ports import CoreError

    async def go():
        rig = Rig()

        async def conflict(*a, **k):
            raise CoreError("conflict")
        rig.core.list_devices = conflict

        async def forbidden(*a, **k):
            raise CoreError("forbidden")
        rig.core.get_conversation = forbidden
        async with rig.client("alice") as c:
            assert_error(await c.get(PREFIX + "/devices"), 503, "unavailable", True)
            assert_error(await c.get(PREFIX + "/conversations/x"), 404, "not_found", False)
    run(go())


# ---- a core 429 on the list reads (and where it is not declared) ----

@pytest.mark.parametrize("method,path", [("list_conversations", "/conversations"),
                                         ("list_messages", "/conversations/x/messages"),
                                         ("create_lease", None)])
def test_a_core_429_reaches_the_client_with_its_retry_after(method, path):
    async def go():
        rig = Rig()

        async def throttled(*a, **k):
            raise CoreError("throttled", retry_after_s=17)
        setattr(rig.core, method, throttled)
        async with rig.client("alice") as c:
            if path is None:
                r = await c.post(PREFIX + "/leases", headers={"X-CSRF-Token": await rig.csrf(c)})
            else:
                r = await c.get(PREFIX + path)
            assert_error(r, 429, "throttled", True)
            assert r.headers["retry-after"] == "17"
    run(go())


def test_a_core_429_without_retry_after_has_no_header():
    async def go():
        rig = Rig()

        async def throttled(*a, **k):
            raise CoreError("throttled")
        rig.core.list_conversations = throttled
        async with rig.client("alice") as c:
            r = await c.get(PREFIX + "/conversations")
            assert_error(r, 429, "throttled", True)
            assert "retry-after" not in r.headers
    run(go())


def test_a_core_429_on_a_route_that_does_not_declare_it_is_still_a_503():
    # Since Reader API draft 20 every route that reads or writes data through the session declares 429 (an agent
    # token's rate); logout does not.
    async def go():
        rig = Rig()

        async def throttled(*a, **k):
            raise CoreError("throttled", retry_after_s=17)
        rig.core.logout = throttled
        async with rig.client("alice") as c:
            r = await c.post(PREFIX + "/logout", headers={"X-CSRF-Token": await rig.csrf(c)})
            assert_error(r, 503, "unavailable", True)
            assert "retry-after" not in r.headers
    run(go())



def test_a_core_rate_limited_on_a_route_that_does_not_declare_429_is_a_503():
    # Reader API draft 20 declares 429 rate_limited where data is read or written through the session, not on logout.
    async def go():
        rig = Rig()

        async def limited(*a, **k):
            raise CoreError("throttled", "rate_limited", retryable=True, retry_after_s=17)
        rig.core.logout = limited
        async with rig.client("alice") as c:
            r = await c.post(PREFIX + "/logout", headers={"X-CSRF-Token": await rig.csrf(c)})
            assert_error(r, 503, "unavailable", True)
            assert "retry-after" not in r.headers
    run(go())

# ---- the event stream ----

async def _open_stream(rig, cursor_header=None):
    headers = {"Cookie": f"{COOKIE}={rig.session.credential}"}
    if cursor_header:
        headers["Last-Event-ID"] = cursor_header
    return headers


def test_the_stream_closes_on_revocation_without_replaying_anything():
    async def go():
        rig = Rig(heartbeat_s=0.2)
        async with rig.client("alice"):
            pass
        headers = await _open_stream(rig)

        async def revoke_soon():
            await asyncio.sleep(0.4)
            rig.world.revoke(rig.session)
            rig.world.emit({"alice"}, "attempt_status", "att_after_revocation")
        t = asyncio.ensure_future(revoke_soon())
        status, _, raw, ended = await asgi_get_stream(rig.app, PREFIX + "/events", headers, bound_s=3.0,
                                                      until_heartbeat=False)
        await t
        assert status == 200
        assert ended, "the stream stayed open after its session was revoked"
        frames = parse_sse(raw)
        assert frames and frames[-1]["kind"] == "session_revoked" and frames[-1]["resource_id"] is None
        assert [f["kind"] for f in frames].count("session_revoked") == 1  # sent once
        assert not list(schema_validator("EventEnvelope").iter_errors(frames[-1]))
        assert all(f.get("resource_id") != "att_after_revocation" for f in frames)
        assert not raw.rstrip().endswith(b": heartbeat")
        last = [b for b in raw.split(b"\n\n") if b"data:" in b][-1]
        assert not any(ln.startswith(b"id:") for ln in last.split(b"\n")), "the revocation frame is not a resume point"
    run(go())


def test_another_sessions_revocation_leaves_the_stream_open():
    async def go():
        rig = Rig(heartbeat_s=0.2)
        other = rig.world.mint_session("carol")
        async with rig.client("alice"):
            pass
        headers = await _open_stream(rig)

        async def revoke_soon():
            await asyncio.sleep(0.3)
            rig.world.revoke(other)
        t = asyncio.ensure_future(revoke_soon())
        status, _, raw, ended = await asgi_get_stream(rig.app, PREFIX + "/events", headers, bound_s=1.0,
                                                      until_heartbeat=False)
        await t
        assert status == 200 and not ended
        assert raw.count(b": heartbeat") >= 2  # heartbeats repeat while idle
    run(go())


def test_the_stream_closes_once_the_revocation_feed_is_down_too_long():
    class DeadFeed(Recording):
        async def _dead(self):
            raise ConnectionError("feed down")
            yield  # pragma: no cover

        def revocations(self):
            return self._dead()

    async def go():
        rig = Rig(lookup_wrap=DeadFeed, heartbeat_s=0.2, feed_down_close_s=0.3, feed_retry_s=5.0)
        async with rig.client("alice"):
            pass
        headers = await _open_stream(rig)
        status, _, raw, ended = await asgi_get_stream(rig.app, PREFIX + "/events", headers, bound_s=3.0,
                                                      until_heartbeat=False)
        assert status == 200 and ended
    run(go())


def test_new_events_arrive_on_an_open_stream_with_their_cursor_as_id():
    async def go():
        rig = Rig(heartbeat_s=5)
        async with rig.client("alice"):
            pass
        headers = await _open_stream(rig)

        async def later():
            await asyncio.sleep(0.3)
            rig.world.emit({"alice"}, "attempt_status", "att_x")
            rig.world.emit({"carol"}, "attempt_status", "att_carol")
        t = asyncio.ensure_future(later())
        status, _, raw, _ = await asgi_get_stream(rig.app, PREFIX + "/events", headers, bound_s=1.0,
                                                  until_heartbeat=False)
        await t
        frames = parse_sse(raw)
        assert [f["resource_id"] for f in frames] == ["att_x"]
        assert f"id: {frames[0]['event_id']}".encode() in raw
    run(go())


@pytest.mark.parametrize("how", ["unavailable", "revoked_without_feed"])
def test_a_cached_caller_is_not_served_past_the_cache_bound(how):
    async def go():
        rig = Rig(lookup_cache_s=0.05)
        async with rig.client("alice") as c:
            await rig.feed_up(c)
            assert (await c.get(PREFIX + "/session")).status_code == 200
            assert rig.session.credential in rig.app.state.sessions._cache
            if how == "unavailable":
                rig.lookup.unavailable = True
            else:
                rig.world.sessions[rig.session.credential].revoked = True  # the feed never hears of it
            await asyncio.sleep(0.1)
            r = await c.get(PREFIX + "/session")
            assert r.status_code == (503 if how == "unavailable" else 401)
    run(go())


def test_a_cached_caller_is_not_served_past_its_expiry():
    async def go():
        rig = Rig()
        async with rig.client("alice") as c:
            rig.world.sessions[rig.session.credential].expires_at = datetime.now(timezone.utc) + timedelta(seconds=1)
            await rig.feed_up(c)
            assert (await c.get(PREFIX + "/session")).status_code == 200
            assert rig.session.credential in rig.app.state.sessions._cache
            await asyncio.sleep(1.1)
            assert_error(await c.get(PREFIX + "/session"), 401, "unauthenticated")
    run(go())


# ---- session_ref, never the cookie value ----

def test_streams_are_matched_by_session_ref_never_by_cookie_value():
    from mecon_reader_backend.ports import Revocation

    async def go():
        rig = Rig(heartbeat_s=0.2)
        async with rig.client("alice"):
            pass
        cred = rig.session.credential
        ref = rig.world.session_ref(rig.session)
        assert ref not in (cred, rig.session.id) and cred not in ref
        headers = await _open_stream(rig)
        sessions = rig.app.state.sessions
        seen = {}

        async def drive():
            await asyncio.sleep(0.3)
            seen["keys"] = set(sessions._streams)
            for q in rig.world.revocation_queues:
                q.put_nowait(Revocation(cred))  # a revocation naming the cookie value matches nothing
            await asyncio.sleep(0.3)
            seen["open_after_cookie_revocation"] = ref in sessions._streams
            rig.world.revoke(rig.session)
        t = asyncio.ensure_future(drive())
        status, _, raw, ended = await asgi_get_stream(rig.app, PREFIX + "/events", headers, bound_s=3.0,
                                                      until_heartbeat=False)
        await t
        assert seen["keys"] == {ref}
        assert seen["open_after_cookie_revocation"]
        assert status == 200 and ended and parse_sse(raw)[-1]["kind"] == "session_revoked"
    run(go())


# ---- the login Origin is the core's to check: a listed Origin OR Sec-Fetch-Site same-origin ----

OTHER_LISTED = "https://other-reader.example.test"
FOREIGN = "https://foreign.example.test"
ALLOW = (SAME_ORIGIN, OTHER_LISTED)
LOGIN_ORIGIN_MATRIX = [
    # (Origin, Sec-Fetch-Site, accepted)
    (OTHER_LISTED, "cross-site", True),  # the allow-list branch
    (SAME_ORIGIN, None, True),
    (None, "same-origin", True),  # the Sec-Fetch-Site branch
    (FOREIGN, "same-origin", True),
    (SAME_ORIGIN + "/", None, True),  # trailing slash stripped
    (OTHER_LISTED + "//", "cross-site", True),
    (None, None, False),
    (FOREIGN, None, False),
    (FOREIGN, "cross-site", False),
    (None, "cross-site", False),
    (FOREIGN + "/", "same-site", False),
    ("null", None, False),
]
MATRIX_IDS = [f"{o or 'absent'}|{f or 'absent'}|{'accept' if a else 'refuse'}" for o, f, a in LOGIN_ORIGIN_MATRIX]


def _login_rig(precheck):
    rig = Rig(login_origin_precheck=precheck, reader_origins=ALLOW)
    rig.core.login_origins = list(ALLOW)
    calls = []
    inner = rig.core.start_login

    async def recording(email, **kw):
        calls.append(kw)
        return await inner(email, **kw)
    rig.core.start_login = recording
    return rig, calls


async def _post_login(rig, origin, sfs):
    headers = {}
    if origin is not None:
        headers["Origin"] = origin
    if sfs is not None:
        headers["Sec-Fetch-Site"] = sfs
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=rig.app), base_url=BASE) as c:
        return await c.post(PREFIX + "/login", headers=headers, json={"email": "alice@example.test"})


@pytest.mark.parametrize("origin,sfs,accepted", LOGIN_ORIGIN_MATRIX, ids=MATRIX_IDS)
def test_the_core_applies_the_login_origin_rule_on_its_own(origin, sfs, accepted):
    async def go():
        rig, calls = _login_rig(precheck=False)
        r = await _post_login(rig, origin, sfs)
        # every request reached the core, with the client's address (the test transport's peer)
        assert calls == [{"origin": origin, "sec_fetch_site": sfs, "client_address": "127.0.0.1"}]
        if accepted:
            assert r.status_code == 202 and len(rig.world.logins) == 1
        else:
            assert_error(r, 403, "origin_rejected", False)
            assert rig.world.logins == {}
    run(go())


@pytest.mark.parametrize("origin,sfs,accepted", LOGIN_ORIGIN_MATRIX, ids=MATRIX_IDS)
def test_the_facade_precheck_applies_the_same_rule(origin, sfs, accepted):
    async def go():
        rig, calls = _login_rig(precheck=True)
        r = await _post_login(rig, origin, sfs)
        if accepted:
            assert r.status_code == 202, r.text  # the pre-check never refuses what the core accepts
            assert calls == [{"origin": origin, "sec_fetch_site": sfs, "client_address": "127.0.0.1"}]
        else:
            assert_error(r, 403, "origin_rejected", False)
            assert calls == []  # refused by the facade, before the core
    run(go())


def test_the_core_allow_list_defaults_to_the_readers_own_origin():
    async def go():
        rig = Rig(login_origin_precheck=False)
        assert rig.core.login_origins is None
        assert (await _post_login(rig, SAME_ORIGIN + "/", None)).status_code == 202
        assert_error(await _post_login(rig, OTHER_LISTED, None), 403, "origin_rejected")
    run(go())


def test_a_write_is_never_served_from_the_read_cache():
    async def go():
        rig = Rig()
        async with rig.client("alice") as c:
            await rig.feed_up(c)
            assert (await c.get(PREFIX + "/session")).status_code == 200
            assert rig.session.credential in rig.app.state.sessions._cache  # a cached caller exists
            assert_error(await c.post(PREFIX + "/logout"), 403, "csrf_failed")
            assert_error(await c.post(PREFIX + "/leases", headers={"Origin": "https://foreign.example.test"}),
                         403, "origin_rejected")
            assert rig.world.sessions[rig.session.credential].revoked is False
    run(go())


# ---- the core's own session check (contracts/reader-core/v1: 403 session_ended) ----

def test_a_session_the_core_finds_ended_is_401_and_clears_the_cookie():
    """A cached Caller can outlive its session; the core then answers session_ended, never data."""
    async def go():
        rig = Rig()
        async with rig.client("alice") as c:
            await rig.feed_up(c)
            assert (await c.get(PREFIX + "/devices")).status_code == 200  # the Caller is now cached
            rig.session.expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)  # ended core-side only
            r = await c.get(PREFIX + "/devices")
            assert_error(r, 401, "unauthenticated", retryable=False)
            assert "max-age=0" in r.headers.get("set-cookie", "").lower()
    run(go())


def test_a_stream_whose_session_the_core_finds_ended_sends_session_revoked():
    async def go():
        rig = Rig(heartbeat_s=0.2)
        async with rig.client("alice"):
            pass
        headers = await _open_stream(rig)

        async def end_soon():
            await asyncio.sleep(0.4)
            rig.session.expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)  # no revocation item
        t = asyncio.ensure_future(end_soon())
        status, _, raw, ended = await asgi_get_stream(rig.app, PREFIX + "/events", headers, bound_s=3.0,
                                                      until_heartbeat=False)
        await t
        assert status == 200 and ended
        frames = parse_sse(raw)
        assert frames and frames[-1]["kind"] == "session_revoked" and frames[-1]["resource_id"] is None
    run(go())


def test_a_feed_revocation_closes_the_stream_while_the_core_still_answers():
    """The facade's own close, with the core's session re-check out of the way: the revocation item arrives on the
    feed while the core still holds the session live, so only the facade can end the stream."""
    async def go():
        rig = Rig(heartbeat_s=0.2)
        async with rig.client("alice"):
            pass
        headers = await _open_stream(rig)

        async def announce_soon():
            await asyncio.sleep(0.4)
            for q in list(rig.world.revocation_queues):
                q.put_nowait(Revocation(rig.world.session_ref(rig.session)))
        t = asyncio.ensure_future(announce_soon())
        status, _, raw, ended = await asgi_get_stream(rig.app, PREFIX + "/events", headers, bound_s=3.0,
                                                      until_heartbeat=False)
        await t
        assert not rig.session.revoked  # the core never saw it end
        assert status == 200 and ended, "the stream stayed open after the feed announced its revocation"
        frames = parse_sse(raw)
        assert frames and frames[-1]["kind"] == "session_revoked"
    run(go())


# ---- login limits per client address (contracts/reader-core/v1: client_address, 429 rate_limited) ----

@pytest.mark.parametrize("peer,xff,trusted,want", [
    ("198.51.100.7", None, (), "198.51.100.7"),
    ("198.51.100.7", "203.0.113.9", (), "198.51.100.7"),  # an untrusted peer's header is ignored
    ("10.0.0.2", "203.0.113.9", ("10.0.0.0/8",), "203.0.113.9"),
    ("10.0.0.2", "192.0.2.66, 203.0.113.9, 10.0.0.5", ("10.0.0.0/8",), "203.0.113.9"),  # rightmost untrusted
    ("10.0.0.2", "10.0.0.7, 10.0.0.5", ("10.0.0.0/8",), "10.0.0.7"),  # all trusted: the leftmost seen
    ("10.0.0.2", "203.0.113.9, junk", ("10.0.0.0/8",), "10.0.0.2"),  # a hop that is no IP stops the walk
    ("2001:db8::2", "2001:db8:1::9", ("2001:db8::/48",), "2001:db8:1::9"),
    ("testclient", "203.0.113.9", ("10.0.0.0/8",), "0.0.0.0"),
    (None, None, (), "0.0.0.0"),
])
def test_the_client_address_believes_only_trusted_proxies(peer, xff, trusted, want):
    import ipaddress
    from mecon_reader_backend.app import client_address
    nets = tuple(ipaddress.ip_network(n) for n in trusted)
    assert client_address(peer, xff, nets) == want


def _recording_login(rig):
    calls = []
    start, poll = rig.core.start_login, rig.core.poll_login

    async def rec_start(email, **kw):
        calls.append(("start", kw["client_address"]))
        return await start(email, **kw)

    async def rec_poll(rid, **kw):
        calls.append(("poll", kw["client_address"]))
        return await poll(rid, **kw)
    rig.core.start_login, rig.core.poll_login = rec_start, rec_poll
    return calls


@pytest.mark.parametrize("trusted,want", [((), "127.0.0.1"), (("127.0.0.1",), "203.0.113.9")])
def test_login_passes_the_derived_client_address(trusted, want):
    async def go():
        rig = Rig(trusted_proxies=trusted)
        calls = _recording_login(rig)
        async with rig.client() as c:
            r = await c.post(PREFIX + "/login", json={"email": "alice@example.test"},
                             headers={"X-Forwarded-For": "203.0.113.9"})
            assert r.status_code == 202
            await c.get(PREFIX + "/login/" + r.json()["request_id"], headers={"X-Forwarded-For": "203.0.113.9"})
        assert calls == [("start", want), ("poll", want)]
    run(go())


def test_an_x_forwarded_for_from_an_untrusted_peer_is_ignored_and_logged_once_a_minute(caplog):
    async def go():
        rig = Rig()
        calls = _recording_login(rig)
        with caplog.at_level(logging.WARNING, logger="mecon_reader_backend"):
            async with rig.client() as c:
                for _ in range(3):
                    r = await c.post(PREFIX + "/login", json={"email": "alice@example.test"},
                                     headers={"X-Forwarded-For": "203.0.113.9"})
                    assert r.status_code == 202
                await c.post(PREFIX + "/login", json={"email": "alice@example.test"})
        assert calls == [("start", "127.0.0.1")] * 4
        lines = [r.getMessage() for r in caplog.records if "X-Forwarded-For" in r.getMessage()]
        assert len(lines) == 1 and "203.0.113.9" not in lines[0]
    run(go())


def test_the_facade_refuses_to_start_with_insecure_cookies_outside_test_mode():
    from mecon_reader_backend.app import FacadeConfig, create_app
    rig = Rig()
    with pytest.raises(ValueError, match="cookie_secure"):
        create_app(rig.lookup, rig.core, FacadeConfig(cookie_secure=False))
    create_app(rig.lookup, rig.core, FacadeConfig(cookie_secure=False, test_mode=True))  # a local test may


def test_a_core_login_limit_is_answered_as_an_ordinary_202_and_pending():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            r = await c.post(PREFIX + "/login", json={"email": "alice@example.test"})
            assert r.status_code == 202
            rid = r.json()["request_id"]
            rig.core.exhaust_login_limit("127.0.0.1")
            r2 = await c.post(PREFIX + "/login", json={"email": "alice@example.test"})
            assert r2.status_code == 202, r2.text  # no throttling oracle
            assert not list(schema_validator("LoginStarted").iter_errors(r2.json()))
            assert set(r2.json()) == set(r.json())
            assert r2.json()["request_id"] not in rig.world.logins  # nothing started, no mail
            p = await c.get(PREFIX + "/login/" + rid)
            assert p.status_code == 200 and p.json()["state"] == "pending"
    run(go())


def test_a_send_to_an_identity_the_core_does_not_show_is_404_not_found():
    """The core answers one 404 for a foreign or missing identity; the document now declares 404 for a send, so the
    browser gets that definite 404 (it got 403 while the send did not declare one), never 503."""
    async def go():
        rig = Rig()
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            body = {"client_draft_id": "drf_x", "client_attempt_id": "att_x", "identity_id": "idn_synthetic_missing",
                    "target": {"kind": "contact", "id": "cnt_synthetic_missing"},
                    "content": {"kind": "text", "text": "x"}}
            r = await c.post(PREFIX + "/send-attempts", json=body,
                             headers={"X-CSRF-Token": token, "Idempotency-Key": "att_x"})
            assert_error(r, 404, "not_found", False)
    run(go())


# ---- the per-user cap on concurrent event streams (the facade's, since it holds them) ----

def _hold(rig, headers, bound_s):
    return asyncio.ensure_future(asgi_get_stream(rig.app, PREFIX + "/events", headers, bound_s=bound_s,
                                                 until_heartbeat=False))


def test_over_the_stream_cap_the_oldest_ends_and_the_newest_is_served():
    async def go():
        rig = Rig(heartbeat_s=0.2)  # the default cap, 5
        async with rig.client("carol"):
            pass
        carol = await _open_stream(rig)
        async with rig.client("alice"):
            pass
        alice = await _open_stream(rig)
        held = []
        for _ in range(5):
            held.append(_hold(rig, alice, 2.5))
            await asyncio.sleep(0.1)  # opened in order: held[0] is the oldest
        other = _hold(rig, carol, 2.5)
        await asyncio.sleep(0.1)
        sixth = _hold(rig, alice, 1.0)
        first = await asyncio.wait_for(asyncio.shield(held[0]), 1.5)  # ends long before its own bound
        status, _, raw, ended = first
        assert status == 200 and ended, "the oldest stream was not ended"
        assert b"session_revoked" not in raw  # closed cleanly, never as a sign-out
        status, _, _, ended = await sixth
        assert status == 200 and not ended  # the newest is served, nothing refused
        for h in held[1:]:
            assert (await h)[3] is False, "a stream other than the oldest was ended"
        assert (await other)[3] is False  # another user's stream is unaffected
    run(go())


def test_a_closed_stream_frees_its_place_under_the_cap():
    async def go():
        rig = Rig(heartbeat_s=0.2, max_streams_per_user=2)
        async with rig.client("alice"):
            pass
        alice = await _open_stream(rig)
        oldest = _hold(rig, alice, 2.5)
        await asyncio.sleep(0.1)
        await asyncio.wait_for(_hold(rig, alice, 0.3), 3)  # the newest closes on its own
        await asyncio.sleep(0.1)
        third = _hold(rig, alice, 0.8)
        assert (await third)[0] == 200
        status, _, _, ended = await oldest
        assert status == 200 and not ended, "a freed place was still counted: the oldest stream was ended"
    run(go())


def test_the_stream_cap_defaults_to_five():
    assert FacadeConfig().max_streams_per_user == 5


def test_identities_can_send_follows_the_send_switch():
    """can_send is true only while sending is on; the identity stays listed whatever the switch says."""
    async def go(sending):
        rig = Rig()
        rig.world.switches["sending"] = sending
        async with rig.client("alice") as c:
            r = await c.get(PREFIX + "/identities")
            assert r.status_code == 200
            return [i["can_send"] for i in r.json()["items"]]

    on = run(go("on"))
    assert on and any(on)
    assert run(go("off")) == [False] * len(on)


# ---- the chat send extensions: GET /send-options and POST /local-send-reports ----

class CoreSpy:
    """The fake core, recording the calls of the two extension operations and raising a chosen refusal on them."""

    def __init__(self, inner, raises=None, answer=None):
        self.inner, self.raises, self.answer, self.calls = inner, raises, answer, []

    def __getattr__(self, name):
        return getattr(self.inner, name)

    async def get_send_options(self, caller, identity_id, target, scope_id):
        self.calls.append(("get_send_options", identity_id, target, scope_id))
        if self.raises:
            raise self.raises
        return await self.inner.get_send_options(caller, identity_id, target, scope_id)

    async def report_local_send(self, caller, report):
        self.calls.append(("report_local_send", report))
        if self.raises:
            raise self.raises
        return await self.inner.report_local_send(caller, report)


class ExtRig(Rig):
    """The chat-send world (region scopes: the fake lookup says `send_extensions` is `available`)."""

    def __init__(self, lookup_wrap=None, core_raises=None, **cfg):
        self.world, self.lookup, inner = build(WORLDS["worlds"]["chat-send"])
        self.world.reader_origins = (SAME_ORIGIN,)
        self.core = CoreSpy(inner, core_raises)
        self.port = lookup_wrap(self.lookup) if lookup_wrap else self.lookup
        cfg.setdefault("reader_origins", (SAME_ORIGIN,))
        self.app = create_app(self.port, self.core, FacadeConfig(**cfg))

    async def ids(self, c):
        idns = {i["display_name"]: i["id"] for i in (await c.get(PREFIX + "/identities")).json()["items"]}
        contacts = {i["display_name"]: i["id"] for i in (await c.get(PREFIX + "/contacts")).json()["items"]}
        return idns["Alice (synthetic)"], contacts["Bob (synthetic)"]

    @staticmethod
    def report(me, bob, **kw):
        return dict({"client_draft_id": "drf_x", "client_attempt_id": "att_x", "identity_id": me,
                     "target": {"kind": "contact", "id": bob}, "content": {"kind": "text", "text": "hi"},
                     "local_path": "ble", "status": "transmitted", "sent_at": "2030-01-01T00:00:00Z"}, **kw)


def _ext_caps(**caps):
    """A lookup whose caller carries exactly these `send_extensions` states; None drops the member."""
    def wrap(inner):
        def answer(a):
            c = {k: v for k, v in a.capabilities.items() if k != "send_extensions"}
            if caps.get("send_extensions") is not None:
                c["send_extensions"] = caps["send_extensions"]
            return replace(a, capabilities=c)
        return Raising(inner, answer=answer)
    return wrap


@pytest.mark.parametrize("state", ["available", "unavailable", "forbidden", None])
def test_the_session_reports_send_extensions_exactly_as_the_core_sends_it_and_omits_it_when_absent(state):
    async def go():
        rig = ExtRig(lookup_wrap=_ext_caps(send_extensions=state))
        async with rig.client("alice") as c:
            caps = (await c.get(PREFIX + "/session")).json()["capabilities"]
            if state is None:
                assert "send_extensions" not in caps
            else:
                assert caps["send_extensions"] == state
    run(go())


@pytest.mark.parametrize("value", ["maybe", None, 1, True])
def test_a_caller_with_a_bad_send_extensions_state_fails_closed(value):
    async def go():
        rig = ExtRig(lookup_wrap=lambda inner: Raising(inner, answer=lambda a: replace(
            a, capabilities={**a.capabilities, "send_extensions": value})))
        async with rig.client("alice") as c:
            assert_error(await c.get(PREFIX + "/session"), 503, "unavailable", True)
    run(go())


@pytest.mark.parametrize("state", ["unavailable", "forbidden", None])
def test_the_routes_answer_404_after_the_session_unless_the_capability_is_available(state):
    async def go():
        rig = ExtRig(lookup_wrap=_ext_caps(send_extensions=state))
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            me, bob = await rig.ids(c)
            r = await c.get(PREFIX + "/send-options", params={"identity_id": me, "target_kind": "contact", "target_id": bob})
            assert_error(r, 404, "not_found", False)
            hdr = {"X-CSRF-Token": token, "Idempotency-Key": "att_x"}
            r = await c.post(PREFIX + "/local-send-reports", json=rig.report(me, bob), headers=hdr)
            assert_error(r, 404, "not_found", False)
            # not even validated: a body that would be 422 is 404 while the extensions are not served
            r = await c.post(PREFIX + "/local-send-reports", json={"nope": 1}, headers=hdr)
            assert_error(r, 404, "not_found", False)
            r = await c.get(PREFIX + "/send-options")
            assert_error(r, 404, "not_found", False)
            assert rig.core.calls == []
        async with rig.client() as anon:  # the session comes first
            assert_error(await anon.get(PREFIX + "/send-options"), 401, "unauthenticated", False)
    run(go())


def test_the_options_are_validated_then_forwarded_and_answered_unchanged():
    async def go():
        rig = ExtRig()
        async with rig.client("alice") as c:
            me, bob = await rig.ids(c)
            q = {"identity_id": me, "target_kind": "contact", "target_id": bob}
            r = await c.get(PREFIX + "/send-options", params=q)
            assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
            assert not list(schema_validator("SendOptions").iter_errors(r.json()))
            assert rig.core.calls == [("get_send_options", me, {"kind": "contact", "id": bob}, None)]
            scope = r.json()["scopes"][0]["id"]
            r = await c.get(PREFIX + "/send-options", params=dict(q, scope_id=scope))
            assert r.status_code == 200 and rig.core.calls[-1][3] == scope
            before = len(rig.core.calls)
            for bad in ({}, {"identity_id": me}, dict(q, target_kind="room"), dict(q, identity_id="x" * 129),
                        dict(q, target_id=""), dict(q, scope_id="x" * 129)):
                assert_error(await c.get(PREFIX + "/send-options", params=bad), 422, "invalid", False)
            assert len(rig.core.calls) == before  # a request that breaks the schema never reaches the core
    run(go())


def test_the_report_is_validated_and_the_idempotency_key_must_equal_the_attempt_id_before_the_core_is_called():
    async def go():
        rig = ExtRig()
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            me, bob = await rig.ids(c)
            good = rig.report(me, bob)

            async def post(body, key="att_x", csrf=token):
                hdr = {"Idempotency-Key": key} if key is not None else {}
                if csrf:
                    hdr["X-CSRF-Token"] = csrf
                return await c.post(PREFIX + "/local-send-reports", json=body, headers=hdr)
            for r in (await post(good, key=None), await post(good, key="att_other"), await post(good, key=""),
                      await post(good, key="x" * 129), await post(dict(good, packet_hash="xyz")),
                      await post(dict(good, packet_hash="0123456789abcdeg")), await post(dict(good, status="sent")),
                      await post(dict(good, local_path="nfc")), await post(dict(good, sent_at="yesterday")),
                      await post({k: v for k, v in good.items() if k != "content"}),
                      await post(dict(good, surprise=1)), await post(dict(good, target={"kind": "room", "id": bob})),
                      await post(dict(good, content={"kind": "text", "text": ""}))):
                assert_error(r, 422, "invalid", False)
            assert rig.core.calls == []
            r = await post(good, csrf=None)  # a write needs the CSRF token, before anything else
            assert_error(r, 403, "csrf_failed", False)
            r = await post(dict(good, packet_hash="0123456789abcdef"))
            assert r.status_code == 201 and rig.core.calls[-1][1]["packet_hash"] == "0123456789abcdef"
            assert not list(schema_validator("LocalSendRecord").iter_errors(r.json()))
            r = await post(dict(good, packet_hash="0123456789abcdef"))
            assert r.status_code == 200  # an idempotent repeat answers 200
    run(go())


@pytest.mark.parametrize("op,exc,status,code,retryable", [
    ("options", CoreError("not_found"), 404, "not_found", False),
    ("options", CoreError("invalid", "scope_not_available"), 422, "scope_not_available", False),
    ("options", CoreError("forbidden", "session_ended"), 401, "unauthenticated", False),
    ("options", CoreError("unavailable", "core_unavailable"), 503, "unavailable", True),
    ("options", CoreError("throttled", "throttled", retry_after_s=3), 503, "unavailable", True),  # no limit of its own
    ("report", CoreError("not_found"), 404, "not_found", False),
    ("report", CoreError("forbidden", "identity_receive_only"), 403, "identity_receive_only", False),
    ("report", CoreError("forbidden", "identity_device_absent"), 403, "identity_device_absent", False),
    ("report", CoreError("conflict", "path_conflict"), 409, "path_conflict", False),
    ("report", CoreError("conflict", "conflict"), 409, "conflict", False),
    ("report", CoreError("invalid", "invalid"), 422, "invalid", False),
    ("report", CoreError("throttled", "throttled", retry_after_s=7), 429, "throttled", True),
    ("report", CoreError("forbidden", "session_ended"), 401, "unauthenticated", False),
    ("report", CoreError("unavailable", "core_unavailable"), 503, "unavailable", True),
    ("report", CoreError("gone", "cursor_expired"), 503, "unavailable", True),  # a status the operation does not declare
])
def test_the_core_status_and_code_are_relayed_unchanged_where_the_operation_declares_them(op, exc, status, code, retryable):
    async def go():
        rig = ExtRig(core_raises=exc)
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            me, bob = await rig.ids(c)
            if op == "options":
                r = await c.get(PREFIX + "/send-options", params={"identity_id": me, "target_kind": "contact", "target_id": bob})
            else:
                r = await c.post(PREFIX + "/local-send-reports", json=rig.report(me, bob),
                                 headers={"X-CSRF-Token": token, "Idempotency-Key": "att_x"})
            assert_error(r, status, code, retryable)
            if exc.retry_after_s and status == 429:
                assert r.headers["retry-after"] == "7"
    run(go())


def test_the_extension_members_of_identities_attempts_and_messages_reach_the_browser_untouched():
    async def go():
        rig = ExtRig()
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            me, bob = await rig.ids(c)
            idns = (await c.get(PREFIX + "/identities")).json()["items"]
            assert {"primary", "send_authorization", "paths"} <= set(idns[0])
            body = {"client_draft_id": "drf_y", "client_attempt_id": "att_y", "identity_id": me,
                    "target": {"kind": "contact", "id": bob}, "content": {"kind": "text", "text": "yo"}}
            r = await c.post(PREFIX + "/send-attempts", json=body, headers={"X-CSRF-Token": token, "Idempotency-Key": "att_y"})
            assert r.status_code == 201 and "scope_id" in r.json()
            convs = (await c.get(PREFIX + "/conversations")).json()["items"]
            cid = next(x["id"] for x in convs if x["target"]["id"] == bob and x["identity_id"] == me)
            msgs = (await c.get(PREFIX + f"/conversations/{cid}/messages")).json()["items"]
            sent = next(m for m in msgs if m["content"]["text"] == "yo")
            assert sent["packet_hash"] and sent["heard"] == {"count": 0, "first_heard_at": None}
    run(go())


# ---- contact and channel writes ----

WRITE_OPS = ["add_contact", "update_contact", "remove_contact", "list_channel_catalogue", "add_channel",
             "leave_channel", "create_channel_invite", "get_device_write"]


class WritesSpy:
    """The fake core, recording the eight write operations and raising a chosen refusal on them."""

    def __init__(self, inner, raises=None):
        self.inner, self.raises, self.calls = inner, raises, []

    def __getattr__(self, name):
        attr = getattr(self.inner, name)
        if name not in WRITE_OPS:
            return attr

        async def call(*args):
            self.calls.append((name, *args[1:]))
            if self.raises:
                raise self.raises
            return await attr(*args)
        return call


class WritesRig(Rig):
    def __init__(self, lookup_wrap=None, core_raises=None, **cfg):
        self.world, self.lookup, inner = build(WORLDS["worlds"]["contact-channel-writes"])
        self.world.reader_origins = (SAME_ORIGIN,)
        self.core = WritesSpy(inner, core_raises)
        self.port = lookup_wrap(self.lookup) if lookup_wrap else self.lookup
        cfg.setdefault("reader_origins", (SAME_ORIGIN,))
        self.app = create_app(self.port, self.core, FacadeConfig(**cfg))

    async def me(self, c):
        idns = {i["display_name"]: i["id"] for i in (await c.get(PREFIX + "/identities")).json()["items"]}
        return idns[next(n for n in idns if n.startswith("Alice"))]


def _write_caps(value, name="contact_channel_writes"):
    def wrap(inner):
        def answer(a):
            c = {k: v for k, v in a.capabilities.items() if k != name}
            if value is not None:
                c[name] = value
            return replace(a, capabilities=c)
        return Raising(inner, answer=answer)
    return wrap


def _all_write_requests(c, token, me):
    """Every write route once, with a body that is valid for it: (label, request factory)."""
    hdr = {"X-CSRF-Token": token, "Idempotency-Key": "idk_t1"}
    key = "9f" * 16
    return [
        ("addContact", lambda: c.post(PREFIX + "/contacts", headers=hdr, json={
            "identity_id": me, "source": {"kind": "contact", "contact_id": "cnt_x"}})),
        ("updateContact", lambda: c.patch(PREFIX + "/contacts/cnt_x", headers={"X-CSRF-Token": token},
                                          json={"label": "L"})),
        ("removeContact", lambda: c.delete(PREFIX + "/contacts/cnt_x", headers=hdr, params={"identity_id": me})),
        ("listChannelCatalogue", lambda: c.get(PREFIX + "/channel-catalogue")),
        ("addChannel", lambda: c.post(PREFIX + "/channels", headers=hdr, json={
            "identity_id": me, "source": {"kind": "key", "name": "X", "key": key}})),
        ("leaveChannel", lambda: c.delete(PREFIX + "/channels/chn_x", headers=hdr, params={"identity_id": me})),
        ("createChannelInvite", lambda: c.post(PREFIX + "/channels/chn_x/invites", headers={"X-CSRF-Token": token})),
        ("getDeviceWrite", lambda: c.get(PREFIX + "/device-writes/dwr_x")),
    ]


@pytest.mark.parametrize("state", ["available", "unavailable", "forbidden", None])
def test_the_session_reports_contact_channel_writes_exactly_as_the_core_sends_it_and_omits_it_when_absent(state):
    async def go():
        rig = WritesRig(lookup_wrap=_write_caps(state))
        async with rig.client("alice") as c:
            caps = (await c.get(PREFIX + "/session")).json()["capabilities"]
            if state is None:
                assert "contact_channel_writes" not in caps
            else:
                assert caps["contact_channel_writes"] == state
    run(go())


@pytest.mark.parametrize("value", ["maybe", None, 1, True])
def test_a_caller_with_a_bad_contact_channel_writes_state_fails_closed(value):
    async def go():
        rig = WritesRig(lookup_wrap=lambda inner: Raising(inner, answer=lambda a: replace(
            a, capabilities={**a.capabilities, "contact_channel_writes": value})))
        async with rig.client("alice") as c:
            assert_error(await c.get(PREFIX + "/session"), 503, "unavailable", True)
    run(go())


@pytest.mark.parametrize("state", ["unavailable", "forbidden", None])
def test_every_write_route_answers_404_after_the_session_unless_the_capability_is_available(state):
    async def go():
        rig = WritesRig(lookup_wrap=_write_caps(state))
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            me = await rig.me(c)
            for label, send in _all_write_requests(c, token, me):
                assert_error(await send(), 404, "not_found", False)
            hdr = {"X-CSRF-Token": token, "Idempotency-Key": "idk_t1"}
            # not even validated: a body that would be 422 is 404 while the writes are not served
            assert_error(await c.post(PREFIX + "/contacts", json={"nope": 1}, headers=hdr), 404, "not_found", False)
            assert_error(await c.post(PREFIX + "/channels", json={"nope": 1}, headers=hdr), 404, "not_found", False)
            assert rig.core.calls == []
        async with rig.client() as anon:  # the session comes first
            assert_error(await anon.get(PREFIX + "/channel-catalogue"), 401, "unauthenticated", False)
    run(go())


def test_the_writes_are_forwarded_with_the_key_and_the_body_and_answered_as_the_core_did():
    async def go():
        rig = WritesRig()
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            me = await rig.me(c)
            hdr = {"X-CSRF-Token": token, "Idempotency-Key": "idk_t1"}
            contacts = {i["display_name"]: i["id"] for i in (await c.get(PREFIX + "/contacts")).json()["items"]}
            fay = next(v for k, v in contacts.items() if k.startswith("Fay"))
            body = {"identity_id": me, "source": {"kind": "contact", "contact_id": fay}}
            r = await c.post(PREFIX + "/contacts", json=body, headers=hdr)
            assert r.status_code == 201 and r.headers["cache-control"] == "no-store"
            assert not list(schema_validator("ContactWrite").iter_errors(r.json()))
            assert rig.core.calls[-1][:3] == ("add_contact", "idk_t1", body)
            r2 = await c.post(PREFIX + "/contacts", json=body, headers=hdr)
            assert r2.status_code == 200 and r2.json() == r.json()  # the same request again: the same write, 200
            r = await c.get(PREFIX + "/device-writes/" + r.json()["device_write"]["id"])
            assert r.status_code == 200 and not list(schema_validator("DeviceWrite").iter_errors(r.json()))
            r = await c.get(PREFIX + "/channel-catalogue")
            assert r.status_code == 200 and not list(schema_validator("ChannelCatalogue").iter_errors(r.json()))
            assert rig.core.calls[-1] == ("list_channel_catalogue",)
    run(go())


def test_the_write_requests_are_validated_before_the_core_is_called():
    async def go():
        rig = WritesRig()
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            me = await rig.me(c)
            hdr = {"X-CSRF-Token": token, "Idempotency-Key": "idk_t1"}
            nokey = {"X-CSRF-Token": token}
            key = "9f" * 16
            contact = {"identity_id": me, "source": {"kind": "contact", "contact_id": "c"}}
            bad = [
                c.post(PREFIX + "/contacts", headers=nokey, json=contact),
                c.post(PREFIX + "/contacts", headers=dict(hdr, **{"Idempotency-Key": ""}), json=contact),
                c.post(PREFIX + "/contacts", headers=hdr, json={"identity_id": me, "source": {"kind": "node", "id": "x"}}),
                c.post(PREFIX + "/contacts", headers=hdr, json={"identity_id": me, "source": {"kind": "link"}}),
                c.post(PREFIX + "/contacts", headers=hdr, json=dict(contact, x=1)),
                c.patch(PREFIX + "/contacts/c", headers=nokey, json={}),
                c.patch(PREFIX + "/contacts/c", headers=nokey, json={"label": "a", "favourite": "yes"}),
                c.delete(PREFIX + "/contacts/c", headers=hdr),
                c.delete(PREFIX + "/contacts/c", headers=nokey, params={"identity_id": me}),
                c.post(PREFIX + "/channels", headers=hdr, json={"identity_id": me, "source": {"kind": "key", "name": "X", "key": "zz"}}),
                c.post(PREFIX + "/channels", headers=hdr, json={"identity_id": me, "source": {"kind": "key", "name": "X", "key": key, "slot": 4}}),
                c.delete(PREFIX + "/channels/chn_x", headers=hdr),
                c.post(PREFIX + "/channels/chn_x/invites", headers=nokey, json={"max_uses": 0}),
                c.post(PREFIX + "/channels/chn_x/invites", headers=nokey, json={"expires_in_s": 604801}),
            ]
            for r in bad:
                assert_error(await r, 422, "invalid", False)
            assert rig.core.calls == []
            r = await c.post(PREFIX + "/contacts", headers={"Idempotency-Key": "idk_t1"}, json=contact)
            assert_error(r, 403, "csrf_failed", False)
            assert rig.core.calls == []
    run(go())


@pytest.mark.parametrize("exc,status,code,retryable", [
    (CoreError("not_found"), 404, "not_found", False),
    (CoreError("forbidden", "session_ended"), 401, "unauthenticated", False),
    (CoreError("forbidden", "identity_receive_only"), 403, "identity_receive_only", False),
    (CoreError("forbidden", "identity_device_absent"), 403, "identity_device_absent", False),
    (CoreError("conflict", "conflict"), 409, "conflict", False),
    (CoreError("conflict", "already_held"), 409, "already_held", False),
    (CoreError("invalid", "invalid_link"), 422, "invalid_link", False),
    (CoreError("unavailable", "core_unavailable"), 503, "unavailable", True),
    (CoreError("gone", "cursor_expired"), 503, "unavailable", True),  # a status the operation does not declare
])
def test_the_core_status_and_code_of_a_contact_add_are_relayed_unchanged(exc, status, code, retryable):
    async def go():
        rig = WritesRig(core_raises=exc)
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            me = await rig.me(c)
            r = await c.post(PREFIX + "/contacts", headers={"X-CSRF-Token": token, "Idempotency-Key": "idk_t1"},
                             json={"identity_id": me, "source": {"kind": "contact", "contact_id": "cnt_x"}})
            assert_error(r, status, code, retryable)
    run(go())


def test_a_throttled_invite_relays_retry_after_and_no_other_write_declares_throttling():
    async def go():
        rig = WritesRig(core_raises=CoreError("throttled", "throttled", retry_after_s=7))
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            r = await c.post(PREFIX + "/channels/chn_x/invites", headers={"X-CSRF-Token": token})
            assert_error(r, 429, "throttled", True)
            assert r.headers["retry-after"] == "7"
            r = await c.get(PREFIX + "/channel-catalogue")
            assert_error(r, 503, "unavailable", True)
    run(go())


@pytest.mark.parametrize("exc", [
    CoreError("unavailable", "core_unavailable"), CoreError("invalid", "invalid_link"),
    CoreError("conflict", "already_member"), CoreError("not_found"), CoreError("forbidden", "channel_not_shareable"),
])
def test_no_answer_the_facade_composes_carries_a_channel_key(exc):
    """The key of a channel is write-only: whatever the facade answers by itself, it never echoes it."""
    key = "5a" * 16

    async def go():
        rig = WritesRig(core_raises=exc)
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            me = await rig.me(c)
            hdr = {"X-CSRF-Token": token, "Idempotency-Key": "idk_t1"}
            src = {"kind": "key", "name": "X", "key": key}
            answers = [
                await c.post(PREFIX + "/channels", headers=hdr, json={"identity_id": me, "source": dict(src, slot=99)}),
                await c.post(PREFIX + "/channels", headers=hdr, json={"identity_id": me, "source": src}),
                await c.post(PREFIX + "/channels", headers=hdr, json={"identity_id": me, "source": src, "extra": key}),
                await c.post(PREFIX + "/channels", headers={"X-CSRF-Token": token}, json={"identity_id": me, "source": src}),
            ]
            for r in answers:
                assert r.status_code >= 400
                assert key not in r.text and key not in json.dumps(dict(r.headers))
    run(go())


# ---- Web Push ----

PUSH_OPS = ["get_push_key", "list_push_subscriptions", "create_push_subscription", "delete_push_subscription",
            "test_push_subscription", "get_push_preferences", "update_push_preferences"]
ENDPOINT = "https://push.example.test/send/secret-path-0f3a9b"  # a made-up endpoint: its path is the secret
# A real P-256 point, public and test-only: the private scalar is SHA-256("mecon-backend public test key: push
# subscription a") mod n, the key of contracts/reader-api/v1/cases/push.json.
P256DH = "BHNjNJgPWxZTziLOOZ0f2tinUnw0cYcR7mIY5-LAAhHwzu08Pd8tdalBcTFF7-YJvL2UprYsK_ALGrYbwOrW0Gk"
AUTH = "S" * 21 + "Z"
SUB = {"endpoint": ENDPOINT, "keys": {"p256dh": P256DH, "auth": AUTH}}
SECRETS = (ENDPOINT, "secret-path-0f3a9b", P256DH, AUTH)


class PushSpy:
    """The fake core, recording the seven Web Push operations and raising a chosen refusal on them."""

    def __init__(self, inner, raises=None):
        self.inner, self.raises, self.calls = inner, raises, []

    def __getattr__(self, name):
        attr = getattr(self.inner, name)
        if name not in PUSH_OPS:
            return attr

        async def call(*args):
            self.calls.append((name, *args[1:]))
            if self.raises:
                raise self.raises
            return await attr(*args)
        return call


class PushRig(Rig):
    """The web-push world: the fake lookup says `web_push` is `available`."""

    def __init__(self, lookup_wrap=None, core_raises=None, **cfg):
        self.world, self.lookup, inner = build(WORLDS["worlds"]["web-push"])
        self.world.reader_origins = (SAME_ORIGIN,)
        self.core = PushSpy(inner, core_raises)
        self.port = lookup_wrap(self.lookup) if lookup_wrap else self.lookup
        cfg.setdefault("reader_origins", (SAME_ORIGIN,))
        self.app = create_app(self.port, self.core, FacadeConfig(**cfg))


def _all_push_requests(c, token):
    """Every Web Push route once, with a body that is valid for it: (label, request factory)."""
    hdr = {"X-CSRF-Token": token}
    return [
        ("getPushKey", lambda: c.get(PREFIX + "/push/key")),
        ("listPushSubscriptions", lambda: c.get(PREFIX + "/push/subscriptions")),
        ("createPushSubscription", lambda: c.post(PREFIX + "/push/subscriptions", headers=hdr, json=SUB)),
        ("deletePushSubscription", lambda: c.delete(PREFIX + "/push/subscriptions/psub_x", headers=hdr)),
        ("testPushSubscription", lambda: c.post(PREFIX + "/push/subscriptions/psub_x/test", headers=hdr)),
        ("getPushPreferences", lambda: c.get(PREFIX + "/push/preferences")),
        ("updatePushPreferences", lambda: c.patch(PREFIX + "/push/preferences", headers=hdr, json={"direct": False})),
    ]


@pytest.mark.parametrize("state", ["available", "unavailable", "forbidden", None])
def test_the_session_reports_web_push_exactly_as_the_core_sends_it_and_omits_it_when_absent(state):
    async def go():
        rig = PushRig(lookup_wrap=_write_caps(state, "web_push"))
        async with rig.client("alice") as c:
            caps = (await c.get(PREFIX + "/session")).json()["capabilities"]
            if state is None:
                assert "web_push" not in caps
            else:
                assert caps["web_push"] == state
    run(go())


@pytest.mark.parametrize("value", ["maybe", None, 1, True])
def test_a_caller_with_a_bad_web_push_state_fails_closed(value):
    async def go():
        rig = PushRig(lookup_wrap=lambda inner: Raising(inner, answer=lambda a: replace(
            a, capabilities={**a.capabilities, "web_push": value})))
        async with rig.client("alice") as c:
            assert_error(await c.get(PREFIX + "/session"), 503, "unavailable", True)
    run(go())


@pytest.mark.parametrize("state", ["unavailable", "forbidden", None])
def test_every_web_push_route_answers_404_after_the_session_unless_the_capability_is_available(state):
    async def go():
        rig = PushRig(lookup_wrap=_write_caps(state, "web_push"))
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            for label, send in _all_push_requests(c, token):
                assert_error(await send(), 404, "not_found", False)
            # not even validated: a body that would be 422 is 404 while Web Push is not served
            assert_error(await c.post(PREFIX + "/push/subscriptions", json={"nope": 1}, headers={"X-CSRF-Token": token}),
                         404, "not_found", False)
            assert_error(await c.patch(PREFIX + "/push/preferences", json={}, headers={"X-CSRF-Token": token}),
                         404, "not_found", False)
            assert rig.core.calls == []
        async with rig.client() as anon:  # the session comes first
            assert_error(await anon.get(PREFIX + "/push/key"), 401, "unauthenticated", False)
    run(go())


def test_the_push_routes_are_forwarded_with_the_body_and_answered_as_the_core_did():
    async def go():
        rig = PushRig()
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            hdr = {"X-CSRF-Token": token}
            r = await c.get(PREFIX + "/push/key")
            assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
            assert not list(schema_validator("PushKey").iter_errors(r.json()))
            key_id = r.json()["key_id"]
            body = dict(SUB, key_id=key_id)
            r = await c.post(PREFIX + "/push/subscriptions", json=body, headers=hdr)
            assert r.status_code == 201 and not list(schema_validator("PushSubscription").iter_errors(r.json()))
            assert rig.core.calls[-1][:2] == ("create_push_subscription", body)
            sid = r.json()["id"]
            r2 = await c.post(PREFIX + "/push/subscriptions", json=body, headers=hdr)
            assert r2.status_code == 200 and r2.json()["id"] == sid  # the same endpoint again: the same subscription
            r = await c.get(PREFIX + "/push/subscriptions")
            assert r.status_code == 200 and [i["id"] for i in r.json()["items"]] == [sid]
            assert not list(schema_validator("PushSubscriptionList").iter_errors(r.json()))
            r = await c.post(PREFIX + f"/push/subscriptions/{sid}/test", headers=hdr)
            assert r.status_code == 202 and not list(schema_validator("PushTestResult").iter_errors(r.json()))
            assert rig.core.calls[-1] == ("test_push_subscription", sid)
            r = await c.patch(PREFIX + "/push/preferences", json={"channels": True, "expected_revision": 0}, headers=hdr)
            assert r.status_code == 200 and r.json()["revision"] == 1
            assert rig.core.calls[-1] == ("update_push_preferences", {"channels": True, "expected_revision": 0})
            r = await c.get(PREFIX + "/push/preferences")
            assert r.status_code == 200 and not list(schema_validator("PushPreferences").iter_errors(r.json()))
            r = await c.delete(PREFIX + f"/push/subscriptions/{sid}", headers=hdr)
            assert r.status_code == 204 and r.content == b""
            assert_error(await c.delete(PREFIX + f"/push/subscriptions/{sid}", headers=hdr), 404, "not_found", False)
    run(go())


def test_the_push_requests_are_validated_before_the_core_is_called():
    async def go():
        rig = PushRig()
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            hdr = {"X-CSRF-Token": token}
            keys = SUB["keys"]
            bad = [
                c.post(PREFIX + "/push/subscriptions", headers=hdr, json={}),
                c.post(PREFIX + "/push/subscriptions", headers=hdr, json={"endpoint": ENDPOINT}),
                c.post(PREFIX + "/push/subscriptions", headers=hdr, json=dict(SUB, extra=1)),
                c.post(PREFIX + "/push/subscriptions", headers=hdr, json=dict(SUB, endpoint="x" * 8)),
                c.post(PREFIX + "/push/subscriptions", headers=hdr, json=dict(SUB, endpoint="https://p.example.test/" + "a" * 2048)),
                c.post(PREFIX + "/push/subscriptions", headers=hdr, json=dict(SUB, keys=dict(keys, p256dh="short"))),
                c.post(PREFIX + "/push/subscriptions", headers=hdr, json=dict(SUB, keys=dict(keys, p256dh="BX" + P256DH[2:]))),
                c.post(PREFIX + "/push/subscriptions", headers=hdr, json=dict(SUB, keys=dict(keys, p256dh=P256DH[:-1] + "g"))),
                c.post(PREFIX + "/push/subscriptions", headers=hdr, json=dict(SUB, keys=dict(keys, auth=AUTH + "A"))),
                c.post(PREFIX + "/push/subscriptions", headers=hdr, json=dict(SUB, keys=dict(keys, extra="x"))),
                c.post(PREFIX + "/push/subscriptions", headers=hdr, json=dict(SUB, expiration_time=-1)),
                c.post(PREFIX + "/push/subscriptions", headers=hdr, json=dict(SUB, key_id="")),
                c.post(PREFIX + "/push/subscriptions", headers=hdr, content=b"not json"),
                c.patch(PREFIX + "/push/preferences", headers=hdr, json={}),
                c.patch(PREFIX + "/push/preferences", headers=hdr, json={"expected_revision": 0}),
                c.patch(PREFIX + "/push/preferences", headers=hdr, json={"direct": "yes"}),
                c.patch(PREFIX + "/push/preferences", headers=hdr, json={"muted_conversation_ids": ["a", "a"]}),
                c.patch(PREFIX + "/push/preferences", headers=hdr, json={"muted_conversation_ids": ["c"] * 501}),
                c.patch(PREFIX + "/push/preferences", headers=hdr, json={"direct": True, "expected_revision": -1}),
                c.patch(PREFIX + "/push/preferences", headers=hdr, json={"direct": True, "x": 1}),
                c.delete(PREFIX + "/push/subscriptions/" + "i" * 129, headers=hdr),
            ]
            for r in bad:
                assert_error(await r, 422, "invalid", False)
            assert rig.core.calls == []
            r = await c.post(PREFIX + "/push/subscriptions", json=SUB)  # no CSRF token
            assert_error(r, 403, "csrf_failed", False)
            r = await c.patch(PREFIX + "/push/preferences", json={"direct": True}, headers={"X-CSRF-Token": "x"})
            assert_error(r, 403, "csrf_failed", False)
            assert rig.core.calls == []
    run(go())


@pytest.mark.parametrize("exc,status,code,retryable", [
    (CoreError("not_found"), 404, "not_found", False),
    (CoreError("forbidden", "session_ended"), 401, "unauthenticated", False),
    (CoreError("invalid", "push_endpoint_rejected"), 422, "push_endpoint_rejected", False),
    (CoreError("invalid", "invalid"), 422, "invalid", False),
    (CoreError("unavailable", "core_unavailable"), 503, "unavailable", True),
    (CoreError("conflict", "revision_conflict"), 503, "unavailable", True),  # a status the operation does not declare
    (CoreError("gone", "cursor_expired"), 503, "unavailable", True),
])
def test_the_core_status_and_code_of_a_push_registration_are_relayed_unchanged(exc, status, code, retryable):
    async def go():
        rig = PushRig(core_raises=exc)
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            r = await c.post(PREFIX + "/push/subscriptions", headers={"X-CSRF-Token": token}, json=SUB)
            assert_error(r, status, code, retryable)
    run(go())


def test_a_stale_revision_is_409_and_a_throttled_test_push_relays_retry_after():
    async def go():
        rig = PushRig(core_raises=CoreError("conflict", "revision_conflict"))
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            r = await c.patch(PREFIX + "/push/preferences", headers={"X-CSRF-Token": token},
                              json={"direct": False, "expected_revision": 3})
            assert_error(r, 409, "revision_conflict", False)
            r = await c.post(PREFIX + "/push/subscriptions/psub_x/test", headers={"X-CSRF-Token": token})
            assert_error(r, 503, "unavailable", True)  # 409 is not declared by the test push
        rig = PushRig(core_raises=CoreError("throttled", "throttled", retry_after_s=7))
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            r = await c.post(PREFIX + "/push/subscriptions/psub_x/test", headers={"X-CSRF-Token": token})
            assert_error(r, 429, "throttled", True)
            assert r.headers["retry-after"] == "7"
            r = await c.get(PREFIX + "/push/preferences")
            assert_error(r, 503, "unavailable", True)  # no other push operation declares throttling
    run(go())


@pytest.mark.parametrize("exc", [
    None, CoreError("unavailable", "core_unavailable"), CoreError("invalid", "push_endpoint_rejected"),
    CoreError("invalid", "invalid"), CoreError("not_found"), CoreError("forbidden", "session_ended"),
    CoreError("gone", "cursor_expired"),
])
def test_no_answer_the_facade_composes_and_no_log_line_carries_an_endpoint_or_a_key(exc, caplog):
    """A subscription is write-only: whatever the facade answers or logs by itself, it never echoes the endpoint or the
    keys, whether the request is refused by the facade's own validation or by the core."""
    async def go():
        rig = PushRig(core_raises=exc)
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            hdr = {"X-CSRF-Token": token}
            answers = [
                await c.post(PREFIX + "/push/subscriptions", headers=hdr, json=SUB),
                await c.post(PREFIX + "/push/subscriptions", headers=hdr, json=dict(SUB, extra=ENDPOINT)),
                await c.post(PREFIX + "/push/subscriptions", headers=hdr,
                             json=dict(SUB, keys={"p256dh": P256DH, "auth": AUTH + "A"})),
                await c.post(PREFIX + "/push/subscriptions", headers=hdr,
                             json=dict(SUB, keys={"p256dh": P256DH + "!", "auth": AUTH})),
                await c.post(PREFIX + "/push/subscriptions", headers=hdr,
                             json=dict(SUB, endpoint=ENDPOINT + "a" * 2048)),
                await c.post(PREFIX + "/push/subscriptions", headers={}, json=SUB),
                await c.post(PREFIX + "/push/subscriptions", headers=hdr, content=ENDPOINT.encode()),
            ]
            for r in answers:
                for secret in SECRETS:
                    assert secret not in r.text and secret not in json.dumps(dict(r.headers)), (r.status_code, r.text)
    with caplog.at_level("DEBUG"):
        run(go())
    for secret in SECRETS:
        assert secret not in caplog.text


def test_the_facade_delivers_no_push_and_calls_no_push_service(monkeypatch):
    """The core hands a push to a push service; the facade registers, lists, tests and relays, and opens no socket."""
    import socket

    def refuse(*a, **k):
        raise AssertionError("the facade opened a network connection")
    monkeypatch.setattr(socket.socket, "connect", refuse)

    async def go():
        rig = PushRig()
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            hdr = {"X-CSRF-Token": token}
            sid = (await c.post(PREFIX + "/push/subscriptions", headers=hdr, json=SUB)).json()["id"]
            assert (await c.post(PREFIX + f"/push/subscriptions/{sid}/test", headers=hdr)).status_code == 202
            assert len(rig.world.push_log) == 1  # the stand-in push service behind the core took it, not the facade
    run(go())


NATIVE_TOKEN = "d3adb33f" * 8
NATIVE_BODY = {"platform": "apns", "token": NATIVE_TOKEN, "app_id": "com.example.reader", "environment": "production"}


class NativeRig(Rig):
    """The native-push world: the fake lookup says `push_native` is `available`; the fake native push core, or one that
    raises `core_raises`."""

    def __init__(self, core_raises=None, **cfg):
        from mecon_reader_backend.fakes import FakeNativePushCore
        self.world, self.lookup, self.core = build(WORLDS["worlds"]["native-push"])
        self.world.reader_origins = (SAME_ORIGIN,)
        self.port = self.lookup
        npc = FakeNativePushCore(self.world)
        if core_raises is not None:
            async def refuse(*a, **k):
                raise core_raises
            npc.register = npc.deregister = refuse
        self.native = npc
        cfg.setdefault("reader_origins", (SAME_ORIGIN,))
        self.app = create_app(self.port, self.core, FacadeConfig(**cfg), native_push_core=npc)


@pytest.mark.parametrize("exc", [
    None, CoreError("unavailable", "core_unavailable"), CoreError("invalid", "invalid_token_shape"),
    CoreError("invalid", "unsupported_platform"), CoreError("conflict", "conflict"), CoreError("not_found"),
    CoreError("forbidden", "session_ended"),
])
def test_no_answer_the_facade_composes_and_no_log_line_carries_a_native_push_token(exc, caplog):
    """A token is write-only: whatever the facade answers or logs by itself, never the token, whether the request is
    refused by the facade's own validation, by the core, or served."""
    async def go():
        rig = NativeRig(core_raises=exc)
        async with rig.client("ada") as c:
            token = await rig.csrf(c)
            hdr = {"X-CSRF-Token": token}
            answers = []
            for method in ("put", "delete"):
                send = getattr(c, method) if method == "put" else (lambda u, **k: c.request("DELETE", u, **k))
                answers += [
                    await send(PREFIX + "/push/native", headers=hdr, json=NATIVE_BODY),
                    await send(PREFIX + "/push/native", headers=hdr, json=dict(NATIVE_BODY, extra=NATIVE_TOKEN)),
                    await send(PREFIX + "/push/native", headers=hdr, json=dict(NATIVE_BODY, environment=NATIVE_TOKEN)),
                    await send(PREFIX + "/push/native", headers=hdr, json=dict(NATIVE_BODY, app_id=NATIVE_TOKEN + "/")),
                    await send(PREFIX + "/push/native", headers={}, json=NATIVE_BODY),
                    await send(PREFIX + "/push/native", headers=hdr, content=NATIVE_TOKEN.encode()),
                ]
            for r in answers:
                assert NATIVE_TOKEN not in r.text and NATIVE_TOKEN not in json.dumps(dict(r.headers)), (r.status_code, r.text)
            if exc is None:
                assert answers[0].status_code in (200, 201) and NATIVE_TOKEN not in answers[0].text
    with caplog.at_level("DEBUG"):
        run(go())
    assert NATIVE_TOKEN not in caplog.text


@pytest.mark.parametrize("state", ["unavailable", "forbidden", None])
def test_the_native_push_routes_answer_404_unless_the_capability_is_available(state):
    async def go():
        rig = NativeRig()
        rig.port = _write_caps(state, "push_native")(rig.lookup)
        rig.app = create_app(rig.port, rig.core, FacadeConfig(reader_origins=(SAME_ORIGIN,)), native_push_core=rig.native)
        async with rig.client("ada") as c:
            token = await rig.csrf(c)
            for m in ("PUT", "DELETE"):
                r = await c.request(m, PREFIX + "/push/native", headers={"X-CSRF-Token": token}, json=NATIVE_BODY)
                assert_error(r, 404, "not_found", False)
        assert rig.native.calls == []
    run(go())
