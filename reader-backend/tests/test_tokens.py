"""The access-token routes (contracts/access-tokens/v1) in the facade, the fake token core, and the HTTP adapter.

Mint, list and revoke take a browser session only. A request that presents a token is refused 403
`token_cannot_mint` before the lookup or the core is asked. The core's refusals keep their code, with the facade's
`message` and `request_id`; a mint's secret passes through once and is never logged.
"""
import asyncio
import json
import logging
import os
import re

import httpx
import pytest
import yaml
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

from mecon_reader_backend import FacadeConfig, create_app
from mecon_reader_backend.__main__ import build as build_entry
from mecon_reader_backend.__main__ import parse
from mecon_reader_backend.app import COOKIE, PREFIX
from mecon_reader_backend.fakes import FakeTokenCore, build
from mecon_reader_backend.http_core import HttpReaderCore
from mecon_reader_backend.http_tokens import HttpTokenCore, valid_answer, valid_token
from mecon_reader_backend.ports import Caller, CoreError
from mecon_reader_backend.tokens import DECLARED, PREFIX as TOKENS_PREFIX
from replay import BASE, REPO, SAME_ORIGIN, WORLDS
from stub_core import respond, serve
from test_http_lookup import Scripted, answer

ROOT = REPO / "contracts" / "access-tokens" / "v1"
DOC = yaml.safe_load((ROOT / "openapi.yaml").read_text(encoding="utf-8"))
REGISTRY = Registry().with_resource("urn:access-tokens", Resource.from_contents(DOC, default_specification=DRAFT202012))
ERROR_KEYS = {"code", "message", "request_id", "retryable"}
SERVICE_TOKEN = "synthetic-service-token-for-token-adapter-tests-7d2e"
SECRET_RE = re.compile(r"mtk_[0-9a-f]{64}")


def schema(name):
    return Draft202012Validator({"$ref": f"urn:access-tokens#/components/schemas/{name}"}, registry=REGISTRY)


def fixture(name):
    return json.loads((ROOT / "fixtures" / name).read_text())


def run(coro, bound=30):
    return asyncio.run(asyncio.wait_for(coro, bound))


class Recording:
    def __init__(self, inner):
        self.inner, self.calls = inner, []

    async def resolve(self, credential, purpose, **kw):
        self.calls.append(purpose)
        return await self.inner.resolve(credential, purpose, **kw)

    def revocations(self):
        return self.inner.revocations()


class Rig:
    def __init__(self, world="fleet-roles", token_core=None):
        self.world, inner, self.core = build(WORLDS["worlds"][world])
        self.world.reader_origins = (SAME_ORIGIN,)
        self.lookup = Recording(inner)
        self.tokens = token_core or FakeTokenCore(self.world)
        self.app = create_app(self.lookup, self.core, FacadeConfig(reader_origins=(SAME_ORIGIN,)),
                              token_core=self.tokens)

    def client(self, user=None, headers=None):
        c = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url=BASE,
                              headers={"Origin": SAME_ORIGIN, **(headers or {})})
        if user:
            self.session = self.world.mint_session(user)
            c.cookies.set(COOKIE, self.session.credential, domain="reader.example.test", path="/")
        return c

    async def csrf(self, c):
        r = await c.get(PREFIX + "/session")
        assert r.status_code == 200, r.text
        return {"X-CSRF-Token": r.json()["csrf_token"]}


AGENT = {"class": "agent", "label": "ops agent (synthetic)", "binding": {"areas": ["devices", "events"], "access": "read"}}


def assert_error(r, status, code, retryable=False):
    assert r.status_code == status, r.text
    body = r.json()
    assert set(body) == ERROR_KEYS and body["code"] == code and body["retryable"] is retryable, body
    assert re.fullmatch(r"req-[0-9]+", body["request_id"])
    if code in DOC["components"]["schemas"]["Error"]["properties"]["code"]["enum"]:
        assert not list(schema("Error").iter_errors(body))
    # else a Reader API answer the routes share (csrf_failed, origin_rejected, unavailable): its body, its codes
    assert r.headers["cache-control"] == "no-store"


