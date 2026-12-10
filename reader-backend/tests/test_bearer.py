"""An agent token presented as `Authorization: Bearer` (access-tokens v1, session lookup draft 9), on the facade's routes.

The facade passes the bearer to the session lookup with `credential_kind: agent_token`, checks no Origin or CSRF token
for it, never sets or clears a cookie on its answers, never caches it, and refuses a request that carries both a
cookie and a bearer. The token is never logged.
"""
import asyncio
import logging
from dataclasses import replace
from datetime import timedelta

import httpx
import pytest

from mecon_reader_backend import FacadeConfig, create_app
from mecon_reader_backend.app import COOKIE, PREFIX
from mecon_reader_backend.fakes import FakeTokenCore, build
from mecon_reader_backend.fakes.world import now
from mecon_reader_backend.observations import PREFIX as OBS_PREFIX
from mecon_reader_backend.ports import Caller
from replay import BASE, FOREIGN_ORIGIN, OBSERVATIONS, SAME_ORIGIN, WORLDS, asgi_get_stream, parse_sse, schema_validator

ERROR_KEYS = {"code", "message", "request_id", "retryable"}


def run(coro):
    return asyncio.run(asyncio.wait_for(coro, 30))


class Recording:
    """Wraps a lookup; records every resolve call with every argument it was given."""

    def __init__(self, inner, answer=None):
        self.inner, self.calls, self.answer = inner, [], answer

    async def resolve(self, credential, purpose, **kw):
        self.calls.append(dict(kw, credential=credential, purpose=purpose))
        if self.answer is not None:
            return self.answer
        return await self.inner.resolve(credential, purpose, **kw)

    def revocations(self):
        return self.inner.revocations()


class Rig:
    def __init__(self, world="two-fleets", answer=None, observations=False, **cfg):
        if observations:
            self.world, inner, self.core, ports = OBSERVATIONS.build(OBSERVATIONS.worlds["worlds"]["two-fleets-observed"])
            cfg.setdefault("heartbeat_s", 0.2)
            cfg.setdefault("observation_poll_s", 0.05)
        else:
            self.world, inner, self.core = build(WORLDS["worlds"][world])
            ports = {}
        self.world.reader_origins = (SAME_ORIGIN,)
        self.lookup = Recording(inner, answer)
        self.tokens = FakeTokenCore(self.world)
        self.app = create_app(self.lookup, self.core, FacadeConfig(reader_origins=(SAME_ORIGIN,), **cfg),
                              token_core=self.tokens, **ports)

    def mint(self, user="alice", areas=("devices", "events", "messaging", "send", "observations"), access="read"):
        self.token = self.world.mint_agent_token(user, list(areas), access)
        return self.token

    def client(self, bearer=None, cookie_user=None, origin=SAME_ORIGIN):
        headers = {"Origin": origin} if origin else {}
        if bearer is not None:
            headers["Authorization"] = bearer if bearer.lower().startswith("bearer") or " " in bearer \
                else "Bearer " + bearer
        c = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url=BASE, headers=headers)
        if cookie_user:
            self.session = self.world.mint_session(cookie_user)
            c.cookies.set(COOKIE, self.session.credential, domain="reader.example.test", path="/")
        return c


def assert_error(r, status, code, retryable=None):
    assert r.status_code == status, r.text
    body = r.json()
    assert set(body) == ERROR_KEYS and body["code"] == code, body
    if retryable is not None:
        assert body["retryable"] is retryable


def no_cookie(r):
    assert "set-cookie" not in r.headers, r.headers.get("set-cookie")


# ---- the lookup ----

def test_a_bearer_reaches_the_lookup_as_an_agent_token_with_its_origin_and_no_csrf():
    async def go():
        rig = Rig()
        t = rig.mint(access="write")
        async with rig.client(t.credential, origin=FOREIGN_ORIGIN) as c:
            r = await c.get(PREFIX + "/devices", headers={"Sec-Fetch-Site": "cross-site"})
            assert r.status_code == 200, r.text
            no_cookie(r)
            r = await c.post(PREFIX + "/leases", headers={"X-CSRF-Token": "csrf_from_a_page_that_is_not_ours"})
            assert r.status_code == 200, r.text
            no_cookie(r)
        read, write = rig.lookup.calls
        assert read == {"credential": t.credential, "purpose": "read", "credential_kind": "agent_token",
                        "csrf_token": None, "origin": FOREIGN_ORIGIN, "sec_fetch_site": "cross-site"}
        assert write["purpose"] == "write" and write["credential_kind"] == "agent_token"
        assert write["csrf_token"] is None, "a bearer's lookup carries no CSRF token"
        assert write["origin"] == FOREIGN_ORIGIN
    run(go())


