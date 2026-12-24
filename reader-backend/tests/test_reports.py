"""The facade's own rules for reports (Reader API draft 27, reader-core draft 19), apart from the published cases.

The facade serves `POST /reports` by forwarding it to the core, and only for a session whose lookup says
`capabilities.reports` is `available`. It validates the request against `ReportRequest`, passes the caller and the request
on, and maps the status. Whether the caller can read the target, the one report per user and target and what is stored
are the core's, so these tests pin the facade's part: the gate, the validation, the forwarding, the status mapping and
that the note goes to the core and nowhere else.
"""
import logging
from dataclasses import replace

import httpx
import pytest

from mecon_reader_backend import FacadeConfig, create_app
from mecon_reader_backend.app import PREFIX
from mecon_reader_backend.fakes import build
from mecon_reader_backend.fakes.world import now
from mecon_reader_backend.ports import CoreError
from replay import BASE, SAME_ORIGIN, WORLDS, schema_validator
from test_facade import Raising, Rig, _write_caps, assert_error, run

NOTE = "a note nobody else may read (synthetic) 7f3a91"


class ReportSpy:
    """The fake core, recording `create_report` and raising a chosen refusal on it."""

    def __init__(self, inner, raises=None):
        self.inner, self.raises, self.calls = inner, raises, []

    def __getattr__(self, name):
        attr = getattr(self.inner, name)
        if name != "create_report":
            return attr

        async def call(*args):
            self.calls.append((name, *args[1:]))
            if self.raises:
                raise self.raises
            return await attr(*args)
        return call


class ReportsRig(Rig):
    """The reports world: the fake lookup says `reports` is `available`."""

    def __init__(self, lookup_wrap=None, core_raises=None, **cfg):
        self.world, self.lookup, inner = build(WORLDS["worlds"]["reports"])
        self.world.reader_origins = (SAME_ORIGIN,)
        self.core = ReportSpy(inner, core_raises)
        self.port = lookup_wrap(self.lookup) if lookup_wrap else self.lookup
        cfg.setdefault("reader_origins", (SAME_ORIGIN,))
        self.app = create_app(self.port, self.core, FacadeConfig(**cfg))

    async def targets(self, c):
        """(conversation id, a message id, the contact id) of Alice's conversation with Bob."""
        conv = next(i for i in (await c.get(PREFIX + "/conversations")).json()["items"] if i["title"] == "Bob (synthetic)")
        msgs = (await c.get(PREFIX + f"/conversations/{conv['id']}/messages")).json()["items"]
        contact = next(i for i in (await c.get(PREFIX + "/contacts")).json()["items"] if i["display_name"] == "Bob (synthetic)")
        return conv["id"], msgs[0]["message_id"], contact["id"]


def message_body(cv, mg, **kw):
    return dict({"target": "message", "conversation_id": cv, "message_id": mg, "reason": "spam"}, **kw)


def contact_body(cv, ct, **kw):
    return dict({"target": "contact", "conversation_id": cv, "contact_id": ct, "reason": "harassment"}, **kw)


@pytest.mark.parametrize("state", ["available", "unavailable", "forbidden", None])
def test_the_session_reports_the_capability_exactly_as_the_lookup_sends_it_and_omits_it_when_absent(state):
    async def go():
        rig = ReportsRig(lookup_wrap=_write_caps(state, "reports"))
        async with rig.client("alice") as c:
            caps = (await c.get(PREFIX + "/session")).json()["capabilities"]
            if state is None:
                assert "reports" not in caps
            else:
                assert caps["reports"] == state
    run(go())


@pytest.mark.parametrize("value", ["maybe", None, 1, True])
def test_a_caller_with_a_bad_reports_state_fails_closed(value):
    async def go():
        rig = ReportsRig(lookup_wrap=lambda inner: Raising(inner, answer=lambda a: replace(
            a, capabilities={**a.capabilities, "reports": value})))
        async with rig.client("alice") as c:
            assert_error(await c.get(PREFIX + "/session"), 503, "unavailable", True)
    run(go())


