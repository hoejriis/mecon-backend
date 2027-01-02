"""The facade's own rules for device assignment offers (Reader API drafts 16 and 31, reader-core draft 23), apart from the
published cases.

The facade serves the list, the accept and the decline by forwarding them to the core, and only for a session whose lookup
says `capabilities.assignment_offers` is `available`. Which offers are the caller's, the replay by key and why an offer cannot
be answered are the core's, so these tests pin the facade's part: the gate, the order (capability, CSRF and Origin, key), the
forwarding and the status mapping.
"""
from dataclasses import replace

import httpx
import pytest

from mecon_reader_backend import FacadeConfig, create_app
from mecon_reader_backend.app import PREFIX
from mecon_reader_backend.fakes import build
from mecon_reader_backend.ports import CoreError
from replay import BASE, SAME_ORIGIN, WORLDS, schema_validator
from test_facade import Raising, Rig, _write_caps, assert_error, run

OFFERS = PREFIX + "/assignment-offers"
METHODS = {"list_assignment_offers", "accept_assignment_offer", "decline_assignment_offer"}
ANSWERS = ("accept", "decline")


class OfferSpy:
    """The fake core, recording the three offer calls and raising a chosen refusal on them."""

    def __init__(self, inner, raises=None):
        self.inner, self.raises, self.calls = inner, raises, []

    def __getattr__(self, name):
        attr = getattr(self.inner, name)
        if name not in METHODS:
            return attr

        async def call(caller, *args):
            self.calls.append((name, caller.user_id, *args))
            if self.raises:
                raise self.raises
            return await attr(caller, *args)
        return call


class OffersRig(Rig):
    """The assignment offers world: the fake lookup says `assignment_offers` is `available`."""

    def __init__(self, lookup_wrap=None, core_raises=None, **cfg):
        self.world, self.lookup, inner = build(WORLDS["worlds"]["assignment-offers"])
        self.world.reader_origins = (SAME_ORIGIN,)
        self.core = OfferSpy(inner, core_raises)
        self.port = lookup_wrap(self.lookup) if lookup_wrap else self.lookup
        cfg.setdefault("reader_origins", (SAME_ORIGIN,))
        self.app = create_app(self.port, self.core, FacadeConfig(**cfg))

    @property
    def offer(self):
        return self.world.id_of("offers", "pia_offer")

    @property
    def pia(self):
        return self.world.users["pia"].id


@pytest.mark.parametrize("state", ["available", "unavailable", "forbidden", None])
def test_the_session_reports_the_capability_exactly_as_the_lookup_sends_it_and_omits_it_when_absent(state):
    async def go():
        rig = OffersRig(lookup_wrap=_write_caps(state, "assignment_offers"))
        async with rig.client("pia") as c:
            caps = (await c.get(PREFIX + "/session")).json()["capabilities"]
            assert caps.get("assignment_offers") == state and ("assignment_offers" in caps) == (state is not None)
    run(go())


@pytest.mark.parametrize("value", ["maybe", None, 1, True])
def test_a_caller_with_a_bad_offers_state_fails_closed(value):
    async def go():
        rig = OffersRig(lookup_wrap=lambda inner: Raising(inner, answer=lambda a: replace(
            a, capabilities={**a.capabilities, "assignment_offers": value})))
        async with rig.client("pia") as c:
            assert_error(await c.get(PREFIX + "/session"), 503, "unavailable", True)
    run(go())


@pytest.mark.parametrize("state", ["unavailable", "forbidden", None])
def test_every_route_is_404_after_the_session_unless_the_capability_is_available(state):
    async def go():
        rig = OffersRig(lookup_wrap=_write_caps(state, "assignment_offers"))
        async with rig.client("pia") as c:
            assert_error(await c.get(OFFERS), 404, "not_found", False)
            full = {"X-CSRF-Token": await rig.csrf(c), "Idempotency-Key": "idk_1"}
            for answer in ANSWERS:
                url = f"{OFFERS}/{rig.offer}/{answer}"
                assert_error(await c.post(url, headers=full), 404, "not_found", False)
                # the capability comes before CSRF, Origin and the key (`offer-order`)
                assert_error(await c.post(url), 404, "not_found", False)
                assert_error(await c.post(url, headers={**full, "Origin": "https://elsewhere.example.test"}),
                             404, "not_found", False)
            assert rig.core.calls == []
        async with rig.client() as anon:  # the session comes first
            assert_error(await anon.get(OFFERS), 401, "unauthenticated", False)
            assert_error(await anon.post(f"{OFFERS}/x/accept"), 401, "unauthenticated", False)
    run(go())


def test_an_agent_token_never_has_the_capability_so_every_route_is_404_for_it():
    async def go():
        rig = OffersRig()
        token = rig.world.mint_agent_token("pia", ["devices", "messaging", "send", "events", "observations"], "write")
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=rig.app), base_url=BASE,
                                     headers={"Authorization": f"Bearer {token.credential}"}) as c:
            assert (await c.get(PREFIX + "/session")).json()["capabilities"]["assignment_offers"] == "forbidden"
            assert_error(await c.get(OFFERS), 404, "not_found", False)
            for answer in ANSWERS:
                r = await c.post(f"{OFFERS}/{rig.offer}/{answer}", headers={"Idempotency-Key": "idk_1"})
                assert_error(r, 404, "not_found", False)
        assert rig.core.calls == []
    run(go())


