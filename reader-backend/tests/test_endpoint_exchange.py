"""The session exchange in the facade (contracts/endpoint-discovery/v1 rules wire-grant, wire-exchange, ses-stale;
reader-core draft 18; session lookup draft 11), slice 2.

A grant is a credential that mints a session: every rule below has a test that fails when the rule is broken, and the
mutants of scripts/mutation.py (xg1 and up) are each killed by one of them. The facade holds no key and judges no
grant: the core does, and these tests check what the facade adds (who may ask, the cookie, the rate, the mapping of
the core's refusals, what a stale core does to an exchanged session) and what it must never do (log a grant, put a
credential in a body, set a cookie on a refusal).
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import types
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from mecon_reader_backend import FacadeConfig, create_app, endpoint_discovery as ed
from mecon_reader_backend.app import COOKIE, PREFIX
from mecon_reader_backend.fakes import build
from mecon_reader_backend.fakes.discovery import Discovery
from mecon_reader_backend.fakes.world import now
from mecon_reader_backend.ports import CoreError
from replay import BASE, SAME_ORIGIN, WORLDS
from test_endpoint_discovery import Counting, Failing

GRANTS = "/api/endpoints/v1/grants"
EXCHANGE = "/api/endpoints/v1/exchange"
HOST = "reader.example.test"
THIS, OTHER = "app-test-instance", "app-test-local"
SIGNED_IN_AT = {"Origin": SAME_ORIGIN}


def run(coro):
    return asyncio.run(coro)


class Rig:
    def __init__(self, *, discovery=True, lookup_wrap=None, core_wrap=None, **cfg):
        self.world, self.lookup, self.core = build(WORLDS["worlds"]["two-fleets"])
        self.world.reader_origins = (SAME_ORIGIN,)
        if discovery:
            self.core.discovery = Discovery("https://reader.example.test", label="app-test", issued_at=1_800_000_000)
        cfg.setdefault("reader_origins", (SAME_ORIGIN,))
        cfg.setdefault("endpoint_discovery", True)
        self.lookup_port = lookup_wrap(self.lookup) if lookup_wrap else self.lookup
        self.core_port = core_wrap(self.core) if core_wrap else self.core
        self.app = create_app(self.lookup_port, self.core_port, FacadeConfig(**cfg))

    def client(self, *, source="203.0.113.7", **headers):
        return httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app, client=(source, 4000)), base_url=BASE,
                                 headers=headers)

    def sign_in(self, c, user="alice", *, exchanged=False):
        s = self.world.mint_session(user)
        s.exchanged = exchanged
        c.cookies.set(COOKIE, s.credential, domain=HOST, path="/")
        return s

    async def csrf(self, c) -> dict:
        r = await c.get(PREFIX + "/session")
        assert r.status_code == 200, r.text
        return {"X-CSRF-Token": r.json()["csrf_token"], **SIGNED_IN_AT}

    async def grant(self, c, audience=THIS, headers=None):
        return await c.post(GRANTS, json={"audience_instance_id": audience}, headers=headers or await self.csrf(c))

    async def a_grant(self, audience=THIS, *, user="alice") -> dict:
        async with self.client() as c:
            self.sign_in(c, user)
            r = await self.grant(c, audience)
            assert r.status_code == 200, r.text
            return r.json()


def set_cookie_of(r) -> str | None:
    return r.headers.get("set-cookie")


class Spy:
    """A reader core that records every call of the exchange and answers as the fake does, or as scripted."""

    def __init__(self, inner, *, grant_exc=None, accept_exc=None, accept_answer=None, grant_answer=None):
        self.inner, self.grant_exc, self.accept_exc = inner, grant_exc, accept_exc
        self.accept_answer, self.grant_answer = accept_answer, grant_answer
        self.issued, self.accepted = [], []

    async def issue_endpoint_grant(self, caller, audience):
        self.issued.append(audience)
        if self.grant_exc:
            raise self.grant_exc
        if self.grant_answer is not None:
            return self.grant_answer
        return await self.inner.issue_endpoint_grant(caller, audience)

    async def accept_endpoint_grant(self, grant, origin):
        self.accepted.append((grant, origin))
        if self.accept_exc:
            raise self.accept_exc
        if self.accept_answer is not None:
            return self.accept_answer
        return await self.inner.accept_endpoint_grant(grant, origin)

    def __getattr__(self, name):
        return getattr(self.inner, name)


# ---- off by default ----

def test_both_routes_are_404_while_endpoint_discovery_is_off():
    async def go():
        rig = Rig(endpoint_discovery=False)
        async with rig.client() as c:
            rig.sign_in(c)
            for path in (GRANTS, EXCHANGE):
                r = await c.post(path, json={}, headers=SIGNED_IN_AT)
                assert r.status_code == 404 and r.json()["code"] == "not_found", path
    run(go())


def test_a_core_with_no_discovery_is_404_on_both_routes():
    async def go():
        rig = Rig(discovery=False)
        async with rig.client() as c:
            rig.sign_in(c)
            r = await rig.grant(c)
            assert r.status_code == 404 and r.json()["code"] == "not_found"
        async with rig.client() as c:
            grant = {"iss": "a", "aud": "b", "user": "u", "jti": "j", "exp": 1, "session_exp": 2,
                     "deployment_id": "dep_" + "0" * 32, "signature": "A" * 86}
            r = await c.post(EXCHANGE, json={"grant": grant}, headers=SIGNED_IN_AT)
            assert r.status_code == 404 and r.json()["code"] == "not_found" and not set_cookie_of(r)
    run(go())


# ---- the grant route: who may ask ----

def test_a_grant_is_a_signed_in_session_with_its_csrf_token_and_an_allowed_origin():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            r = await c.post(GRANTS, json={"audience_instance_id": THIS})
            assert r.status_code == 401 and r.json()["code"] == "unauthenticated"
            rig.sign_in(c)
            csrf = await rig.csrf(c)
            bad_csrf = {**csrf, "X-CSRF-Token": csrf["X-CSRF-Token"][:-2] + "xx"}
            for headers, code in (({"Origin": SAME_ORIGIN}, "csrf_failed"), (bad_csrf, "csrf_failed"),
                                  ({"X-CSRF-Token": csrf["X-CSRF-Token"]}, "origin_rejected"),
                                  ({**csrf, "Origin": "https://foreign.example.test"}, "origin_rejected")):
                r = await c.post(GRANTS, json={"audience_instance_id": THIS}, headers=headers)
                assert r.status_code == 403 and r.json()["code"] == code, (headers, r.text)
                assert not set_cookie_of(r)  # the session is not at fault: the cookie stays
            assert (await rig.grant(c, headers=csrf)).status_code == 200
        assert rig.world.grants_seen == {}  # asking for a grant records nothing
    run(go())


def test_a_bearer_never_gets_a_grant_and_the_lookup_is_not_even_asked():
    async def go():
        seen = []
        rig = Rig(lookup_wrap=lambda lk: seen.append(Counting(lk)) or seen[0])
        token = rig.world.mint_agent_token("alice", ["messaging", "devices"], "write")
        async with rig.client() as c:
            r = await c.post(GRANTS, json={"audience_instance_id": THIS},
                             headers={"Authorization": "Bearer " + token.credential, **SIGNED_IN_AT})
            assert r.status_code == 403 and r.json()["code"] == "forbidden", r.text
            assert seen[0].calls == 0 and not set_cookie_of(r)
            # a malformed bearer is a bearer too
            r = await c.post(GRANTS, json={"audience_instance_id": THIS}, headers={"Authorization": "Bearer x y"})
            assert r.status_code == 403 and seen[0].calls == 0
    run(go())


def test_a_grant_for_this_instance_or_the_other_is_signed_by_this_instance_for_the_caller():
    async def go():
        rig = Rig()
        user = rig.world.users["alice"]
        for audience in (THIS, OTHER):
            g = (await rig.a_grant(audience))
            assert (g["iss"], g["aud"], g["user"]) == (THIS, audience, user.id)
            assert g["deployment_id"] == rig.core.discovery.deployment_id
    run(go())


def test_the_grant_answer_is_the_grant_only_never_cached_never_cross_origin():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            rig.sign_in(c)
            r = await rig.grant(c)
            assert r.status_code == 200 and set(r.json()) == {"iss", "aud", "user", "jti", "exp", "session_exp",
                                                              "deployment_id", "signature"}
            assert r.headers["cache-control"] == "no-store"
            assert not [h for h in r.headers if h.startswith("access-control")]
            assert not set_cookie_of(r)
            # no preflight: the route is same-origin only
            pre = await c.options(GRANTS, headers={"Origin": "https://x.example.org",
                                                   "Access-Control-Request-Method": "POST"})
            assert pre.status_code in (404, 405) and not [h for h in pre.headers if h.startswith("access-control")]
    run(go())


@pytest.mark.parametrize("body", [{}, {"audience_instance_id": THIS, "x": 1}, {"audience_instance_id": 5},
                                  {"audience_instance_id": None}, {"audience_instance_id": ""},
                                  {"audience_instance_id": "a" * 65}, {"audience_instance_id": "has space"},
                                  {"audience_instance_id": "ünï"}, [THIS], "x", None])
def test_a_grant_body_that_is_not_exactly_a_valid_audience_is_422_and_the_core_is_not_asked(body):
    async def go():
        spy = []
        rig = Rig(core_wrap=lambda core: spy.append(Spy(core)) or spy[0])
        async with rig.client() as c:
            rig.sign_in(c)
            r = await c.post(GRANTS, json=body, headers=await rig.csrf(c))
            assert r.status_code == 422 and r.json()["code"] == "invalid", r.text
            assert spy[0].issued == []
            r = await c.post(GRANTS, content=b"{not json", headers=await rig.csrf(c))
            assert r.status_code == 422 and spy[0].issued == []
    run(go())


def test_an_audience_outside_the_catalogue_is_422_invalid():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            rig.sign_in(c)
            r = await rig.grant(c, "nobody-here")
            assert r.status_code == 422 and r.json()["code"] == "invalid"
    run(go())


# ---- the exchange route: the grant is the credential ----

async def exchange(c, grant, *, origin=SAME_ORIGIN, extra=None):
    headers = {} if origin is None else {"Origin": origin}
    return await c.post(EXCHANGE, json={"grant": grant, **(extra or {})}, headers=headers)


def test_a_grant_is_exchanged_for_a_session_cookie_with_the_attributes_of_a_sign_in():
    async def go():
        rig = Rig()
        g = await rig.a_grant()
        async with rig.client() as c:
            r = await exchange(c, g)  # no cookie, no CSRF token
            assert r.status_code == 200, r.text
            cookie = r.headers["set-cookie"]
            name, _, rest = cookie.partition("=")
            value = rest.partition(";")[0]
            assert name == COOKIE and len(value) >= 32
            attrs = {a.strip().lower() for a in cookie.split(";")[1:]}
            assert {"secure", "httponly", "samesite=strict", "path=/"} <= attrs
            assert not [a for a in attrs if a.startswith("domain")]
            assert set(r.json()) == {"expires"} and isinstance(r.json()["expires"], int)
            assert value not in r.text and not [v for k, v in r.headers.items() if k != "set-cookie" and value in v]
            assert r.headers["cache-control"] == "no-store"
            assert not [h for h in r.headers if h.startswith("access-control")]
            # the cookie is a session of this facade, an ordinary one that works, marked exchanged for the lookup
            me = await c.get(PREFIX + "/session")
            assert me.status_code == 200
            s = rig.world.sessions[value]
            assert s.exchanged and int(s.expires_at.timestamp()) == r.json()["expires"]
            assert max_age_of(cookie) <= 12 * 3600
    run(go())


def max_age_of(cookie: str) -> int:
    m = re.search(r"max-age=(\d+)", cookie, re.I)
    assert m, cookie
    return int(m[1])


def test_the_exchanged_session_ends_with_the_session_it_came_from_and_never_later_than_twelve_hours():
    async def go():
        rig = Rig()
        # a source session with one hour left: the exchange ends there
        async with rig.client() as c:
            s = rig.sign_in(c)
            s.expires_at = now() + timedelta(hours=1)
            g = (await rig.grant(c)).json()
        assert g["session_exp"] == int(s.expires_at.timestamp())
        async with rig.client() as c2:
            r = await exchange(c2, g)
            assert r.status_code == 200 and r.json()["expires"] == g["session_exp"]
            assert max_age_of(r.headers["set-cookie"]) <= 3600
        # a source session with a day left: twelve hours
        async with rig.client() as c:
            s = rig.sign_in(c)
            s.expires_at = now() + timedelta(days=1)
            g = (await rig.grant(c)).json()
        async with rig.client() as c2:
            r = await exchange(c2, g)
            assert abs(r.json()["expires"] - int((now() + timedelta(hours=12)).timestamp())) <= 2
            assert 12 * 3600 - 5 <= max_age_of(r.headers["set-cookie"]) <= 12 * 3600
    run(go())


def test_a_grant_from_an_exchanged_session_ends_where_that_session_ends():
    async def go():
        rig = Rig()
        g = await rig.a_grant()
        async with rig.client() as c:
            r = await exchange(c, g)
            first_end = r.json()["expires"]
            g2 = (await rig.grant(c)).json()  # the exchanged session is a session: it asks too
            assert g2["session_exp"] == first_end
        async with rig.client() as c2:
            r2 = await exchange(c2, g2)
            assert r2.status_code == 200 and r2.json()["expires"] <= first_end
    run(go())


def test_the_same_grant_twice_is_409_grant_replayed_and_the_second_sets_no_cookie():
    async def go():
        rig = Rig()
        g = await rig.a_grant()
        async with rig.client() as c:
            assert (await exchange(c, g)).status_code == 200
            before = len(rig.world.sessions)
            r = await exchange(c, g)
            assert r.status_code == 409 and r.json()["code"] == "grant_replayed" and r.json()["retryable"] is False
            assert not set_cookie_of(r) and len(rig.world.sessions) == before
    run(go())


def sign_grant(rig, **over):
    d = rig.core.discovery
    g = d.grant(rig.world.users["alice"].id, THIS, int((now() + timedelta(hours=2)).timestamp()),
                int(now().timestamp()))
    doc = {**{k: v for k, v in g.items() if k != "signature"}, **over}
    from mecon_reader_backend.fakes.discovery import sign
    return {**doc, "signature": sign(d.instance, doc)}


@pytest.mark.parametrize("over, code", [
    ({"deployment_id": "dep_" + "1" * 32}, "foreign_deployment"),
    ({"iss": "nobody"}, "unknown_issuer"),
    ({"aud": OTHER}, "wrong_audience"),
    ({"exp": 1_000}, "grant_expired"),
    ({"user": "usr_nobody"}, "user_not_authorized"),
])
def test_each_refusal_of_the_core_is_a_403_with_its_code_and_creates_nothing(over, code):
    async def go():
        rig = Rig()
        g = sign_grant(rig, **over)
        async with rig.client() as c:
            before = len(rig.world.sessions)
            r = await exchange(c, g)
            assert r.status_code == 403 and r.json()["code"] == code and r.json()["retryable"] is False, r.text
            assert not set_cookie_of(r) and len(rig.world.sessions) == before and rig.world.grants_seen == {}
    run(go())


def test_a_tampered_grant_is_403_bad_signature():
    async def go():
        rig = Rig()
        g = await rig.a_grant()
        async with rig.client() as c:
            r = await exchange(c, {**g, "user": rig.world.users["carol"].id})
            assert r.status_code == 403 and r.json()["code"] == "bad_signature" and not set_cookie_of(r)
    run(go())


def test_the_origin_is_passed_as_it_came_and_a_refused_one_uses_up_nothing():
    async def go():
        spy = []
        rig = Rig(core_wrap=lambda core: spy.append(Spy(core)) or spy[0])
        g = await rig.a_grant()
        async with rig.client() as c:
            for origin in ("https://foreign.example.test", None, "http://reader.example.test", ""):
                r = await exchange(c, g, origin=origin)
                assert r.status_code == 403 and r.json()["code"] == "origin_rejected", origin
                assert not set_cookie_of(r)
            assert [o for _, o in spy[0].accepted] == ["https://foreign.example.test", None,
                                                       "http://reader.example.test", ""]
            assert (await exchange(c, g, origin=SAME_ORIGIN + "/")).status_code == 200  # one trailing slash
    run(go())


def test_an_origin_longer_than_the_core_takes_goes_as_absent():
    async def go():
        spy = []
        rig = Rig(core_wrap=lambda core: spy.append(Spy(core)) or spy[0])
        g = await rig.a_grant()
        async with rig.client() as c:
            r = await exchange(c, g, origin="https://" + "a" * 3000 + ".example.test")
            assert r.status_code == 403 and r.json()["code"] == "origin_rejected"
            assert spy[0].accepted[-1][1] is None
    run(go())


def test_sec_fetch_site_is_no_alternative_to_the_origin():
    async def go():
        rig = Rig()
        g = await rig.a_grant()
        async with rig.client() as c:
            r = await c.post(EXCHANGE, json={"grant": g}, headers={"Sec-Fetch-Site": "same-origin"})
            assert r.status_code == 403 and r.json()["code"] == "origin_rejected"
    run(go())


def exchange_bodies(g):
    return [{}, {"grant": {}}, {"grant": "x"}, {"grant": None}, {"grants": 1}, [1], "x", None,
            {"grant": g, "origin": SAME_ORIGIN},  # the origin is the header, never the body
            {"grant": g, "extra": 1}, {"grant": {**g, "extra": 1}},
            {"grant": {k: v for k, v in g.items() if k != "jti"}}]


@pytest.mark.parametrize("index", range(12))
def test_a_body_that_is_not_exactly_a_grant_is_422_and_the_core_is_not_asked(index):
    async def go():
        spy = []
        rig = Rig(core_wrap=lambda core: spy.append(Spy(core)) or spy[0])
        g = await rig.a_grant()
        body = exchange_bodies(g)[index]
        async with rig.client() as c:
            r = await c.post(EXCHANGE, json=body, headers=SIGNED_IN_AT)
            assert r.status_code == 422 and r.json()["code"] == "invalid", (body, r.text)
            assert spy[0].accepted == [] and not set_cookie_of(r)
            r = await c.post(EXCHANGE, content=b"\xff\xfe", headers=SIGNED_IN_AT)
            assert r.status_code == 422 and spy[0].accepted == []
    run(go())


def test_a_grant_member_out_of_its_bounds_is_422():
    async def go():
        rig = Rig()
        g = await rig.a_grant()
        async with rig.client() as c:
            for bad in ({"signature": g["signature"][:-1]}, {"signature": g["signature"] + "A"},
                        {"iss": "has space"}, {"user": ""}, {"jti": "j" * 129}, {"exp": "1"}, {"exp": 1.5},
                        {"deployment_id": "dep_x"}):
                r = await exchange(c, {**g, **bad})
                assert r.status_code == 422 and r.json()["code"] == "invalid", bad
    run(go())


def test_a_session_cookie_sent_with_an_exchange_is_neither_needed_nor_asked_about():
    async def go():
        seen = []
        rig = Rig(lookup_wrap=lambda lk: seen.append(Counting(lk)) or seen[0])
        g = await rig.a_grant()
        seen[0].calls = 0
        async with rig.client() as c:
            rig.sign_in(c, "carol")
            r = await exchange(c, g)
            assert r.status_code == 200 and seen[0].calls == 0
            value = r.headers["set-cookie"].partition("=")[2].partition(";")[0]
            assert rig.world.sessions[value].user == "alice"  # the grant's user, not the cookie's
    run(go())


# ---- the rate ----

def test_the_61st_exchange_a_minute_from_one_address_is_429_and_another_address_is_unaffected(monkeypatch):
    # The limiter counts in fixed windows aligned to the clock: on a slow runner 61 exchanges could straddle a minute
    # boundary and start a fresh count. The clock stands still, 30 s into a window, so all 61 fall in one.
    monkeypatch.setattr(ed, "time", types.SimpleNamespace(time=lambda: 6_000_030.0))

    async def go():
        rig = Rig()
        g = await rig.a_grant()
        async with rig.client(source="198.51.100.9") as c:
            for i in range(60):
                r = await exchange(c, g, origin="https://foreign.example.test")  # refusals count too
                assert r.status_code == 403, i
            r = await exchange(c, g)
            assert r.status_code == 429 and r.json()["code"] == "throttled" and r.json()["retryable"] is True
            assert 1 <= int(r.headers["retry-after"]) <= 60 and not set_cookie_of(r)
        async with rig.client(source="198.51.100.10") as other:
            assert (await exchange(other, g)).status_code == 200
    run(go())


def test_the_grant_route_has_no_exchange_rate_limit_of_its_own_but_the_csrf_gate():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            rig.sign_in(c)
            csrf = await rig.csrf(c)
            for _ in range(70):
                assert (await rig.grant(c, headers=csrf)).status_code == 200
    run(go())


# ---- the core's refusals and faults ----

@pytest.mark.parametrize("exc, status, code", [
    (CoreError("forbidden", "authorization_stale"), 403, "authorization_stale"),
    (CoreError("not_found"), 404, "not_found"),
    (CoreError("invalid", "invalid"), 422, "invalid"),
    (CoreError("forbidden", "session_ended"), 401, "unauthenticated"),
    (CoreError("unavailable", "core_unavailable"), 503, "unavailable"),
    (CoreError("forbidden", "origin_rejected"), 503, "unavailable"),  # not a refusal a grant can have
    (CoreError("conflict", "grant_replayed"), 503, "unavailable"),
    (CoreError("throttled", "rate_limited"), 503, "unavailable"),
    (CoreError("gone"), 503, "unavailable"),
    (CoreError("forbidden", "unheard_of"), 503, "unavailable"),
])
def test_the_grant_route_maps_what_the_core_refuses(exc, status, code):
    async def go():
        spy = []
        rig = Rig(core_wrap=lambda core: spy.append(Spy(core, grant_exc=exc)) or spy[0])
        async with rig.client() as c:
            rig.sign_in(c)
            r = await rig.grant(c)
            assert r.status_code == status and r.json()["code"] == code, r.text
            if status == 401:
                assert COOKIE in (set_cookie_of(r) or "") and "max-age=0" in set_cookie_of(r).lower()
            else:
                assert not set_cookie_of(r)
            if status == 503:
                assert r.json()["retryable"] is True
    run(go())


@pytest.mark.parametrize("exc, status, code", [
    (CoreError("forbidden", "origin_rejected"), 403, "origin_rejected"),
    (CoreError("forbidden", "foreign_deployment"), 403, "foreign_deployment"),
    (CoreError("forbidden", "unknown_issuer"), 403, "unknown_issuer"),
    (CoreError("forbidden", "bad_signature"), 403, "bad_signature"),
    (CoreError("forbidden", "wrong_audience"), 403, "wrong_audience"),
    (CoreError("forbidden", "grant_expired"), 403, "grant_expired"),
    (CoreError("forbidden", "user_not_authorized"), 403, "user_not_authorized"),
    (CoreError("forbidden", "authorization_stale"), 403, "authorization_stale"),
    (CoreError("conflict", "grant_replayed"), 409, "grant_replayed"),
    (CoreError("not_found"), 404, "not_found"),
    (CoreError("unavailable", "core_unavailable"), 503, "unavailable"),
    (CoreError("forbidden", "session_ended"), 503, "unavailable"),  # no session is in play: not a code it has
    (CoreError("invalid", "invalid"), 503, "unavailable"),  # an exchange body is checked here first
    (CoreError("forbidden", "unheard_of"), 503, "unavailable"),
    (CoreError("conflict", "conflict"), 503, "unavailable"),
])
def test_the_exchange_route_maps_what_the_core_refuses_and_never_sets_a_cookie_on_one(exc, status, code):
    async def go():
        rig0 = Rig()
        g = await rig0.a_grant()
        spy = []
        rig = Rig(core_wrap=lambda core: spy.append(Spy(core, accept_exc=exc)) or spy[0])
        async with rig.client() as c:
            r = await exchange(c, g)
            assert not set_cookie_of(r), r.headers
            assert r.status_code == status and r.json()["code"] == code, r.text
    run(go())


def test_a_slow_core_is_503_on_both_routes():
    class Slow(Spy):
        async def issue_endpoint_grant(self, caller, audience):
            await asyncio.sleep(1)

        async def accept_endpoint_grant(self, grant, origin):
            await asyncio.sleep(1)

    async def go():
        rig = Rig(core_wrap=lambda core: Slow(core), core_timeout_s=0.05)
        g = (await Rig().a_grant())
        async with rig.client() as c:
            rig.sign_in(c)
            r = await rig.grant(c)
            assert r.status_code == 503 and r.json()["retryable"] is True
            r = await exchange(c, g)
            assert r.status_code == 503 and not set_cookie_of(r)
    run(go())


def test_a_grant_answer_that_breaks_the_contract_is_never_passed_on():
    async def go():
        spy = []
        rig = Rig(core_wrap=lambda core: spy.append(Spy(core, grant_answer={"iss": "x"})) or spy[0])
        async with rig.client() as c:
            rig.sign_in(c)
            r = await rig.grant(c)
            assert r.status_code == 503 and "iss" not in r.json()
    run(go())


def test_the_facade_logs_nothing_of_a_grant_or_a_session(caplog):
    async def go():
        caplog.set_level(logging.DEBUG)
        rig = Rig()
        g = await rig.a_grant()
        async with rig.client() as c:
            r = await exchange(c, g)
            value = r.headers["set-cookie"].partition("=")[2].partition(";")[0]
            await exchange(c, g)  # replayed
            spy = Rig(core_wrap=lambda core: Spy(core, accept_exc=RuntimeError(g["jti"] + value)))
            async with spy.client() as c2:
                await exchange(c2, g)
        text = caplog.text
        for secret in (g["jti"], g["signature"], value, g["user"]):
            assert secret not in text, secret
    run(go())


# ---- a stale core: session lookup draft 11 ----

def test_while_stale_a_write_on_an_exchanged_session_is_403_authorization_stale_and_the_cookie_is_kept():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            rig.sign_in(c, exchanged=True)
            csrf = await rig.csrf(c)
            assert (await c.post(PREFIX + "/contacts", json={}, headers=csrf)).status_code != 403
            rig.world.switches["endpoint_stale"] = "on"
            for method, path in (("POST", PREFIX + "/send-attempts"), ("POST", PREFIX + "/contacts"),
                                 ("POST", GRANTS), ("POST", PREFIX + "/logout")):
                r = await c.request(method, path, json={}, headers=csrf)
                assert r.status_code == 403 and r.json()["code"] == "authorization_stale", (path, r.text)
                assert r.json()["retryable"] is False
                assert not set_cookie_of(r), path  # the cookie is kept
            assert (await c.get(PREFIX + "/session")).status_code == 200  # reads are answered as for any session
            assert (await c.get(PREFIX + "/conversations")).status_code == 200
            rig.world.switches["endpoint_stale"] = "off"
            assert (await rig.grant(c, headers=csrf)).status_code == 200  # fresh again
    run(go())


def test_while_stale_a_session_that_was_not_exchanged_is_unaffected():
    async def go():
        rig = Rig()
        rig.world.switches["endpoint_stale"] = "on"
        async with rig.client() as c:
            rig.sign_in(c)  # an ordinary sign-in
            csrf = await rig.csrf(c)
            assert (await c.post(PREFIX + "/contacts", json={}, headers=csrf)).status_code != 403
            assert (await c.post(PREFIX + "/logout", headers=csrf)).status_code == 204
    run(go())


def test_the_stale_denial_comes_after_the_csrf_and_origin_checks():
    async def go():
        rig = Rig()
        rig.world.switches["endpoint_stale"] = "on"
        async with rig.client() as c:
            rig.sign_in(c, exchanged=True)
            csrf = await rig.csrf(c)
            r = await c.post(GRANTS, json={}, headers={"Origin": SAME_ORIGIN})
            assert r.json()["code"] == "csrf_failed"
            r = await c.post(GRANTS, json={}, headers={"X-CSRF-Token": csrf["X-CSRF-Token"]})
            assert r.json()["code"] == "origin_rejected"
    run(go())


def test_a_stale_core_issues_no_grant_and_accepts_none():
    async def go():
        rig = Rig()
        g = await rig.a_grant()
        rig.world.switches["endpoint_stale"] = "on"
        async with rig.client() as c:
            r = await exchange(c, g)
            assert r.status_code == 403 and r.json()["code"] == "authorization_stale" and not set_cookie_of(r)
            rig.sign_in(c)  # an ordinary session still asks, and is refused by the core
            r = await rig.grant(c)
            assert r.status_code == 403 and r.json()["code"] == "authorization_stale"
        rig.world.switches["endpoint_stale"] = "off"
        async with rig.client() as c:
            assert (await exchange(c, g)).status_code == 200  # a refused grant was not used up
    run(go())


def test_an_exchanged_session_is_not_cached_over_a_write():
    """Writes are never answered from the cache, so the staleness the lookup reports now is the one acted on."""
    async def go():
        rig = Rig()
        async with rig.client() as c:
            rig.sign_in(c, exchanged=True)
            csrf = await rig.csrf(c)
            assert (await c.get(PREFIX + "/conversations")).status_code == 200  # a read may be cached
            rig.world.switches["endpoint_stale"] = "on"
            r = await c.post(PREFIX + "/contacts", json={}, headers=csrf)
            assert r.status_code == 403 and r.json()["code"] == "authorization_stale"
    run(go())
