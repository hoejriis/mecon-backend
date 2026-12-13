"""Endpoint discovery in the facade (contracts/endpoint-discovery/v1, reader-core draft 17), slice 1a.

The routes are off by default; the catalogue's full form needs a valid session cookie; the identity answer is signed for
the nonce and host asked and limited per source; both routes are cross-origin and the Reader API still is not; a core
that refuses or answers wrongly is a 404 or a 503, never passed on. The signatures are checked with `cryptography`
against the documents the stub core signed, and the stub's canonical JSON against the contract's published vectors.
"""
from __future__ import annotations

import asyncio
import base64
import json
import pathlib
import types

import httpx
import pytest
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from jsonschema import Draft202012Validator

from mecon_reader_backend import FacadeConfig, create_app, endpoint_discovery as ed
from mecon_reader_backend.app import COOKIE, PREFIX
from mecon_reader_backend.fakes import build
from mecon_reader_backend.fakes.discovery import Discovery, deployment_id, jcs, key_of, public_text, seed_of
from mecon_reader_backend.http_core import HttpReaderCore
from mecon_reader_backend.ports import CoreError, Denied
from replay import BASE, SAME_ORIGIN, WORLDS
from stub_core import serve
from stub_reader_core import StubReaderCore

CONTRACT_DIR = pathlib.Path(__file__).resolve().parents[2] / "contracts" / "endpoint-discovery" / "v1"
CATALOGUE = "/.well-known/mecon/endpoints/v1/catalogue"
IDENTITY = "/.well-known/mecon/endpoints/v1/identity"
NONCE = "n1-ep-local"
HOST = "reader.example.test"
CATALOGUE_SCHEMA = Draft202012Validator(json.loads((CONTRACT_DIR / "schemas" / "catalogue.schema.json").read_text()))
IDENTITY_SCHEMA = Draft202012Validator(json.loads((CONTRACT_DIR / "schemas" / "identity.schema.json").read_text()))
WIRE = json.loads((CONTRACT_DIR / "fixtures" / "wire.json").read_text())


def run(coro):
    return asyncio.run(coro)


def raw_key(text: str) -> Ed25519PublicKey:
    return Ed25519PublicKey.from_public_bytes(base64.urlsafe_b64decode(text + "="))


def signature_ok(public_key: str, doc: dict) -> bool:
    body = {k: v for k, v in doc.items() if k != "signature"}
    try:
        raw_key(public_key).verify(base64.urlsafe_b64decode(doc["signature"] + "=="), jcs(body))
    except InvalidSignature:
        return False
    return True


class Rig:
    def __init__(self, *, discovery=True, lookup_wrap=None, **cfg):
        self.world, self.lookup, self.core = build(WORLDS["worlds"]["two-fleets"])
        self.world.reader_origins = (SAME_ORIGIN,)
        self.discovery = Discovery("https://reader.example.test", label="app-test", issued_at=1_800_000_000)
        if discovery:
            self.core.discovery = self.discovery
        port = lookup_wrap(self.lookup) if lookup_wrap else self.lookup
        cfg.setdefault("reader_origins", (SAME_ORIGIN,))
        cfg.setdefault("endpoint_discovery", True)
        self.app = create_app(port, self.core, FacadeConfig(**cfg))

    def client(self, user=None, *, source="203.0.113.7", **headers):
        c = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app, client=(source, 4000)), base_url=BASE,
                              headers=headers)
        if user:
            c.cookies.set(COOKIE, self.world.mint_session(user).credential, domain=HOST, path="/")
        return c


class Counting:
    """A session lookup that records every call."""

    def __init__(self, inner):
        self.inner, self.calls = inner, 0

    async def resolve(self, credential, purpose, **kw):
        self.calls += 1
        return await self.inner.resolve(credential, purpose, **kw)

    def revocations(self):
        return self.inner.revocations()


class Failing:
    def __init__(self, inner, exc=None, denied=None):
        self.inner, self.exc, self.denied = inner, exc, denied

    async def resolve(self, credential, purpose, **kw):
        if self.exc:
            raise self.exc
        return self.denied

    def revocations(self):
        return self.inner.revocations()


# ---- off by default ----