# ---- the whole path through the fakes ----

def test_mint_use_list_and_revoke_an_agent_token():
    async def go():
        rig = Rig()
        async with rig.client("dora") as c:  # an Instance Admin
            r = await c.post(TOKENS_PREFIX + "/tokens", json=AGENT, headers=await rig.csrf(c))
            assert r.status_code == 201, r.text
            assert r.headers["cache-control"] == "no-store"
            minted = r.json()
            assert not list(schema("MintResult").iter_errors(minted))
            secret, tid = minted["secret"], minted["token"]["id"]
            assert SECRET_RE.fullmatch(secret)
            assert "set-cookie" not in r.headers
            listed = await c.get(TOKENS_PREFIX + "/tokens")
            assert listed.status_code == 200 and not list(schema("TokenList").iter_errors(listed.json()))
            assert [t["id"] for t in listed.json()["tokens"]] == [tid] and secret not in listed.text
        async with rig.client(headers={"Authorization": "Bearer " + secret}) as tool:
            assert (await tool.get(PREFIX + "/devices")).status_code == 200
        async with rig.client("dora") as c:
            r = await c.post(f"{TOKENS_PREFIX}/tokens/{tid}/revoke", headers=await rig.csrf(c))
            assert r.status_code == 200 and r.json()["revoked_reason"] == "revoked"
            assert not list(schema("Token").iter_errors(r.json())) and secret not in r.text
        async with rig.client(headers={"Authorization": "Bearer " + secret}) as tool:
            r = await tool.get(PREFIX + "/devices")
            assert r.status_code == 401 and "set-cookie" not in r.headers
    run(go())


# ---- a presented token mints, sees and ends nothing ----

ROUTES = [("POST", "/tokens", AGENT), ("GET", "/tokens", None), ("POST", "/tokens/tok-1/revoke", None)]


@pytest.mark.parametrize("method,path,body", ROUTES, ids=["mint", "list", "revoke"])
@pytest.mark.parametrize("authorization", ["live agent token", "unknown token", "malformed bearer", "basic"])
@pytest.mark.parametrize("with_session", [False, True])
def test_a_presented_token_is_403_token_cannot_mint_before_the_lookup_and_the_core(method, path, body, authorization,
                                                                                    with_session):
    async def go():
        rig = Rig()
        t = rig.world.mint_agent_token("dora", ["devices", "admin"], "write")
        value = {"live agent token": "Bearer " + t.credential, "unknown token": "Bearer mtk_" + "2" * 64,
                 "malformed bearer": "Bearer", "basic": "Basic ZG9yYTpwYXNz"}[authorization]
        async with rig.client("dora" if with_session else None, headers={"Authorization": value}) as c:
            r = await c.request(method, TOKENS_PREFIX + path, json=body, headers={"X-CSRF-Token": "x" * 20})
        assert_error(r, 403, "token_cannot_mint")
        assert "set-cookie" not in r.headers
        assert rig.lookup.calls == [] and rig.tokens.calls == []
    run(go())


def test_a_session_whose_caller_is_a_token_is_refused_by_the_core_too():
    """The core's own first check: a caller reference that is a token's (should one ever reach it)."""
    async def go():
        rig = Rig()
        t = rig.world.mint_agent_token("dora", ["devices"], "write")
        caller = await rig.lookup.inner.resolve(t.credential, "write", credential_kind="agent_token")
        with pytest.raises(CoreError) as e:
            await rig.tokens.mint_token(caller, dict(AGENT))
        assert e.value.code == "token_cannot_mint"
    run(go())


# ---- the session and its checks ----