def test_a_cookie_lookup_is_as_before_draft_9_with_no_credential_kind():
    async def go():
        rig = Rig()
        async with rig.client(cookie_user="alice") as c:
            assert (await c.get(PREFIX + "/devices")).status_code == 200
        assert "credential_kind" not in rig.lookup.calls[0]
        assert rig.lookup.calls[0]["credential"] == rig.session.credential
    run(go())


def test_a_read_token_on_a_write_is_403_forbidden_and_no_cookie_is_touched():
    async def go():
        rig = Rig()
        t = rig.mint(access="read")
        async with rig.client(t.credential) as c:
            r = await c.post(PREFIX + "/leases")
        assert_error(r, 403, "forbidden", False)
        no_cookie(r)
    run(go())


@pytest.mark.parametrize("how", ["unknown", "expired", "revoked"])
def test_an_unusable_bearer_is_401_unauthenticated_with_no_cookie_cleared(how):
    async def go():
        rig = Rig()
        t = rig.mint()
        cred = "mtk_" + "0" * 64 if how == "unknown" else t.credential
        if how == "expired":
            t.expires_at = now() - timedelta(seconds=1)
        if how == "revoked":
            rig.world.revoke_agent_token(t)
        async with rig.client(cred) as c:
            for path in ("/devices", "/session", "/events"):
                r = await c.get(PREFIX + path)
                assert_error(r, 401, "unauthenticated", False)
                no_cookie(r)
    run(go())


def test_a_bearer_the_core_finds_no_longer_holds_is_401_with_no_cookie_cleared():
    """The lookup answered (a stale Caller), then the core re-checked the token: session_ended, as for a cookie, but
    there is no cookie to clear."""
    async def go():
        rig = Rig()
        t = rig.mint()
        stale = await rig.lookup.inner.resolve(t.credential, "read", credential_kind="agent_token")
        rig.world.revoke_agent_token(t)
        rig.lookup.answer = stale
        async with rig.client(t.credential) as c:
            r = await c.get(PREFIX + "/devices")
        assert_error(r, 401, "unauthenticated", False)
        no_cookie(r)
        # The same for a session clears its cookie (the contrast that makes the rule visible).
        async with rig.client(cookie_user="alice") as c:
            rig.lookup.answer = replace(stale, credential=None)
            rig.world.revoke(rig.session)
            r = await c.get(PREFIX + "/devices")
        assert_error(r, 401, "unauthenticated")
        assert "max-age=0" in r.headers["set-cookie"].lower()
    run(go())


# ---- one credential per request ----

def test_a_request_with_both_a_cookie_and_a_bearer_is_401_and_reaches_no_lookup():
    async def go():
        rig = Rig()
        t = rig.mint()
        async with rig.client(t.credential, cookie_user="alice") as c:
            for method, path in (("GET", "/devices"), ("GET", "/session"), ("POST", "/leases"), ("GET", "/events")):
                r = await c.request(method, PREFIX + path, headers={"X-CSRF-Token": "x" * 20})
                assert_error(r, 401, "unauthenticated", False)
                no_cookie(r)  # the cookie is neither used nor cleared
        assert rig.lookup.calls == []
    run(go())


@pytest.mark.parametrize("header", ["Bearer", "Bearer ", "Bearer a b", "Bearer tok\x7f", "Bearer =abc",
                                    "Bearer\tabc", ["Bearer abc", "Bearer def"]])
def test_a_malformed_bearer_is_401_and_reaches_no_lookup(header):
    async def go():
        rig = Rig()
        headers = [("authorization", h) for h in (header if isinstance(header, list) else [header])]
        async with rig.client() as c:
            req = c.build_request("GET", PREFIX + "/devices")
            req.headers = httpx.Headers([(k, v) for k, v in req.headers.multi_items() if k != "authorization"]
                                        + headers)
            r = await c.send(req)
        assert_error(r, 401, "unauthenticated", False)
        no_cookie(r)
        assert rig.lookup.calls == []
    run(go())