def test_the_routes_are_off_by_default():
    async def go():
        rig = Rig(endpoint_discovery=False)
        assert FacadeConfig().endpoint_discovery is False
        async with rig.client() as c:
            for path in (CATALOGUE, IDENTITY + "?nonce=" + NONCE):
                r = await c.get(path)
                assert r.status_code == 404 and r.json()["code"] == "not_found", path
                assert not [h for h in r.headers if h.startswith("access-control")]
            assert (await c.options(CATALOGUE, headers={"Access-Control-Request-Method": "GET",
                                                        "Origin": "https://x.example.org"})).status_code == 404
    run(go())


# ---- the catalogue: public and full ----

def test_a_request_with_no_session_gets_the_public_form_signed_by_the_root_key():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            r = await c.get(CATALOGUE)
        assert r.status_code == 200 and r.headers["content-type"].startswith("application/json")
        doc = r.json()
        assert not list(CATALOGUE_SCHEMA.iter_errors(doc))
        assert doc["form"] == "public" and doc["version"] == 1
        assert all(e["tls"]["mode"] == "public_ca" for e in doc["endpoints"])
        assert [e["origin"] for e in doc["endpoints"]] == ["https://reader.example.test"]
        assert signature_ok(doc["root_key"], doc)
        link = doc["root_chain"][0]
        assert link["from"] == doc["genesis_key"] and link["to"] == doc["root_key"]
        assert signature_ok(link["from"], link)
        genesis_raw = base64.urlsafe_b64decode(doc["genesis_key"] + "=")
        assert doc["deployment_id"] == deployment_id(genesis_raw)
    run(go())


def test_a_valid_session_cookie_gets_the_full_form():
    async def go():
        rig = Rig()
        async with rig.client("alice") as c:
            r = await c.get(CATALOGUE)
        doc = r.json()
        assert r.status_code == 200 and doc["form"] == "full" and not list(CATALOGUE_SCHEMA.iter_errors(doc))
        assert signature_ok(doc["root_key"], doc)
        assert any(e["tls"]["mode"] == "pinned_spki" for e in doc["endpoints"])
        assert any(e["origin"].startswith("https://192.0.2.") for e in doc["endpoints"])
    run(go())


def test_the_public_form_never_lists_a_pinned_key_or_an_address_literal():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            doc = (await c.get(CATALOGUE)).json()
        text = json.dumps(doc)
        assert "pinned_spki" not in text and "192.0.2." not in text and "pins" not in text
    run(go())


@pytest.mark.parametrize("how", ["unknown cookie", "revoked", "expired", "lookup down", "lookup denied"])
def test_no_valid_session_is_the_public_form_and_never_an_error_or_a_cleared_cookie(how):
    async def go():
        wrap = None
        if how == "lookup down":
            wrap = lambda inner: Failing(inner, exc=RuntimeError("down"))  # noqa: E731
        if how == "lookup denied":
            wrap = lambda inner: Failing(inner, denied=Denied("revoked"))  # noqa: E731
        rig = Rig(lookup_wrap=wrap)
        async with rig.client() as c:
            if how == "unknown cookie":
                c.cookies.set(COOKIE, "synthetic-not-a-session", domain=HOST, path="/")
            else:
                s = rig.world.mint_session("alice")
                if how == "revoked":
                    rig.world.revoke(s, "revoked")
                elif how == "expired":
                    from datetime import timedelta
                    from mecon_reader_backend.fakes.world import now
                    s.expires_at = now() - timedelta(seconds=1)
                c.cookies.set(COOKIE, s.credential, domain=HOST, path="/")
            r = await c.get(CATALOGUE)
        assert r.status_code == 200 and r.json()["form"] == "public", how
        assert "set-cookie" not in r.headers
    run(go())


def test_the_invite_header_is_ignored_in_this_slice():
    async def go():
        rig = Rig()
        async with rig.client(**{"Mecon-Invite": "A" * 30}) as c:
            r = await c.get(CATALOGUE)
        assert r.json()["form"] == "public"
    run(go())


def test_a_bearer_is_no_session_cookie():
    async def go():
        rig = Rig()
        async with rig.client(Authorization="Bearer synthetic-token") as c:
            assert (await c.get(CATALOGUE)).json()["form"] == "public"
    run(go())