@pytest.mark.parametrize("method,path,body", ROUTES, ids=["mint", "list", "revoke"])
def test_no_session_is_401_and_the_core_is_not_asked(method, path, body):
    async def go():
        rig = Rig()
        async with rig.client() as c:
            r = await c.request(method, TOKENS_PREFIX + path, json=body)
        assert_error(r, 401, "unauthenticated")
        assert rig.tokens.calls == []
    run(go())


@pytest.mark.parametrize("path", ["/tokens", "/tokens/tok-1/revoke"], ids=["mint", "revoke"])
def test_a_write_without_its_csrf_token_or_from_a_foreign_origin_is_refused_by_the_lookup(path):
    async def go():
        rig = Rig()
        async with rig.client("dora") as c:
            r = await c.post(TOKENS_PREFIX + path, json=AGENT)
            assert_error(r, 403, "csrf_failed")
            csrf = await rig.csrf(c)
            r = await c.post(TOKENS_PREFIX + path, json=AGENT,
                             headers=csrf | {"Origin": "https://foreign.example.test"})
            assert_error(r, 403, "origin_rejected")
        assert rig.tokens.calls == []
        assert "write" in rig.lookup.calls
    run(go())


def test_the_list_is_a_read_lookup():
    async def go():
        rig = Rig()
        async with rig.client("dora") as c:
            assert (await c.get(TOKENS_PREFIX + "/tokens")).status_code == 200
        assert rig.lookup.calls == ["read"]
    run(go())


# ---- the core's answers ----

@pytest.mark.parametrize("who,body,status,code", [
    ("alice", AGENT, 403, "forbidden"),  # a Fleet Owner may not mint an agent token
    ("dora", dict(AGENT, expires_in_s=59), 422, "invalid_expiry"),
    ("dora", dict(AGENT, expires_in_s=366 * 86400), 422, "invalid_expiry"),
    ("dora", dict(AGENT, label=""), 422, "invalid_value"),
    ("dora", dict(AGENT, **{"class": "master"}), 422, "invalid_value"),
    ("dora", dict(AGENT, fleet_id="nowhere"), 404, "not_found"),
    ("frank", {"class": "connector", "label": "c", "binding": {"device_id": "x"}}, 404, "not_found"),
])
def test_the_cores_refusals_keep_their_code(who, body, status, code):
    async def go():
        rig = Rig()
        async with rig.client(who) as c:
            r = await c.post(TOKENS_PREFIX + "/tokens", json=body, headers=await rig.csrf(c))
        assert_error(r, status, code)
        assert rig.tokens.calls == ["mintToken"]
    run(go())


@pytest.mark.parametrize("raw", [b"not json", b"[]", b'"agent"', b"{" * 3, b" " * (16 * 1024 + 1),
                                 b'{"class": "agent", "label": "' + b"x" * (16 * 1024) + b'"}'],
                         ids=["not json", "array", "string", "broken", "too large", "an object too large"])
def test_a_mint_body_that_is_not_a_json_object_is_422_invalid_value_and_the_core_is_not_asked(raw):
    async def go():
        rig = Rig()
        async with rig.client("dora") as c:
            r = await c.post(TOKENS_PREFIX + "/tokens", content=raw,
                             headers=await rig.csrf(c) | {"Content-Type": "application/json"})
        assert_error(r, 422, "invalid_value")
        assert rig.tokens.calls == []
    run(go())


@pytest.mark.parametrize("token_id", ["tok-", "tok-x", "1", "tok-1a", "tok-" + "9" * 61])
def test_a_malformed_token_id_is_404_after_the_session_and_the_core_is_not_asked(token_id):
    async def go():
        rig = Rig()
        async with rig.client() as c:
            assert_error(await c.post(f"{TOKENS_PREFIX}/tokens/{token_id}/revoke"), 401, "unauthenticated")
        async with rig.client("dora") as c:
            r = await c.post(f"{TOKENS_PREFIX}/tokens/{token_id}/revoke", headers=await rig.csrf(c))
        assert_error(r, 404, "not_found")
        assert rig.tokens.calls == []
    run(go())