def test_the_scheme_is_case_insensitive_and_another_scheme_is_not_a_bearer():
    async def go():
        rig = Rig()
        t = rig.mint()
        async with rig.client("bEaReR " + t.credential) as c:
            assert (await c.get(PREFIX + "/devices")).status_code == 200
        assert rig.lookup.calls[-1]["credential_kind"] == "agent_token"
        async with rig.client("Basic dXNlcjpwYXNz", cookie_user="alice") as c:
            r = await c.get(PREFIX + "/devices")
        assert r.status_code == 200, "an Authorization of another scheme is ignored, as before"
        assert "credential_kind" not in rig.lookup.calls[-1]
    run(go())


# ---- the cache ----

def test_a_bearer_is_never_cached_and_never_answered_from_the_cache():
    async def go():
        rig = Rig()
        t = rig.mint()
        async with rig.client(cookie_user="alice") as c:
            for _ in range(10):  # wait for the feed, so cookie answers are cached
                await c.get(PREFIX + "/devices")
                if rig.app.state.sessions.feed_up:
                    break
                await asyncio.sleep(0.02)
            before = len(rig.lookup.calls)
            await c.get(PREFIX + "/devices")
            assert len(rig.lookup.calls) == before, "a cookie read is cached while the feed is up"
        async with rig.client(t.credential) as c:
            before = len(rig.lookup.calls)
            for _ in range(3):
                assert (await c.get(PREFIX + "/devices")).status_code == 200
            assert len(rig.lookup.calls) == before + 3, "every bearer use reaches the lookup"
        assert all(e.caller.credential != "agent_token" for e in rig.app.state.sessions._cache.values())
    run(go())


def test_a_cookie_equal_to_a_cached_bearer_is_not_served_the_tokens_caller_nor_the_reverse():
    async def go():
        rig = Rig()
        t = rig.mint()
        async with rig.client(cookie_user="alice") as c:
            for _ in range(10):
                await c.get(PREFIX + "/devices")
                if rig.app.state.sessions.feed_up:
                    break
                await asyncio.sleep(0.02)
            await c.get(PREFIX + "/devices")  # alice's cookie is cached now
        async with rig.client(rig.session.credential) as c:  # her cookie value presented as a bearer
            r = await c.get(PREFIX + "/devices")
        assert_error(r, 401, "unauthenticated")
        no_cookie(r)
        async with rig.client() as c:  # the token presented as a cookie
            c.cookies.set(COOKIE, t.credential, domain="reader.example.test", path="/")
            r = await c.get(PREFIX + "/devices")
        assert_error(r, 401, "unauthenticated")
    run(go())


@pytest.mark.parametrize("kind", ["cookie answered as a token", "token answered as a session"])
def test_a_caller_of_the_other_credential_kind_fails_closed(kind):
    async def go():
        rig = Rig()
        t = rig.mint()
        token_caller = await rig.lookup.inner.resolve(t.credential, "read", credential_kind="agent_token")
        if kind == "cookie answered as a token":
            rig.lookup.answer = token_caller
            c = rig.client(cookie_user="alice")
        else:
            rig.lookup.answer = replace(token_caller, credential=None)
            c = rig.client(t.credential)
        async with c:
            r = await c.get(PREFIX + "/devices")
        assert_error(r, 503, "unavailable", True)
    run(go())


# ---- the revocation feed and the stream ----

def test_a_revoked_token_ends_its_open_stream_with_session_revoked():
    async def go():
        rig = Rig()
        t = rig.mint()

        async def revoke_soon():
            await asyncio.sleep(0.3)
            rig.world.revoke_agent_token(t)  # its id goes on the feed as the session_ref
        task = asyncio.ensure_future(revoke_soon())
        status, headers, raw, ended = await asgi_get_stream(
            rig.app, PREFIX + "/events", {"Authorization": "Bearer " + t.credential, "Origin": SAME_ORIGIN},
            bound_s=3.0, until_heartbeat=False)
        await task
        assert status == 200 and ended, "the stream stayed open after its token was revoked"
        assert [f["kind"] for f in parse_sse(raw)][-1:] == ["session_revoked"]
        assert not any(k.lower() == "set-cookie" for k in headers)
    run(go())


def test_another_tokens_revocation_leaves_the_stream_open():
    async def go():
        rig = Rig()
        other = rig.mint(user="carol")
        t = rig.mint()

        async def revoke_soon():
            await asyncio.sleep(0.2)
            rig.world.revoke_agent_token(other)
        task = asyncio.ensure_future(revoke_soon())
        status, _, raw, ended = await asgi_get_stream(
            rig.app, PREFIX + "/events", {"Authorization": "Bearer " + t.credential}, bound_s=0.8,
            until_heartbeat=False)
        await task
        assert status == 200 and not ended
        assert "session_revoked" not in [f["kind"] for f in parse_sse(raw)]
    run(go())