def test_the_list_and_the_two_answers_are_forwarded_with_the_caller_the_offer_and_the_key():
    async def go():
        rig = OffersRig()
        async with rig.client("pia") as c:
            r = await c.get(OFFERS)
            assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
            assert not list(schema_validator("AssignmentOfferList").iter_errors(r.json()))
            assert r.json()["next_cursor"] is None and rig.offer in [i["id"] for i in r.json()["items"]]
            csrf = await rig.csrf(c)
            two = rig.world.id_of("offers", "pia_offer_two")
            for offer, answer, state in ((rig.offer, "accept", "accepted"), (two, "decline", "declined")):
                r = await c.post(f"{OFFERS}/{offer}/{answer}", headers={"X-CSRF-Token": csrf, "Idempotency-Key": "k-" + answer})
                assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
                assert not list(schema_validator("AssignmentOffer").iter_errors(r.json()))
                assert (r.json()["id"], r.json()["state"]) == (offer, state)
        assert rig.core.calls == [("list_assignment_offers", rig.pia),
                                  ("accept_assignment_offer", rig.pia, rig.offer, "k-accept"),
                                  ("decline_assignment_offer", rig.pia, two, "k-decline")]
        assert rig.world.users["pia"].devices == ["north_companion_1"]
    run(go())


@pytest.mark.parametrize("answer", ANSWERS)
def test_an_answer_needs_the_csrf_token_and_the_reader_origin_before_its_key(answer):
    async def go():
        rig = OffersRig()
        async with rig.client("pia") as c:
            csrf = await rig.csrf(c)
            url = f"{OFFERS}/{rig.offer}/{answer}"
            for headers, code in (({}, "csrf_failed"), ({"X-CSRF-Token": "x" * len(csrf)}, "csrf_failed"),
                                  ({"X-CSRF-Token": csrf, "Origin": "https://elsewhere.example.test"}, "origin_rejected")):
                assert_error(await c.post(url, headers={"Idempotency-Key": "idk_1", **headers}), 403, code, False)
                assert_error(await c.post(url, headers=headers), 403, code, False)  # with no key either
        assert rig.core.calls == []
        assert {o["state"] for o in rig.world.offers.values()} == {"pending"}
    run(go())


@pytest.mark.parametrize("answer", ANSWERS)
def test_a_missing_or_malformed_key_or_offer_id_is_422_and_never_forwarded(answer):
    async def go():
        rig = OffersRig()
        async with rig.client("pia") as c:
            hdr = {"X-CSRF-Token": await rig.csrf(c)}
            url = f"{OFFERS}/{rig.offer}/{answer}"
            for key in (None, "", "k" * 129):
                r = await c.post(url, headers=hdr if key is None else {**hdr, "Idempotency-Key": key})
                assert_error(r, 422, "invalid", False)
            r = await c.post(f"{OFFERS}/{'o' * 129}/{answer}", headers={**hdr, "Idempotency-Key": "idk_1"})
            assert_error(r, 422, "invalid", False)
            assert rig.core.calls == []
            r = await c.post(url, headers={**hdr, "Idempotency-Key": "k" * 128})
            assert r.status_code == 200
    run(go())


BOTH = ["conflict", "offer_expired", "offer_answered", "offer_withdrawn"]
ACCEPT_ONLY = ["offer_authority_lost", "device_assigned", "user_not_in_fleet", "assignment_limit", "device_busy"]


@pytest.mark.parametrize("answer,code", [(a, c) for a in ANSWERS for c in BOTH] + [("accept", c) for c in ACCEPT_ONLY])
def test_each_409_of_the_core_keeps_its_code(answer, code):
    async def go():
        rig = OffersRig(core_raises=CoreError("conflict", code))
        async with rig.client("pia") as c:
            hdr = {"X-CSRF-Token": await rig.csrf(c), "Idempotency-Key": "idk_1"}
            assert_error(await c.post(f"{OFFERS}/{rig.offer}/{answer}", headers=hdr), 409, code, False)
    run(go())


@pytest.mark.parametrize("refusal,status,code,retryable", [
    (CoreError("not_found"), 404, "not_found", False),
    (CoreError("forbidden", "session_ended"), 401, "unauthenticated", False),
    (CoreError("unavailable", "core_unavailable"), 503, "unavailable", True),
])
def test_the_other_refusals_of_the_core_are_relayed_on_all_three(refusal, status, code, retryable):
    async def go():
        for path in (None, *ANSWERS):
            rig = OffersRig(core_raises=refusal)
            async with rig.client("pia") as c:
                if path is None:
                    r = await c.get(OFFERS)
                else:
                    hdr = {"X-CSRF-Token": await rig.csrf(c), "Idempotency-Key": "idk_1"}
                    r = await c.post(f"{OFFERS}/{rig.offer}/{path}", headers=hdr)
                assert_error(r, status, code, retryable)
    run(go())


def test_an_accept_tells_its_assignee_that_the_authorization_changed_and_a_decline_tells_no_one():
    async def go():
        rig = OffersRig()
        async with rig.client("pia") as c:
            hdr = {"X-CSRF-Token": await rig.csrf(c)}
            two = rig.world.id_of("offers", "pia_offer_two")
            await c.post(f"{OFFERS}/{two}/decline", headers={**hdr, "Idempotency-Key": "k1"})
            assert rig.world.events == []
            await c.post(f"{OFFERS}/{rig.offer}/accept", headers={**hdr, "Idempotency-Key": "k2"})
            await c.post(f"{OFFERS}/{rig.offer}/accept", headers={**hdr, "Idempotency-Key": "k2"})  # the replay
        assert [(e.kind, e.users) for e in rig.world.events] == [("authorization_changed", {"pia"})]
    run(go())