def test_the_catalogue_is_not_shared_between_forms():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            r = await c.get(CATALOGUE)
        assert r.headers["cache-control"] == "private, no-cache" and r.headers["vary"] == "Cookie"
    run(go())


def test_the_session_lookup_is_asked_read_only_and_only_with_a_cookie():
    async def go():
        seen = []

        class Recording(Counting):
            async def resolve(self, credential, purpose, **kw):
                seen.append((purpose, kw.get("csrf_token"), kw.get("credential_kind", "cookie")))
                return await super().resolve(credential, purpose, **kw)
        rig = Rig(lookup_wrap=Recording)
        async with rig.client() as c:
            await c.get(CATALOGUE)
        assert seen == []  # no cookie, no lookup
        async with rig.client("alice") as c:
            await c.get(CATALOGUE)
        assert seen == [("read", None, "cookie")]
    run(go())


# ---- the identity answer ----

def test_the_identity_answer_names_host_nonce_deployment_and_instance_and_verifies():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            cat = (await c.get(CATALOGUE)).json()
            r = await c.get(IDENTITY, params={"nonce": NONCE}, headers={"Host": "Reader.Example.Test:8443"})
        assert r.status_code == 200
        doc = r.json()
        assert not list(IDENTITY_SCHEMA.iter_errors(doc))
        cloud = next(e for e in cat["endpoints"] if e["kind"] == "cloud")
        assert (doc["host"], doc["nonce"]) == ("reader.example.test", NONCE)
        assert doc["deployment_id"] == cat["deployment_id"] and doc["instance_id"] == cloud["instance_id"]
        assert doc["catalogue_version"] == cat["version"]
        assert signature_ok(cloud["instance_key"], doc)
        # another instance's key, a changed nonce or a changed host do not verify
        assert not signature_ok(cat["root_key"], doc)
        assert not signature_ok(cloud["instance_key"], {**doc, "nonce": "n2-ep-local"})
        assert not signature_ok(cloud["instance_key"], {**doc, "host": "other.example.test"})
    run(go())


def test_a_fresh_challenge_gets_a_fresh_signature():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            a = (await c.get(IDENTITY, params={"nonce": "nonce-aaaa"})).json()
            b = (await c.get(IDENTITY, params={"nonce": "nonce-bbbb"})).json()
        assert a["nonce"] != b["nonce"] and a["signature"] != b["signature"]
    run(go())


def test_the_identity_route_never_reads_or_sets_a_cookie():
    async def go():
        counting = {}
        rig = Rig(lookup_wrap=lambda inner: counting.setdefault("l", Counting(inner)))
        async with rig.client("alice") as c:
            r = await c.get(IDENTITY, params={"nonce": NONCE})
            bad = await c.get(IDENTITY, params={"nonce": "x"})
        assert r.status_code == 200 and bad.status_code == 400
        assert counting["l"].calls == 0
        assert "set-cookie" not in r.headers and "set-cookie" not in bad.headers
        assert "access-control-allow-credentials" not in r.headers
    run(go())


def test_the_identity_answer_is_never_cached():
    async def go():
        rig = Rig()
        async with rig.client() as c:
            r = await c.get(IDENTITY, params={"nonce": NONCE})
        assert r.headers["cache-control"] == "no-store"
    run(go())


@pytest.mark.parametrize("query", ["", "?nonce=", "?nonce=short", "?nonce=" + "a" * 65, "?nonce=has%20space1",
                                   "?nonce=semi;colon1", "?nonce=" + "é" * 8, "?nonce=aaaaaaaa&nonce=bbbbbbbb"])
def test_a_bad_nonce_is_400_with_the_facades_error_body(query):
    async def go():
        rig = Rig()
        async with rig.client() as c:
            r = await c.get(IDENTITY + query)
        assert r.status_code == 400, query
        assert set(r.json()) == {"code", "message", "request_id", "retryable"} and r.json()["code"] == "invalid"
        assert r.headers["access-control-allow-origin"] == "*"
    run(go())