def test_another_persons_token_is_404_and_untouched():
    async def go():
        rig = Rig()
        async with rig.client("dora") as c:
            minted = (await c.post(TOKENS_PREFIX + "/tokens", json=AGENT, headers=await rig.csrf(c))).json()
        async with rig.client("alice") as c:
            r = await c.post(f"{TOKENS_PREFIX}/tokens/{minted['token']['id']}/revoke", headers=await rig.csrf(c))
            assert_error(r, 404, "not_found")
            assert (await c.get(TOKENS_PREFIX + "/tokens")).json() == {"tokens": []}
        assert rig.tokens.records[minted["token"]["id"]]["revoked_at"] is None
    run(go())


@pytest.mark.parametrize("op,method,path", [("mint_token", "POST", "/tokens"), ("list_tokens", "GET", "/tokens"),
                                            ("revoke_token", "POST", "/tokens/tok-1/revoke")])
def test_a_rate_limited_answer_passes_through_with_retry_after(op, method, path):
    async def go():
        rig = Rig()

        async def limited(*a, **k):
            raise CoreError("throttled", "rate_limited", retry_after_s=41)
        setattr(rig.tokens, op, limited)
        async with rig.client("dora") as c:
            r = await c.request(method, TOKENS_PREFIX + path, json=AGENT if op == "mint_token" else None,
                                headers=await rig.csrf(c))
        assert_error(r, 429, "rate_limited", True)
        assert r.headers["retry-after"] == "41"
    run(go())


def test_a_session_the_core_finds_ended_is_401_with_the_cookie_cleared():
    async def go():
        rig = Rig()
        async with rig.client("dora") as c:
            csrf = await rig.csrf(c)  # the lookup still answers: only the core finds the session ended

            async def ended(*a, **k):
                raise CoreError("forbidden", "session_ended", retryable=False)
            rig.tokens.list_tokens = ended
            r = await c.get(TOKENS_PREFIX + "/tokens", headers=csrf)
        assert_error(r, 401, "unauthenticated")
        assert "max-age=0" in r.headers["set-cookie"].lower()
    run(go())


def test_a_core_that_cannot_answer_is_503_retryable():
    async def go():
        rig = Rig()
        rig.tokens.unavailable = True
        async with rig.client("dora") as c:
            r = await c.get(TOKENS_PREFIX + "/tokens")
        assert_error(r, 503, "unavailable", True)

        async def odd(*a, **k):
            raise CoreError("conflict", "something_new")
        rig.tokens.unavailable = False
        rig.tokens.list_tokens = odd
        async with rig.client("dora") as c:
            r = await c.get(TOKENS_PREFIX + "/tokens")
        assert_error(r, 503, "unavailable", True)
    run(go())


def test_the_routes_are_absent_without_a_token_core():
    async def go():
        world, lookup, core = build(WORLDS["worlds"]["fleet-roles"])
        app = create_app(lookup, core, FacadeConfig(reader_origins=(SAME_ORIGIN,)))
        assert not hasattr(app.state, "token_operations")
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=BASE) as c:
            assert (await c.get(TOKENS_PREFIX + "/tokens")).status_code == 404
    run(go())


def test_the_secret_is_never_logged(caplog):
    caplog.set_level(logging.DEBUG)

    async def go():
        rig = Rig()
        async with rig.client("dora") as c:
            csrf = await rig.csrf(c)
            minted = (await c.post(TOKENS_PREFIX + "/tokens", json=AGENT, headers=csrf)).json()

            async def broken(*a, **k):
                raise RuntimeError(minted["secret"])  # even an exception that holds it
            rig.tokens.list_tokens = broken
            r = await c.get(TOKENS_PREFIX + "/tokens")
            assert r.status_code == 503
        async with rig.client(headers={"Authorization": "Bearer " + minted["secret"]}) as c:
            await c.get(PREFIX + "/devices")
            await c.post(TOKENS_PREFIX + "/tokens", json=AGENT)
        return minted["secret"]
    secret = run(go())
    assert secret not in caplog.text and secret[4:] not in caplog.text
    assert not any(secret in str(r.args) for r in caplog.records)