@pytest.mark.parametrize("state", ["unavailable", "forbidden", None])
def test_the_route_answers_404_after_the_session_unless_the_capability_is_available(state):
    async def go():
        rig = ReportsRig(lookup_wrap=_write_caps(state, "reports"))
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            cv, mg, ct = await rig.targets(c)
            hdr = {"X-CSRF-Token": token}
            assert_error(await c.post(PREFIX + "/reports", headers=hdr, json=message_body(cv, mg)), 404, "not_found", False)
            # not even validated: a body that would be 422 is 404 while reports are not served
            assert_error(await c.post(PREFIX + "/reports", headers=hdr, json={"nope": 1}), 404, "not_found", False)
            assert rig.core.calls == []
        async with rig.client() as anon:  # the session comes first
            assert_error(await anon.post(PREFIX + "/reports", json={}), 401, "unauthenticated", False)
    run(go())


def test_an_agent_token_never_has_the_capability_so_the_route_is_404_for_it():
    async def go():
        rig = ReportsRig()
        token = rig.world.mint_agent_token("alice", ["devices", "messaging", "send", "events", "observations"], "write")
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=rig.app), base_url=BASE) as c:
            auth = {"Authorization": f"Bearer {token.credential}"}
            assert (await c.get(PREFIX + "/session", headers=auth)).json()["capabilities"]["reports"] == "forbidden"
            body = {"target": "message", "conversation_id": "cnv_x", "message_id": "msg_x", "reason": "spam"}
            assert_error(await c.post(PREFIX + "/reports", headers=auth, json=body), 404, "not_found", False)
        assert rig.core.calls == []
    run(go())


def test_a_report_is_forwarded_as_sent_and_answered_201_then_200_as_the_core_did():
    async def go():
        rig = ReportsRig()
        async with rig.client("alice") as c:
            hdr = {"X-CSRF-Token": await rig.csrf(c)}
            cv, mg, ct = await rig.targets(c)
            body = message_body(cv, mg, note=NOTE)
            r = await c.post(PREFIX + "/reports", json=body, headers=hdr)
            assert r.status_code == 201 and r.headers["cache-control"] == "no-store"
            assert not list(schema_validator("Report").iter_errors(r.json()))
            assert rig.core.calls[-1] == ("create_report", body)
            assert (r.json()["target"], r.json()["message_id"], r.json()["reason"]) == ("message", mg, "spam")
            assert NOTE not in r.text and "note" not in r.json()
            rid = r.json()["report_id"]
            again = await c.post(PREFIX + "/reports", json=message_body(cv, mg, reason="abuse"), headers=hdr)
            assert again.status_code == 200 and again.json() == r.json()  # the first report, as it was made
            r = await c.post(PREFIX + "/reports", json=contact_body(cv, ct), headers=hdr)
            assert r.status_code == 201 and r.json()["report_id"] != rid and r.json()["contact_id"] == ct
            assert rig.core.calls[-1] == ("create_report", contact_body(cv, ct))
            assert not list(schema_validator("Report").iter_errors(r.json()))
        assert [k[0] for k in rig.world.abuse_reports] == ["alice", "alice"]
        assert rig.world.abuse_reports[("alice", "message", mg)]["note"] == NOTE  # the core kept it, the answer never carried it
    run(go())


def _bad_bodies(cv, mg, ct):
    ok = message_body(cv, mg)
    return {
        "reason outside the list": message_body(cv, mg, reason="boring"),
        "reason in capitals": message_body(cv, mg, reason="SPAM"),
        "reason not a string": message_body(cv, mg, reason=1),
        "no reason": {k: v for k, v in ok.items() if k != "reason"},
        "note over 1000": message_body(cv, mg, note="n" * 1001),
        "note not a string": message_body(cv, mg, note=5),
        "unknown target": message_body(cv, mg, target="channel"),
        "no conversation": {k: v for k, v in ok.items() if k != "conversation_id"},
        "message target without a message": {k: v for k, v in ok.items() if k != "message_id"},
        "message target with a contact": dict(ok, contact_id=ct),
        "contact target without a contact": {k: v for k, v in contact_body(cv, ct).items() if k != "contact_id"},
        "contact target with a message": dict(contact_body(cv, ct), message_id=mg),
        "unknown member": dict(ok, extra=True),
        "id too long": message_body(cv, "m" * 129),
        "not an object": [ok],
    }