@pytest.mark.parametrize("nonce", ["abcdefgh", "A" * 64, "a-b_c-d_", "n1-ep-local"])
def test_the_nonce_bounds_are_8_to_64_of_the_url_safe_alphabet(nonce):
    async def go():
        rig = Rig()
        async with rig.client() as c:
            r = await c.get(IDENTITY, params={"nonce": nonce})
        assert r.status_code == 200 and r.json()["nonce"] == nonce
    run(go())


@pytest.mark.parametrize("host", ["[::1]:8443", "[::1]", "reader.example.test.", "bad host", "a" * 260, "x:99999999"])
def test_a_host_that_is_no_plain_name_is_400(host):
    async def go():
        rig = Rig()
        async with rig.client() as c:
            r = await c.get(IDENTITY, params={"nonce": NONCE}, headers={"Host": host})
        assert r.status_code == 400, host
    run(go())


def test_request_host_lowercases_and_drops_the_port():
    assert ed.request_host({"host": "Reader.Example.TEST:8443"}) == "reader.example.test"
    assert ed.request_host({"host": "192.0.2.20:443"}) == "192.0.2.20"
    assert ed.request_host({"host": "localhost"}) == "localhost"
    assert ed.request_host({}) is None


# ---- the per-source limit ----

def test_601st_identity_request_a_minute_from_one_source_is_429_and_another_source_is_unaffected(monkeypatch):
    monkeypatch.setattr(ed, "time", types.SimpleNamespace(time=lambda: 1_800_000_030.0))

    async def go():
        rig = Rig()
        assert rig.app.state.config.identity_rate_per_min == 600
        async with rig.client(source="203.0.113.7") as c, rig.client(source="203.0.113.8") as other:
            for i in range(600):
                r = await c.get(IDENTITY, params={"nonce": NONCE})
                assert r.status_code == 200, i
            r = await c.get(IDENTITY, params={"nonce": NONCE})
            assert r.status_code == 429 and r.json()["code"] == "throttled" and r.json()["retryable"] is True
            assert r.headers["retry-after"] == "30"  # 30 s into the minute
            assert r.headers["access-control-allow-origin"] == "*"
            assert r.headers["access-control-expose-headers"] == "Retry-After"
            assert (await other.get(IDENTITY, params={"nonce": NONCE})).status_code == 200
            # the limit is per source: the catalogue is not counted
            assert (await c.get(CATALOGUE)).status_code == 200
    run(go())


def test_the_limit_starts_again_with_the_next_window_and_counts_bad_requests_too(monkeypatch):
    clock = {"t": 1_800_000_000.0}
    monkeypatch.setattr(ed, "time", types.SimpleNamespace(time=lambda: clock["t"]))

    async def go():
        rig = Rig(identity_rate_per_min=3)
        async with rig.client() as c:
            assert (await c.get(IDENTITY, params={"nonce": "bad"})).status_code == 400
            assert (await c.get(IDENTITY, params={"nonce": NONCE})).status_code == 200
            assert (await c.get(IDENTITY, params={"nonce": NONCE})).status_code == 200
            r = await c.get(IDENTITY, params={"nonce": NONCE})
            assert r.status_code == 429 and r.headers["retry-after"] == "60"
            clock["t"] += 60
            assert (await c.get(IDENTITY, params={"nonce": NONCE})).status_code == 200
    run(go())


def test_the_source_is_the_forwarded_client_only_behind_a_trusted_proxy():
    async def go():
        rig = Rig(identity_rate_per_min=1, trusted_proxies=("198.51.100.0/24",))
        async with rig.client(source="198.51.100.9") as proxy:
            a = await proxy.get(IDENTITY, params={"nonce": NONCE}, headers={"X-Forwarded-For": "192.0.2.1"})
            b = await proxy.get(IDENTITY, params={"nonce": NONCE}, headers={"X-Forwarded-For": "192.0.2.2"})
            again = await proxy.get(IDENTITY, params={"nonce": NONCE}, headers={"X-Forwarded-For": "192.0.2.1"})
        assert (a.status_code, b.status_code, again.status_code) == (200, 200, 429)
        # a peer that is not a trusted proxy cannot pick its own source
        async with rig.client(source="203.0.113.50") as direct:
            one = await direct.get(IDENTITY, params={"nonce": NONCE}, headers={"X-Forwarded-For": "192.0.2.77"})
            two = await direct.get(IDENTITY, params={"nonce": NONCE}, headers={"X-Forwarded-For": "192.0.2.78"})
        assert (one.status_code, two.status_code) == (200, 429)
    run(go())