# ---- the guards: the routes and statuses as the document says ----

def test_the_routes_are_the_documents_operations_at_their_paths():
    world, lookup, core = build(WORLDS["worlds"]["fleet-roles"])
    app = create_app(lookup, core, token_core=FakeTokenCore(world))
    want = {op["operationId"]: (m.upper(), TOKENS_PREFIX + path) for path, item in DOC["paths"].items()
            for m, op in item.items()}
    assert app.state.token_operations == want
    assert DOC["servers"][0]["url"] == TOKENS_PREFIX


def test_the_declared_status_table_matches_the_document():
    doc = {op["operationId"]: {int(s) for s in op["responses"]} for item in DOC["paths"].values()
           for op in item.values()}
    assert {op: set(s) for op, s in DECLARED.items()} == doc


def test_every_code_the_routes_answer_from_the_core_is_one_the_document_names():
    from mecon_reader_backend.tokens import CODES
    enum = set(DOC["components"]["schemas"]["Error"]["properties"]["code"]["enum"])
    assert set(CODES) | {"unauthenticated", "rate_limited"} <= enum


# ---- the HTTP adapter ----

C = Caller(session_ref="sr_synthetic_tokens_1", user_id="usr_synthetic_dora", display_name="Dora (synthetic)",
           role="instance_admin", break_glass=False,
           capabilities={"devices": "available", "messaging": "available", "send": "available", "events": "available",
                         "observations": "available"},
           expires_at=__import__("datetime").datetime(2099, 1, 1, tzinfo=__import__("datetime").timezone.utc))
REF = {"user_id": C.user_id, "session_ref": C.session_ref}


def token_file(tmp_path, value=SERVICE_TOKEN):
    p = tmp_path / "core.token"
    p.write_text(value + "\n")
    os.chmod(p, 0o600)
    return p


def outcome(x):
    return (x.kind, x.code, x.retryable, x.retry_after_s) if isinstance(x, CoreError) else x


async def adapter_calls(tmp_path, handlers, invocations, timeout_s=2.0):
    pending = list(handlers)

    async def handler(req, receive, send):
        await pending.pop(0)(req, receive, send)
    app = Scripted(handler)
    got = []
    async with serve(app) as base:
        core = HttpTokenCore(base + "/prefix", token_file(tmp_path), timeout_s=timeout_s)
        try:
            for method, args in invocations:
                try:
                    got.append(await getattr(core, method)(*args))
                except CoreError as e:
                    got.append(e)
        finally:
            await core.aclose()
    return [outcome(g) for g in got], app.seen


UNAVAILABLE = ("unavailable", "core_unavailable", True, None)
MINT = fixture("mint-agent.json")
LIST = fixture("token-list.json")
REVOKED = fixture("revoked.json")


def test_each_operation_sends_its_body_to_its_path_with_the_service_token(tmp_path):
    got, seen = run(adapter_calls(tmp_path, [answer(201, MINT), answer(200, LIST), answer(200, REVOKED)],
                                  [("mint_token", (C, AGENT)), ("list_tokens", (C,)), ("revoke_token", (C, "tok-1"))]))
    assert got == [MINT, LIST, REVOKED]
    assert [(s["method"], s["path"]) for s in seen] == [("POST", "/prefix/tokens/mint"), ("POST", "/prefix/tokens/list"),
                                                        ("POST", "/prefix/tokens/revoke")]
    assert [s["body"] for s in seen] == [{"caller": REF, "token": AGENT}, {"caller": REF},
                                         {"caller": REF, "token_id": "tok-1"}]
    assert all(s["headers"]["authorization"] == "Bearer " + SERVICE_TOKEN for s in seen)
    assert all("bearer_presented" not in s["body"] for s in seen)