def test_a_body_that_breaks_the_schema_is_422_invalid_and_is_never_forwarded_or_echoed():
    async def go():
        rig = ReportsRig()
        async with rig.client("alice") as c:
            hdr = {"X-CSRF-Token": await rig.csrf(c)}
            cv, mg, ct = await rig.targets(c)
            for label, body in _bad_bodies(cv, mg, ct).items():
                r = await c.post(PREFIX + "/reports", json=body, headers=hdr)
                assert_error(r, 422, "invalid", False)
                assert "boring" not in r.text and "n" * 50 not in r.text, label
            assert_error(await c.post(PREFIX + "/reports", content=b"not json", headers=hdr), 422, "invalid", False)
            assert rig.core.calls == []
            # the edges that are allowed: a note of exactly 1000 characters, a note in two-byte characters
            for note in ("n" * 1000, "é" * 1000, ""):
                r = await c.post(PREFIX + "/reports", json=contact_body(cv, ct, note=note), headers=hdr)
                assert r.status_code in (200, 201), (len(note), r.text)
            assert len(rig.core.calls) == 3
    run(go())


def test_a_report_needs_the_csrf_token_and_the_reader_origin():
    async def go():
        rig = ReportsRig()
        async with rig.client("alice") as c:
            token = await rig.csrf(c)
            cv, mg, ct = await rig.targets(c)
            body = message_body(cv, mg)
            assert_error(await c.post(PREFIX + "/reports", json=body), 403, "csrf_failed", False)
            assert_error(await c.post(PREFIX + "/reports", json=body, headers={"X-CSRF-Token": "x" * len(token)}),
                         403, "csrf_failed", False)
            assert_error(await c.post(PREFIX + "/reports", json=body, headers={"X-CSRF-Token": token,
                                                                                "Origin": "https://elsewhere.example.test"}),
                         403, "origin_rejected", False)
            assert rig.core.calls == [] and rig.world.abuse_reports == {}
    run(go())


@pytest.mark.parametrize("refusal,status,code,retryable", [
    (CoreError("not_found"), 404, "not_found", False),
    (CoreError("forbidden", "session_ended"), 401, "unauthenticated", False),  # the session ended: sign in again
    (CoreError("invalid", "malformed_request"), 422, "malformed_request", False),
    (CoreError("unavailable", "core_unavailable"), 503, "unavailable", True),
])
def test_a_core_refusal_is_relayed_with_its_status_and_nothing_of_the_request(refusal, status, code, retryable):
    async def go():
        rig = ReportsRig(core_raises=refusal)
        async with rig.client("alice") as c:
            hdr = {"X-CSRF-Token": await rig.csrf(c)}
            cv, mg, ct = await rig.targets(c)
            r = await c.post(PREFIX + "/reports", json=message_body(cv, mg, note=NOTE), headers=hdr)
            assert r.status_code == status, r.text
            assert NOTE not in r.text and mg not in r.text
            assert r.json()["code"] == code and r.json()["retryable"] is retryable
    run(go())


def test_what_the_caller_cannot_read_is_404_never_403():
    async def go():
        rig = ReportsRig()
        other = ReportsRig()
        async with rig.client("alice") as c, other.client("carol") as oc:
            hdr = {"X-CSRF-Token": await rig.csrf(c)}
            cv, mg, ct = await rig.targets(c)
            theirs = (await oc.get(PREFIX + "/conversations")).json()["items"][0]["id"]
            for body in (message_body(theirs, mg), message_body(cv, "msg_unknown"), contact_body("cnv_unknown", ct),
                         contact_body(cv, "cnt_unknown")):
                assert_error(await c.post(PREFIX + "/reports", json=body, headers=hdr), 404, "not_found", False)
            assert rig.world.abuse_reports == {}
    run(go())


def test_the_note_is_in_no_log_line_of_the_facade(caplog):
    async def go():
        rig = ReportsRig()
        async with rig.client("alice") as c:
            hdr = {"X-CSRF-Token": await rig.csrf(c)}
            cv, mg, ct = await rig.targets(c)
            await c.post(PREFIX + "/reports", json=message_body(cv, mg, note=NOTE), headers=hdr)
            await c.post(PREFIX + "/reports", json=message_body(cv, mg, note="n" * 1001), headers=hdr)
    with caplog.at_level(logging.DEBUG):
        run(go())
    assert "7f3a91" not in caplog.text and "nobody else" not in caplog.text