def test_the_limiter_counts_per_key_in_fixed_windows():
    t = {"now": 100.0}
    lim = ed.FixedWindowLimiter(2, 60.0, clock=lambda: t["now"])
    assert [lim.admit("a"), lim.admit("a")] == [None, None]
    assert lim.admit("a") == 20 and lim.admit("b") is None
    t["now"] = 119.0
    assert lim.admit("a") == 1  # never 0: a client told to wait is told at least a second
    t["now"] = 120.0
    assert lim.admit("a") is None and lim.admit("a") is None and lim.admit("a") == 60


# ---- CORS ----

@pytest.mark.parametrize("path", [CATALOGUE, IDENTITY + "?nonce=" + NONCE])
def test_both_routes_answer_any_origin_with_no_credentials(path):
    async def go():
        rig = Rig()
        async with rig.client(Origin="https://app.example.org") as c:
            r = await c.get(path)
        assert r.status_code == 200
        assert r.headers["access-control-allow-origin"] == "*"
        assert "access-control-allow-credentials" not in r.headers
        assert r.headers["x-content-type-options"] == "nosniff"
        assert r.headers["content-type"].startswith("application/json")
    run(go())


@pytest.mark.parametrize("path,headers", [(CATALOGUE, "Mecon-Invite"), (IDENTITY, None)])
def test_a_preflight_is_answered_and_a_private_network_preflight_is_allowed(path, headers):
    async def go():
        rig = Rig()
        asked = {"Origin": "https://app.example.org", "Access-Control-Request-Method": "GET"}
        async with rig.client() as c:
            r = await c.options(path, headers=asked | {"Access-Control-Request-Private-Network": "true"})
            plain = await c.options(path, headers=asked)
        assert r.status_code == 204 and r.content == b""
        assert r.headers["access-control-allow-origin"] == "*"
        assert "GET" in r.headers["access-control-allow-methods"]
        assert r.headers["access-control-allow-private-network"] == "true"
        assert r.headers.get("access-control-allow-headers") == headers
        assert "access-control-allow-credentials" not in r.headers and "set-cookie" not in r.headers
        assert plain.status_code == 204 and "access-control-allow-private-network" not in plain.headers
    run(go())


def test_the_reader_api_still_sends_no_cors_header():
    async def go():
        rig = Rig()
        async with rig.client("alice", Origin="https://app.example.org") as c:
            for method, path in (("GET", "/health"), ("GET", "/session"), ("GET", "/devices"), ("OPTIONS", "/devices"),
                                 ("GET", "/no-such-route")):
                r = await c.request(method, PREFIX + path, headers={"Access-Control-Request-Method": "GET"})
                assert not [h for h in r.headers if h.startswith("access-control")], (method, path)
    run(go())


def test_errors_of_the_discovery_routes_carry_cors_so_a_browser_can_read_them():
    async def go():
        rig = Rig(discovery=False)
        async with rig.client() as c:
            r = await c.get(CATALOGUE)
        assert r.status_code == 404 and r.headers["access-control-allow-origin"] == "*"
    run(go())


# ---- what the core refuses or answers wrongly ----

def test_a_core_with_no_discovery_is_404_not_found_on_both_routes():
    async def go():
        rig = Rig(discovery=False)
        async with rig.client() as c:
            for r in (await c.get(CATALOGUE), await c.get(IDENTITY, params={"nonce": NONCE})):
                assert r.status_code == 404 and r.json()["code"] == "not_found"
    run(go())


def test_an_unavailable_core_is_503_retryable():
    async def go():
        rig = Rig()
        rig.core.unavailable = True
        async with rig.client() as c:
            for r in (await c.get(CATALOGUE), await c.get(IDENTITY, params={"nonce": NONCE})):
                assert r.status_code == 503 and r.json()["code"] == "unavailable" and r.json()["retryable"] is True
                assert r.headers["access-control-allow-origin"] == "*"
    run(go())