# ---- GET /session, logout, rate limit ----

def test_the_session_of_a_bearer_has_its_areas_and_no_csrf_token():
    async def go():
        rig = Rig()
        t = rig.mint(areas=("devices",))
        async with rig.client(t.credential) as c:
            r = await c.get(PREFIX + "/session")
        assert r.status_code == 200, r.text
        no_cookie(r)
        body = r.json()
        assert "csrf_token" not in body and body["credential"] == "agent_token"
        assert not list(schema_validator("Session").iter_errors(body))  # Reader API draft 20
        assert body["capabilities"]["devices"] == "available"
        assert {k: v for k, v in body["capabilities"].items() if k != "devices"} == {
            "messaging": "forbidden", "send": "forbidden", "events": "forbidden", "observations": "forbidden"}
        assert rig.lookup.calls[-1]["purpose"] == "session"
    run(go())


def test_a_bearer_cannot_sign_out_and_the_core_is_not_asked():
    async def go():
        rig = Rig()
        t = rig.mint(access="write")
        asked = []

        async def logout(caller):
            asked.append(caller)
        rig.core.logout = logout
        async with rig.client(t.credential) as c:
            r = await c.post(PREFIX + "/logout")
        assert_error(r, 403, "forbidden", False)
        no_cookie(r)
        assert asked == []
        assert not t.revoked
    run(go())


@pytest.mark.parametrize("path", ["/devices", "/conversations", "/identities"])
def test_a_token_over_its_rate_limit_is_429_rate_limited_with_retry_after(path):
    async def go():
        rig = Rig()
        t = rig.mint()
        rig.core.token_limited[t.id] = 23
        async with rig.client(t.credential) as c:
            r = await c.get(PREFIX + path)
        assert_error(r, 429, "rate_limited", True)
        assert r.headers["retry-after"] == "23"
        no_cookie(r)
    run(go())


# ---- observations ----

def test_observations_take_a_bearer_and_its_stream_re_resolves_it():
    async def go():
        rig = Rig(observations=True)
        t = rig.mint()
        async with rig.client(t.credential) as c:
            r = await c.get(OBS_PREFIX + "/observers?scope=self")
            assert r.status_code == 200, r.text
            no_cookie(r)
        before = len(rig.lookup.calls)

        async def add_soon():
            await asyncio.sleep(0.3)
            rig.world.add_reception("north_mast", "p3", -57)
        task = asyncio.ensure_future(add_soon())
        status, _, raw, ended = await asgi_get_stream(
            rig.app, OBS_PREFIX + "/events?scope=self", {"Authorization": "Bearer " + t.credential}, bound_s=1.0,
            until_heartbeat=False)
        await task
        assert status == 200 and not ended, "the stream closed: its re-resolve did not find the bearer"
        assert b"-57" in raw
        again = rig.lookup.calls[before + 1:]
        assert again and all(x["credential_kind"] == "agent_token" and x["credential"] == t.credential
                             for x in again)
    run(go())


def test_an_observation_refusal_for_a_bearer_clears_no_cookie():
    async def go():
        rig = Rig(observations=True)
        async with rig.client("mtk_" + "1" * 64) as c:
            r = await c.get(OBS_PREFIX + "/observers?scope=self")
        assert_error(r, 401, "unauthenticated")
        no_cookie(r)
    run(go())


# ---- logs ----

def test_the_token_is_never_logged(caplog):
    caplog.set_level(logging.DEBUG)

    async def go():
        rig = Rig()
        t = rig.mint(access="read")
        async with rig.client(t.credential) as c:
            await c.get(PREFIX + "/devices")
            await c.post(PREFIX + "/leases")  # out_of_scope
            rig.world.revoke_agent_token(t)
            await c.get(PREFIX + "/devices")  # unknown
        async with rig.client("Bearer " + t.credential + " junk") as c:
            await c.get(PREFIX + "/devices")  # malformed
        return t.credential
    secret = run(go())
    assert secret not in caplog.text and secret[4:] not in caplog.text


def test_a_caller_credential_outside_the_draft_fails_closed():
    async def go():
        rig = Rig()
        async with rig.client(cookie_user="alice") as c:
            good = await rig.lookup.inner.resolve(rig.session.credential, "read")
            rig.lookup.answer = Caller(**{**good.__dict__, "credential": "service_token"})
            r = await c.get(PREFIX + "/devices")
        assert_error(r, 503, "unavailable", True)
    run(go())