def r(code, retryable=False, **extra):
    return dict({"code": code, "retryable": retryable}, **extra)


REFUSALS = [
    ("401 unauthenticated", 401, r("unauthenticated"), ("forbidden", "session_ended", False, None)),
    ("403 token_cannot_mint", 403, r("token_cannot_mint"), ("forbidden", "token_cannot_mint", False, None)),
    ("403 forbidden", 403, r("forbidden"), ("forbidden", "forbidden", False, None)),
    ("404 not_found", 404, r("not_found"), ("not_found", "not_found", False, None)),
    ("422 invalid_value", 422, r("invalid_value"), ("invalid", "invalid_value", False, None)),
    ("422 invalid_expiry", 422, r("invalid_expiry"), ("invalid", "invalid_expiry", False, None)),
    ("422 fleet_mismatch", 422, r("fleet_mismatch"), ("invalid", "fleet_mismatch", False, None)),
    ("429 rate_limited", 429, r("rate_limited", True, retry_after_s=12), ("throttled", "rate_limited", True, 12)),
    ("503 core_unavailable", 503, r("core_unavailable", True), UNAVAILABLE),
    ("422 malformed_request", 422, r("malformed_request"), UNAVAILABLE),
    ("401 service_unauthorized", 401, {"code": "service_unauthorized"}, UNAVAILABLE),
    ("a code its status does not carry", 404, r("forbidden"), UNAVAILABLE),
    ("an undeclared status", 409, r("conflict"), UNAVAILABLE),
    ("a refusal with an extra member", 403, r("forbidden", detail="x"), UNAVAILABLE),
    ("a refusal without retryable", 403, {"code": "forbidden"}, UNAVAILABLE),
    ("a 2xx on a refusal's status", 200, MINT, UNAVAILABLE),
    ("not JSON", 403, b"<html>", UNAVAILABLE),
]


def test_each_refusal_keeps_its_meaning(tmp_path):
    handlers = [answer(status, body) for _, status, body, _ in REFUSALS]
    got, _ = run(adapter_calls(tmp_path, handlers, [("list_tokens", (C,))] * len(REFUSALS)), bound=60)
    assert {n: g for (n, _, _, want), g in zip(REFUSALS, got) if g != want} == {}


def test_a_429_takes_its_wait_from_the_body_else_the_header(tmp_path):
    handlers = [answer(429, r("rate_limited", True), extra=[(b"retry-after", b"33")]),
                answer(429, r("rate_limited", True, retry_after_s=5), extra=[(b"retry-after", b"33")])]
    got, _ = run(adapter_calls(tmp_path, handlers, [("list_tokens", (C,))] * 2))
    assert got == [("throttled", "rate_limited", True, 33), ("throttled", "rate_limited", True, 5)]


def _with(doc, path, value):
    doc = json.loads(json.dumps(doc))
    *head, last = path
    target = doc
    for k in head:
        target = target[k]
    if value is KeyError:
        del target[last]
    else:
        target[last] = value
    return doc


BAD_ANSWERS = [
    ("mint without its secret", "mint_token", 201, _with(MINT, ["secret"], KeyError)),
    ("mint with a short secret", "mint_token", 201, _with(MINT, ["secret"], "mtk_" + "0" * 63)),
    ("mint with an uppercase secret", "mint_token", 201, _with(MINT, ["secret"], "mtk_" + "A" * 64)),
    ("mint with an extra member", "mint_token", 201, dict(MINT, hash="0" * 64)),
    ("mint with a token that has a secret", "mint_token", 201, _with(MINT, ["token", "secret"], MINT["secret"])),
    ("mint answered 200", "mint_token", 200, MINT),
    ("list with a secret beside a token", "list_tokens", 200, _with(LIST, ["tokens", 0, "secret"], MINT["secret"])),
    ("list not a list", "list_tokens", 200, {"tokens": {}}),
    ("list with a mint answer", "list_tokens", 200, MINT),
    ("revoke with an unknown reason", "revoke_token", 200, _with(REVOKED, ["revoked_reason"], "lost")),
    ("revoke answered 201", "revoke_token", 201, REVOKED),
]