@pytest.mark.parametrize("kind", ["throttled", "forbidden", "invalid", "conflict"])
def test_any_other_core_refusal_is_503_never_passed_on(kind):
    async def go():
        rig = Rig()

        async def refuse(*a, **k):
            raise CoreError(kind)
        rig.core.endpoint_catalogue = rig.core.endpoint_identity = refuse
        async with rig.client() as c:
            for r in (await c.get(CATALOGUE), await c.get(IDENTITY, params={"nonce": NONCE})):
                assert r.status_code == 503, kind
    run(go())


def test_a_core_that_cannot_answer_in_time_is_503():
    async def go():
        rig = Rig(core_timeout_s=0.05)

        async def slow(*a, **k):
            await asyncio.sleep(1)
        rig.core.endpoint_catalogue = slow
        async with rig.client() as c:
            assert (await c.get(CATALOGUE)).status_code == 503
    run(go())


def test_the_wrong_form_is_never_passed_on():
    """The public form is asked for, the core answers the full one (pinned key, address literal): refused."""
    async def go():
        rig = Rig()

        async def wrong(form):
            return Discovery.catalogue(rig.discovery, "full")
        rig.core.endpoint_catalogue = wrong
        async with rig.client() as c:
            assert (await c.get(CATALOGUE)).status_code == 503
    run(go())


def test_the_form_member_must_be_the_form_asked_whichever_way_it_is_wrong():
    async def go():
        rig = Rig()

        async def labelled_full(form):  # asked public, a document labelled full that lists nothing private
            return {**rig.discovery.catalogue("public"), "form": "full"}

        async def public_for_a_session(form):  # asked full (a session), answered the public document
            return rig.discovery.catalogue("public")
        rig.core.endpoint_catalogue = labelled_full
        async with rig.client() as c:
            assert (await c.get(CATALOGUE)).status_code == 503
        rig.core.endpoint_catalogue = public_for_a_session
        async with rig.client("alice") as c:
            assert (await c.get(CATALOGUE)).status_code == 503
    run(go())


def test_a_public_form_that_lists_a_pin_or_an_address_literal_is_refused():
    async def go():
        rig = Rig()
        for tweak in ({"tls": {"mode": "pinned_spki", "pins": ["A" * 43]}}, {"origin": "https://192.0.2.9:8443"}):
            async def bad(form, tweak=tweak):
                doc = rig.discovery.catalogue("public")
                doc["endpoints"] = [{**doc["endpoints"][0], **tweak}]
                return doc
            rig.core.endpoint_catalogue = bad
            async with rig.client() as c:
                assert (await c.get(CATALOGUE)).status_code == 503, tweak
    run(go())


def test_an_identity_answer_for_another_nonce_or_host_is_never_passed_on():
    async def go():
        rig = Rig()
        for field, value in (("nonce", "nonce-zzzz"), ("host", "other.example.test")):
            async def bad(nonce, host, field=field, value=value):
                return {**rig.discovery.identity(nonce, host), field: value}
            rig.core.endpoint_identity = bad
            async with rig.client() as c:
                assert (await c.get(IDENTITY, params={"nonce": NONCE})).status_code == 503, field
    run(go())


class BrokenCore:
    """What a stub core answers over HTTP when it is wrong: the adapter checks the schema, the facade the rest."""

    def __init__(self, inner, broken):
        self.inner, self.broken = inner, broken

    def __getattr__(self, name):
        return getattr(self.inner, name)

    async def endpoint_catalogue(self, form):
        doc = await self.inner.endpoint_catalogue(form)
        return self.broken(doc)

    async def endpoint_identity(self, nonce, host):
        doc = await self.inner.endpoint_identity(nonce, host)
        return self.broken(doc)


