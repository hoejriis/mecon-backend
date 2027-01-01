"""The public core (core/ in this repository) over HTTP, through its driver `core/tests/interop_driver.py`:

- every Reader API case through the facade (`facade_interop.py`): it passes, or its outcome is the one listed in
  `core_interop_expected.json`, for a reason `WHY` gives;
- the reader-core cases the core serves, replayed raw against it (`core_replay.DriverReplay`): every one must pass.

Any other outcome, a new failure or an expected failure passing, fails this test, so the list is kept true.
"""
import asyncio
import json
import pathlib
import re
import sys

import pytest

CORE = pathlib.Path(__file__).resolve().parents[2] / "core"
for p in (CORE / "src", CORE / "tests"):
    if str(p) not in sys.path:
        sys.path.append(str(p))

from core_replay import DriverReplay  # noqa: E402
from facade_interop import expected_outcome, replay_one  # noqa: E402
from replay import load_cases  # noqa: E402
from stub_reader_core import CORE as READER_CORE  # noqa: E402

interop_driver = pytest.importorskip("interop_driver")

# ---- every Reader API case ----
#
# core_interop_expected.json holds every case that does not pass yet, with its first unmet expectation or the hook the
# driver lacks. A pull request that serves more writes it anew and its diff shows what moved (reader-backend/README.md):
#
#   PYTHONPATH=../core/src:../core/tests python tests/facade_interop.py --driver interop_driver:make_driver \\
#       --revocation-settle-s 2 --report report.jsonl --expected tests/core_interop_expected.json

CASES = [c for _, c in load_cases()]
EXPECTED = json.loads((pathlib.Path(__file__).parent / "core_interop_expected.json").read_text(encoding="utf-8"))

IDENTITIES = "the core serves no identities, contacts or channels to the Reader: Issues #545, #546 and #547"
HISTORY = "the core stores no message history and serves no conversation reads: Issue #137"
SENDS = "the core serves no sends, so no send extension, held transmission or relay: Issues #140, #141 and #503"
WRITES = "the core serves no contact or channel writes: Issues #559 to #562"
WEB_PUSH = "the core serves no Web Push: Issue #543"
OFFERS = "neither the facade nor the core serves device assignment offers: Issues #489 to #493"
REPORTS = "the core stores no reports, which need its history first: Issues #137 and #199"
LEASES = "the core signs no offline leases: Issue #544"
REQUEST_ID = "neither the facade nor the core sends X-Request-Id: Issue #440"
# What the first unmet expectation names -> why it is unmet: an operation, a capability of the session, a header, or
# the switch or action the driver has no hook for.
WHY = {
    **dict.fromkeys(("listIdentities", "listContacts", "listChannels"), IDENTITIES),
    **dict.fromkeys(("listConversations", "getConversation"), HISTORY),
    **dict.fromkeys(("/capabilities/send_extensions", "switch transmission", "action set-reachability"), SENDS),
    **dict.fromkeys(("listChannelCatalogue", "/capabilities/contact_channel_writes", "switch invite_max_uses",
                     "action read-inventory"), WRITES),
    **dict.fromkeys(("getPushKey", "createPushSubscription", "listPushSubscriptions", "getPushPreferences",
                     "updatePushPreferences", "/capabilities/web_push"), WEB_PUSH),
    **dict.fromkeys(("listAssignmentOffers", "/capabilities/assignment_offers"), OFFERS),
    "/capabilities/reports": REPORTS,
    **dict.fromkeys(("createLease", "listLeaseKeys", "switch lease_signing"), LEASES),
    "header X-Request-Id": REQUEST_ID,
}


def reasons(outcome: str) -> set[str]:
    """Why a listed outcome is what it is. A capability or a header says more than the operation that carries it."""
    named = [k for k in WHY if re.search(rf"(?<![\w/-]){re.escape(k)}(?![\w-])", outcome)]
    special = [k for k in named if not k.isalpha()]
    return {WHY[k] for k in special or named}