@pytest.mark.parametrize("name,method,status,body", BAD_ANSWERS, ids=[b[0] for b in BAD_ANSWERS])
def test_an_answer_that_breaks_the_contract_is_core_unavailable(name, method, status, body, tmp_path):
    args = {"mint_token": (C, AGENT), "list_tokens": (C,), "revoke_token": (C, "tok-1")}[method]
    got, _ = run(adapter_calls(tmp_path, [answer(status, body)], [(method, args)]))
    assert got == [UNAVAILABLE]


def test_the_contracts_records_are_valid_and_its_refused_documents_are_refused():
    examples = fixture("examples.json")
    assert valid_token(examples["token_record"]) and valid_token(examples["token_record_device"])
    for name in ("mint-agent.json", "mint-bridge.json", "mint-connector.json"):
        assert valid_answer("mintToken", fixture(name)), name
    assert valid_answer("listTokens", LIST) and valid_answer("revokeToken", REVOKED)
    refused = {k: v for k, v in examples["invalid"].items() if k.startswith("token_")}
    assert len(refused) == 13
    assert [k for k, v in refused.items() if valid_token(v)] == []


def test_a_redacted_device_id_is_valid_only_after_the_minter_lost_access():
    rec = dict(fixture("examples.json")["token_record_device"], binding={"device_id": None},
               revoked_at=1000030, revoked_reason="minter_lost_role")
    assert valid_token(rec) and not list(schema("Token").iter_errors(rec))
    rec["revoked_reason"] = "revoked"
    assert not valid_token(rec) and list(schema("Token").iter_errors(rec))


def test_a_refused_service_token_is_logged_once_until_accepted(tmp_path, caplog):
    caplog.set_level(logging.ERROR)
    handlers = [answer(401, {"code": "service_unauthorized"})] * 3 + [answer(200, LIST)]
    got, _ = run(adapter_calls(tmp_path, handlers, [("list_tokens", (C,))] * 4))
    assert got == [UNAVAILABLE] * 3 + [LIST]
    msgs = [rec.getMessage() for rec in caplog.records if rec.levelno == logging.ERROR]
    assert len(msgs) == 2, msgs  # once when it starts, once when it stops


def test_malformed_request_is_logged_once_per_operation(tmp_path, caplog):
    caplog.set_level(logging.ERROR)
    handlers = [answer(422, r("malformed_request"))] * 3
    run(adapter_calls(tmp_path, handlers, [("list_tokens", (C,)), ("list_tokens", (C,)), ("mint_token", (C, AGENT))]))
    msgs = [rec.getMessage() for rec in caplog.records if "malformed_request" in rec.getMessage()]
    assert len(msgs) == 2


def test_a_core_that_stalls_is_core_unavailable_within_the_timeout(tmp_path):
    async def stall(req, receive, send):
        await asyncio.sleep(3)
        await respond(send, 200, json.dumps(LIST).encode())
    got, _ = run(adapter_calls(tmp_path, [stall], [("list_tokens", (C,))], timeout_s=0.3))
    assert got == [UNAVAILABLE]


def test_a_redirect_is_not_followed(tmp_path):
    got, seen = run(adapter_calls(tmp_path, [answer(307, b"", extra=[(b"location", b"/elsewhere")])],
                                  [("list_tokens", (C,))]))
    assert got == [UNAVAILABLE] and len(seen) == 1


