"""A request body holding a lone UTF-16 surrogate escape is the caller's fault: 422, never a retryable 503 (Issue #262).

json.loads accepts "\\ud800", but it is no Unicode scalar value, and the body could not be encoded again to forward it
to the core (httpx raises UnicodeEncodeError, which `_call` reads as a core outage). The facade's body parsers refuse it.
"""
import asyncio
import json

import httpx
import pytest

from mecon_reader_backend import FacadeConfig, create_app
from mecon_reader_backend.app import COOKIE, PREFIX
from mecon_reader_backend.bodies import scalar_values_only as _scalar_values_only
from mecon_reader_backend.fakes import build
from mecon_reader_backend.ports import CoverageResult
from replay import BASE, SAME_ORIGIN, WORLDS

LONE = "\ud800"
PAIR = "\U0001F600"  # a valid astral character; JSON spells it as a surrogate pair "\ud83d\ude00"


def raw(body) -> bytes:
    """The body as JSON text with escapes (ensure_ascii), so a lone surrogate travels as the six characters \\ud800."""
    return json.dumps(body).encode("ascii")


@pytest.mark.parametrize("value", [LONE, "a" + LONE, "\udfff", {"k": [LONE]}, {LONE: 1}])
def test_a_lone_surrogate_anywhere_is_refused(value):
    with pytest.raises(ValueError):
        _scalar_values_only({"v": value})


@pytest.mark.parametrize("value", ["", "hi", PAIR, "\u00e6\u00f8\u00e5", ["x", {"y": None}], 3, None])
def test_valid_unicode_passes_unchanged(value):
    body = {"v": value}
    assert _scalar_values_only(body) is body


def test_the_escaped_pair_decodes_to_one_valid_character():
    parsed = json.loads(b'{"v":"\\ud83d\\ude00"}')
    assert _scalar_values_only(parsed) == {"v": PAIR}


def _client(app, world, user):
    c = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=BASE, headers={"Origin": SAME_ORIGIN})
    c.cookies.set(COOKIE, world.mint_session(user).credential, domain="reader.example.test", path="/")
    return c


def _send_body(w, text):
    return {"client_draft_id": "drf_1", "client_attempt_id": "att_u1", "identity_id": w.id_of("identities", "alice_id"),
            "target": {"kind": "contact", "id": w.id_of("contacts", "bob")}, "content": {"kind": "text", "text": text}}


def test_a_send_with_a_lone_surrogate_is_422_and_reaches_no_core():
    async def go():
        world, lookup, core = build(WORLDS["worlds"]["two-fleets"])
        world.reader_origins = (SAME_ORIGIN,)
        app = create_app(lookup, core, FacadeConfig(reader_origins=(SAME_ORIGIN,)))
        async with _client(app, world, "alice") as c:
            token = (await c.get(PREFIX + "/session")).json()["csrf_token"]
            hdr = {"X-CSRF-Token": token, "Idempotency-Key": "att_u1", "Content-Type": "application/json"}
            r = await c.post(PREFIX + "/send-attempts", headers=hdr, content=raw(_send_body(world, "hi " + LONE)))
            assert r.status_code == 422, r.text
            assert r.json()["code"] == "invalid" and r.json()["retryable"] is False
            assert LONE not in r.text and "\\ud800" not in r.text
            assert world.attempts == {}
            r = await c.post(PREFIX + "/send-attempts", headers=hdr, content=raw(_send_body(world, "hi " + PAIR)))
            assert r.status_code == 201, r.text
    asyncio.run(go())


class RecordingCoverage:
    def __init__(self):
        self.bodies = []

    async def create_source(self, caller, key, body):
        self.bodies.append(body)
        return CoverageResult(201, {"recorded": True})


def test_a_coverage_source_body_with_a_lone_surrogate_reaches_the_core_as_not_json():
    """The coverage routes pass an unparseable body on as None for the core to judge in the contract's order."""
    async def go():
        world, lookup, core = build(WORLDS["worlds"]["native-coverage"])
        world.reader_origins = (SAME_ORIGIN,)
        cov = RecordingCoverage()
        app = create_app(lookup, core, FacadeConfig(reader_origins=(SAME_ORIGIN,)), coverage_core=cov)
        user = next(iter(world.users))
        async with _client(app, world, user) as c:
            s = (await c.get(PREFIX + "/session")).json()
            assert s["capabilities"]["coverage_sources"] == "available"
            hdr = {"X-CSRF-Token": s["csrf_token"], "Idempotency-Key": "k1", "Content-Type": "application/json"}
            await c.post(PREFIX + "/coverage-sources", headers=hdr, content=raw({"label": "x" + LONE}))
            await c.post(PREFIX + "/coverage-sources", headers=hdr, content=raw({"label": "x" + PAIR}))
        assert cov.bodies == [None, {"label": "x" + PAIR}]
    asyncio.run(go())


def test_a_report_note_with_a_lone_surrogate_is_422_and_reaches_no_core():
    from test_reports import ReportsRig, message_body

    async def go():
        rig = ReportsRig()
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            cv, mg, _ = await rig.targets(c)
            hdr = {"X-CSRF-Token": token, "Content-Type": "application/json"}
            r = await c.post(PREFIX + "/reports", headers=hdr, content=raw(message_body(cv, mg, note="see " + LONE)))
            assert r.status_code == 422, r.text
            assert r.json()["code"] == "invalid" and r.json()["retryable"] is False
            assert "\\ud800" not in r.text
            assert rig.core.calls == []
            r = await c.post(PREFIX + "/reports", headers=hdr, content=raw(message_body(cv, mg, note="see " + PAIR)))
            assert r.status_code == 201, r.text
    asyncio.run(go())


@pytest.mark.parametrize("field", ["user", "jti"])
def test_an_exchange_grant_with_a_lone_surrogate_is_422_and_reaches_no_core(field):
    """The grant schema leaves `user` and `jti` free strings, so the parser itself must refuse the surrogate."""
    from test_endpoint_exchange import EXCHANGE, Rig as ExchangeRig, Spy

    async def go():
        rig = ExchangeRig(core_wrap=Spy)
        g = await rig.a_grant()
        g[field] = g[field][:-1] + LONE
        async with rig.client() as c:
            r = await c.post(EXCHANGE, content=raw({"grant": g}),
                             headers={"Origin": SAME_ORIGIN, "Content-Type": "application/json"})
            assert r.status_code == 422, r.text
            assert r.json()["code"] == "invalid" and r.json()["retryable"] is False
            assert "set-cookie" not in r.headers
        assert rig.core_port.accepted == []
    asyncio.run(go())


def test_a_token_mint_body_with_a_lone_surrogate_is_422_and_reaches_no_core():
    from test_tokens import TOKENS_PREFIX, Rig as TokensRig

    async def go():
        rig = TokensRig()
        async with rig.client("dora") as c:
            hdr = await rig.csrf(c) | {"Content-Type": "application/json"}
            r = await c.post(TOKENS_PREFIX + "/tokens", content=raw({"class": "agent", "label": "x" + LONE}), headers=hdr)
            assert r.status_code == 422, r.text
            assert r.json()["code"] == "invalid_value" and r.json()["retryable"] is False
            assert "\\ud800" not in r.text
        assert rig.tokens.calls == []
    asyncio.run(go())