def test_every_listed_case_exists_and_has_one_reason():
    assert set(EXPECTED) <= {c["id"] for c in CASES}
    assert {i: o for i, o in EXPECTED.items() if len(reasons(o)) != 1} == {}
    assert {k for k in WHY if not any(reasons(o) == {WHY[k]} and k in o for o in EXPECTED.values())} == set()


@pytest.mark.interop
@pytest.mark.parametrize("case", CASES, ids=[c["id"] for c in CASES])
def test_the_case_against_the_core(case):
    """Through the facade against the core: a listed case has exactly its listed outcome, every other case passes. The
    facade learns of an ended session over the core's revocation feed, which the first lookup starts, and some cases
    read the session at once after ending it, so the wait after `end-session` is longer than the harness's default
    (0.3 s: native-24 failed at it and passed at 2 s)."""
    r = asyncio.run(replay_one(case, interop_driver.make_driver(), revocation_settle_s=2.0))
    listed = EXPECTED.get(case["id"])
    got = expected_outcome(case, r)
    assert got == listed, f"listed: {listed}; got: {got or 'pass'}\n{r.detail}"


# The reader-core cases the core serves today (Issue #12: listDevices and readEvents). reads-10 also needs
# listConversations and listContacts, which the core does not serve; its listDevices step is in the core's own tests.
# The endpoint-discovery cases (Issue #4) run with the driver's `endpoint_discovery` switch.
CORE_CASES = ["reads-01", "reads-11", "transport-04", "transport-05", "transport-07",
              "events-03", "events-04", "events-05", "events-07", "events-08", "events-09",
              *(f"discovery-{n:02d}" for n in range(1, 14))]
BY_ID = {c["id"]: c for _, c in READER_CORE.load_cases()}


def test_the_listed_reader_core_cases_exist():
    assert set(CORE_CASES) <= set(BY_ID)


@pytest.mark.interop
@pytest.mark.parametrize("case_id", CORE_CASES)
def test_the_reader_core_cases_the_core_serves(case_id):
    asyncio.run(asyncio.wait_for(DriverReplay(BY_ID[case_id], interop_driver.make_driver()).run(), 60))


@pytest.mark.interop
def test_the_core_replay_fails_a_case_whose_expectation_is_not_met():
    """A self-test: events-09 expecting the former assignee to get the device's status after the reassignment."""
    import copy
    case = copy.deepcopy(BY_ID["events-09"])
    step = next(s for s in reversed(case["steps"]) if s.get("expect", {}).get("match")
                and s["request"]["body"]["cursor"] == "${a_cur}")
    step["expect"]["match"][0]["count"] = 1
    with pytest.raises(AssertionError, match=r"events-09 \[core\] step 26: match .* counts 0, expected 1"):
        asyncio.run(asyncio.wait_for(DriverReplay(case, interop_driver.make_driver()).run(), 60))


# ---- agent tokens end to end: the facade's token routes and a bearer read, against the core over HTTP ----