def test_the_secret_of_a_mint_never_reaches_the_adapters_log(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    bad = dict(MINT, extra=True)
    got, _ = run(adapter_calls(tmp_path, [answer(201, MINT), answer(201, bad)], [("mint_token", (C, AGENT))] * 2))
    assert got[0] == MINT and got[1] == UNAVAILABLE
    assert MINT["secret"] not in caplog.text and MINT["secret"][4:] not in caplog.text


def test_the_facade_over_the_adapter_relays_a_mint_and_a_refusal(tmp_path):
    async def go():
        script = [answer(201, MINT), answer(422, r("invalid_expiry")), answer(429, r("rate_limited", True,
                                                                                      retry_after_s=8))]

        async def handler(req, receive, send):
            await script.pop(0)(req, receive, send)
        app = Scripted(handler)
        async with serve(app) as base:
            tokens = HttpTokenCore(base, token_file(tmp_path))
            rig = Rig(token_core=tokens)
            async with rig.client("dora") as c:
                csrf = await rig.csrf(c)
                r1 = await c.post(TOKENS_PREFIX + "/tokens", json=AGENT, headers=csrf)
                r2 = await c.post(TOKENS_PREFIX + "/tokens", json=AGENT, headers=csrf)
                r3 = await c.post(TOKENS_PREFIX + "/tokens", json=AGENT, headers=csrf)
            await tokens.aclose()
        assert r1.status_code == 201 and r1.json() == MINT
        assert_error(r2, 422, "invalid_expiry")
        assert_error(r3, 429, "rate_limited", True)
        assert r3.headers["retry-after"] == "8"
        assert app.seen[0]["body"]["caller"]["session_ref"] == rig.app.state.sessions.lookup.inner.world.session_ref(
            rig.session)
    run(go())


def test_the_entry_point_wires_the_token_adapter(tmp_path):
    p = token_file(tmp_path)
    app, _, _ = build_entry(parse(["--core-url", "http://core.internal:8080/prefix", "--token-file", str(p),
                                   "--core-timeout-s", "3"]))
    assert set(app.state.token_operations) == {"mintToken", "listTokens", "revokeToken"}
    route = next(r for r in app.routes if getattr(r, "name", None) == "mintToken")
    assert route.path == TOKENS_PREFIX + "/tokens"


# ---- the reader-core adapter: an agent token's rate limit on a caller-scoped operation ----

async def _reader_calls(tmp_path, handlers, method, args):
    pending = list(handlers)

    async def handler(req, receive, send):
        await pending.pop(0)(req, receive, send)
    got = []
    async with serve(Scripted(handler)) as base:
        core = HttpReaderCore(base, token_file(tmp_path))
        try:
            for _ in handlers:
                try:
                    got.append(await getattr(core, method)(*args))
                except CoreError as e:
                    got.append(e)
        finally:
            await core.aclose()
    return [outcome(g) for g in got]


@pytest.mark.parametrize("method,args", [("list_devices", (C, None, 50)), ("list_conversations", (C, None, 50)),
                                         ("create_lease", (C,)), ("read_events", (C, None, 0.0))])
def test_the_reader_core_adapter_keeps_a_cores_rate_limited_on_any_caller_operation(tmp_path, method, args):
    handlers = [answer(429, r("rate_limited", True, retry_after_s=7)),
                answer(429, r("rate_limited", True), extra=[(b"retry-after", b"19")]),
                answer(429, r("rate_limited", False, retry_after_s=7)),  # rate_limited is retryable
                answer(429, r("rate_limited", True, retry_after_s=7, detail="x"))]
    got = run(_reader_calls(tmp_path, handlers, method, args))
    assert got[:2] == [("throttled", "rate_limited", True, 7), ("throttled", "rate_limited", True, 19)]
    assert got[2:] == [UNAVAILABLE, UNAVAILABLE]


def test_a_429_throttled_where_only_rate_limited_is_declared_is_still_core_unavailable(tmp_path):
    got = run(_reader_calls(tmp_path, [answer(429, r("throttled", True, retry_after_s=7))], "list_devices",
                            (C, None, 50)))
    assert got == [UNAVAILABLE]