@pytest.mark.parametrize("break_it", [
    lambda d: {k: v for k, v in d.items() if k != "signature"},
    lambda d: {**d, "signature": d["signature"][:-1]},
    lambda d: {**d, "extra": 1},
    lambda d: {**d, "contract": "x"},
    lambda d: {**d, "deployment_id": "dep_short"},
], ids=["no signature", "short signature", "extra member", "bad contract", "bad deployment id"])
def test_an_answer_that_breaks_the_contracts_schema_is_503_through_the_http_adapter(tmp_path, break_it):
    async def go():
        rig = Rig()
        token_file = tmp_path / "token"
        token_file.write_text("synthetic-service-token")
        stub = StubReaderCore(rig.world, "synthetic-service-token", core=BrokenCore(rig.core, break_it))
        async with serve(stub) as url:
            http_core = HttpReaderCore(url, str(token_file))
            app = create_app(rig.lookup, http_core, FacadeConfig(reader_origins=(SAME_ORIGIN,), endpoint_discovery=True))
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=BASE) as c:
                assert (await c.get(CATALOGUE)).status_code == 503
                assert (await c.get(IDENTITY, params={"nonce": NONCE})).status_code == 503
            await http_core.aclose()
    run(go())


def test_a_good_answer_goes_through_the_http_adapter_unchanged(tmp_path):
    async def go():
        rig = Rig()
        token_file = tmp_path / "token"
        token_file.write_text("synthetic-service-token")
        stub = StubReaderCore(rig.world, "synthetic-service-token", core=rig.core)
        async with serve(stub) as url:
            http_core = HttpReaderCore(url, str(token_file))
            app = create_app(rig.lookup, http_core, FacadeConfig(reader_origins=(SAME_ORIGIN,), endpoint_discovery=True))
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=BASE) as c:
                cat = (await c.get(CATALOGUE)).json()
                ident = (await c.get(IDENTITY, params={"nonce": NONCE})).json()
            assert cat == rig.discovery.catalogue("public") and not list(CATALOGUE_SCHEMA.iter_errors(cat))
            assert ident["nonce"] == NONCE and signature_ok(cat["endpoints"][0]["instance_key"], ident)
            # a core with no endpoint discovery: its 404 not_found is 404 here
            rig.core.discovery = None
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=BASE) as c:
                assert (await c.get(CATALOGUE)).status_code == 404
            await http_core.aclose()
    run(go())


# ---- the stub's canonical JSON and keys against the contract's published vectors ----

def test_the_stubs_canonical_json_matches_every_published_jcs_string_and_each_signature_verifies():
    signed = [v for v in WIRE["vectors"] if v["kind"] == "signed_document"]
    assert len(signed) == 5
    for v in signed:
        doc = {k: x for k, x in v["document"].items() if k != "signature"}
        assert jcs(doc).decode("utf-8") == v["jcs"], v["id"]
        assert signature_ok(v["public_key"], v["document"]), v["id"]
        assert v["document"]["signature"] == v["signature"]
        assert not signature_ok(v["public_key"], {**v["document"], "added": 1}), v["id"]  # a changed document fails


def test_the_stubs_seed_scheme_gives_the_published_keys_and_deployment_id():
    keys = next(v for v in WIRE["vectors"] if v["kind"] == "keys")
    for k in keys["keys"]:
        assert seed_of(k["label"]).hex() == k["seed_hex"], k["label"]
        assert public_text(key_of(k["label"])) == k["public_key"], k["label"]
    genesis = next(k for k in keys["keys"] if k["label"] == keys["deployment_genesis"])
    assert deployment_id(base64.urlsafe_b64decode(genesis["public_key"] + "=")) == keys["deployment_id"]


def test_the_stub_signs_what_the_published_vectors_sign():
    """Re-signing a published document with the published seed gives the published signature (Ed25519 is deterministic)."""
    keys = {k["label"]: k for k in next(v for v in WIRE["vectors"] if v["kind"] == "keys")["keys"]}
    for v in WIRE["vectors"]:
        if v["kind"] != "signed_document" or v["signed_by"] not in keys:
            continue
        doc = {k: x for k, x in v["document"].items() if k != "signature"}
        got = base64.urlsafe_b64encode(key_of(v["signed_by"]).sign(jcs(doc))).rstrip(b"=").decode()
        assert got == v["signature"], v["id"]


def test_jcs_sorts_keys_by_utf16_code_unit_and_writes_no_white_space():
    assert jcs({"b": 1, "a": [True, None, "x\"y"], "\U0001F600": 2, "￿": 3}) == (
        '{"a":[true,null,"x\\"y"],"b":1,"\U0001F600":2,"￿":3}'.encode())
    with pytest.raises(TypeError):
        jcs({"a": 1.5})