@pytest.mark.interop
def test_an_agent_token_minted_through_the_token_routes_reads_until_it_is_revoked():
    """dora (an Instance Admin in `fleet-roles`) signs in, mints an agent token through the facade's token routes with
    her session, reads with it as a bearer, and revokes it with her session: the next bearer read is 401."""
    import httpx
    from facade_interop import COOKIE_DOMAIN, SocketTransport
    from mecon_reader_backend import FacadeConfig, create_app
    from mecon_reader_backend.app import COOKIE
    from mecon_reader_backend.http_core import HttpReaderCore
    from mecon_reader_backend.http_lookup import HttpSessionLookup
    from mecon_reader_backend.http_tokens import HttpTokenCore
    from replay import BASE, PREFIX, READER, SAME_ORIGIN
    from stub_core import serve

    async def go():
        driver = interop_driver.make_driver()
        async with driver.case("fleet-roles", READER.worlds["worlds"]["fleet-roles"]) as ep:
            app = create_app(HttpSessionLookup(ep.lookup_url, str(ep.token_file), timeout_s=10.0),
                             HttpReaderCore(ep.core_url, str(ep.token_file), timeout_s=5.0, events_margin_s=5.0),
                             FacadeConfig(reader_origins=ep.reader_origins, lookup_timeout_s=12.0, core_timeout_s=11.0),
                             token_core=HttpTokenCore(ep.core_url, str(ep.token_file), timeout_s=5.0))
            async with serve(app) as url:
                def client(**headers):
                    return httpx.AsyncClient(transport=SocketTransport(url), base_url=BASE,
                                             headers={"Origin": SAME_ORIGIN, **headers})
                async with client() as person:
                    person.cookies.set(COOKIE, await driver.sign_in("dora"), domain=COOKIE_DOMAIN, path="/")
                    s = await person.get(PREFIX + "/session")
                    assert s.status_code == 200 and s.json()["csrf_token"] and "credential" not in s.json()
                    csrf = {"X-CSRF-Token": s.json()["csrf_token"]}
                    minted = await person.post("/api/tokens/v1/tokens", headers=csrf, json={
                        "class": "agent", "label": "interop agent",
                        "binding": {"areas": ["devices", "events"], "access": "read"}})
                    assert minted.status_code == 201, minted.text
                    token_id, secret = minted.json()["token"]["id"], minted.json()["secret"]
                    assert "set-cookie" not in minted.headers
                    async with client(Authorization="Bearer " + secret) as agent:
                        devices = await agent.get(PREFIX + "/devices")
                        assert devices.status_code == 200, devices.text
                        assert "set-cookie" not in devices.headers
                        mine = await agent.get(PREFIX + "/session")
                        assert mine.status_code == 200 and mine.json()["credential"] == "agent_token"
                        assert "csrf_token" not in mine.json()
                        assert mine.json()["user"]["id"] == s.json()["user"]["id"]
                        # a token mints, lists and revokes nothing, and the core is not asked
                        no = await agent.get("/api/tokens/v1/tokens")
                        assert no.status_code == 403 and no.json()["code"] == "token_cannot_mint"
                        listed = await person.get("/api/tokens/v1/tokens")
                        assert listed.status_code == 200 and [t["id"] for t in listed.json()["tokens"]] == [token_id]
                        revoked = await person.post(f"/api/tokens/v1/tokens/{token_id}/revoke", headers=csrf)
                        assert revoked.status_code == 200 and revoked.json()["revoked_at"], revoked.text
                        after = await agent.get(PREFIX + "/devices")
                        assert after.status_code == 401 and after.json()["code"] == "unauthenticated", after.text
                        assert "set-cookie" not in after.headers
                        assert (await agent.get(PREFIX + "/session")).status_code == 401
                    # the session that minted and revoked it is untouched
                    assert (await person.get(PREFIX + "/devices")).status_code == 200
            feed = app.state.sessions._feed_task
            if feed is not None:
                feed.cancel()
                with __import__("contextlib").suppress(asyncio.CancelledError, Exception):
                    await feed

    asyncio.run(asyncio.wait_for(go(), 60))


@pytest.mark.interop
def test_a_core_with_no_endpoint_discovery_is_read_as_not_found_not_as_unavailable():
    """The core as started here has no `[endpoints]`: both discovery operations answer 401 without the token and 404
    `not_found` with it, and the facade's adapter reads that as `CoreError("not_found")` (which the facade answers 404),
    never as a malformed answer (which would be a 503 `unavailable`)."""
    from mecon_reader_backend.http_core import HttpReaderCore
    from mecon_reader_backend.ports import CoreError
    from replay import READER

    async def go():
        driver = interop_driver.make_driver()
        async with driver.case("fleet-roles", READER.worlds["worlds"]["fleet-roles"]) as ep:
            core = HttpReaderCore(ep.core_url, str(ep.token_file), timeout_s=5.0)
            for call in (lambda: core.endpoint_catalogue("public"), lambda: core.endpoint_catalogue("full"),
                         lambda: core.endpoint_identity("nonce-0001", "reader.example.test")):
                with pytest.raises(CoreError) as e:
                    await call()
                assert e.value.kind == "not_found"

    asyncio.run(asyncio.wait_for(go(), 60))
