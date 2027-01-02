"""The public core (core/ in this repository) over HTTP, through its driver `core/tests/interop_driver.py`:

- every Reader API case through the facade (`facade_interop.py`): it passes, or its outcome is the one listed in
  `core_interop_expected.json`, for a reason `WHY` gives;
- the reader-core cases the core serves, replayed raw against it (`core_replay.DriverReplay`): every one must pass.

Any other outcome, a new failure or an expected failure passing, fails this test, so the list is kept true.
"""
import asyncio
import json
import logging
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

CONTACTS = "the core serves no contacts or channels to the Reader: Issue #611"
SENDS = ("the core serves no send to the Reader (so no identity can send), nor the send extensions, a held transmission or "
         "a relay: Issue #612")
OFFERS = "the core serves no device assignment offers: Issue #614"
WRITES = "the core serves no contact or channel writes: Issue #615"
WEB_PUSH = "the core serves no Web Push: Issue #615"
REPORTS = "the core stores no reports: Issue #615"
# What the first unmet expectation names -> why it is unmet: an operation, a capability of the session, or the
# switch or action the driver has no hook for.
WHY = {
    **dict.fromkeys(("listContacts", "listChannels"), CONTACTS),
    **dict.fromkeys(("listIdentities", "/capabilities/send_extensions", "switch transmission", "action set-reachability"), SENDS),
    **dict.fromkeys(("addContact", "addChannel", "listChannelCatalogue", "/capabilities/contact_channel_writes", "switch invite_max_uses",
                     "action read-inventory"), WRITES),
    **dict.fromkeys(("getPushKey", "createPushSubscription", "listPushSubscriptions", "getPushPreferences",
                     "updatePushPreferences", "/capabilities/web_push"), WEB_PUSH),
    **dict.fromkeys(("listAssignmentOffers", "/capabilities/assignment_offers"), OFFERS),
    "/capabilities/reports": REPORTS,
}


def reasons(outcome: str) -> set[str]:
    """Why a listed outcome is what it is. A capability says more than the operation that carries it."""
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
    (0.3 s: native-24 failed at it and passed at 2 s). The core records no identities or channels of its own yet: the
    driver's lease directory gives the world's, so the lease cases show the lease, its signature, the switches and the
    keys, not where a name comes from."""
    r = asyncio.run(replay_one(case, interop_driver.make_driver(), revocation_settle_s=2.0))
    listed = EXPECTED.get(case["id"])
    got = expected_outcome(case, r)
    assert got == listed, f"listed: {listed}; got: {got or 'pass'}\n{r.detail}"


@pytest.mark.interop
def test_a_request_has_the_same_id_and_account_in_the_facades_and_the_cores_log(caplog):
    caplog.set_level(logging.INFO, "mecon_reader_backend.access")
    caplog.set_level(logging.INFO, "mecon_core.access")
    [case] = [c for c in CASES if c["id"] == "session-06"]
    assert asyncio.run(replay_one(case, interop_driver.make_driver())).outcome == "pass"
    facade, core = ({(r.request_id, r.account) for r in caplog.records if r.name == name and r.account}
                    for name in ("mecon_reader_backend.access", "mecon_core.access"))
    assert facade & core  # a read may be answered from the lookup cache, so not every facade line has one in the core
    assert core <= facade


# The reader-core cases the core serves today (sign-in, listDevices, readEvents, listIdentities, the conversation reads and the leases).
# reads-10 also needs listContacts, which the core does not serve; its other steps are in the core's own tests. Twelve more session
# cases need runner actions the driver has no hook for.
# The endpoint-discovery cases (Issue #4) run with the driver's `endpoint_discovery` switch.
CORE_CASES = [*(f"session-{n:02d}" for n in (1, 3, 4, 8, 10, 11, 12, 16, 20)),
              "transport-01", "reads-01", "reads-02", "reads-05", "reads-06", "reads-07", "reads-08", "reads-09", "reads-11", "transport-04", "transport-05", "transport-07",
              "events-03", "events-04", "events-05", "events-07", "events-08", "events-09",
              *(f"leases-{n:02d}" for n in range(1, 6)), *(f"discovery-{n:02d}" for n in range(1, 14))]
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


# ---- the send cases ----

SEND_CASES = [f"send-{n:02d}" for n in range(1, 20)]


class SendReplay(DriverReplay):
    """``DriverReplay`` for the send cases. They capture their ids with ``listIdentities``, ``listContacts`` and
    ``listChannels``, which the core does not serve: those steps are answered from the driver's directory (what its send
    ports know), never sent. Every send operation is sent to the core and checked as the case writes it."""

    async def request(self, i: int, step: dict) -> None:
        op = step["request"]["operation"]
        if op not in ("listIdentities", "listContacts", "listChannels"):
            return await super().request(i, step)
        user_id = self.sub(step["request"]["body"])["caller"]["user_id"]
        user = next(n for n, a in self.driver.accounts.items() if a == user_id)
        world = self.driver.world
        if op == "listIdentities":
            items = [{"id": f"idn_{n}", "display_name": world["identities"][n]["display_name"]}
                     for n in world["users"][user].get("identities", [])]
        else:
            key, book = ("display_name", 0) if op == "listContacts" else ("name", 1)
            items = [{"id": k, key: v} for k, v in self.driver.address_book(user)[book].items()]
        for name, sel in (step.get("capture") or {}).items():
            self.captures[name] = self.select(i, {"items": items}, sel)


def test_the_send_cases_listed_are_all_of_them():
    assert set(SEND_CASES) == {c["id"] for f, c in READER_CORE.load_cases() if f == "send"}


@pytest.mark.interop
@pytest.mark.parametrize("case_id", SEND_CASES)
def test_the_send_cases_against_the_core(case_id):
    asyncio.run(asyncio.wait_for(SendReplay(BY_ID[case_id], interop_driver.make_driver()).run(), 60))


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
def test_the_last_log_events_of_the_core_and_the_facade_are_read_by_an_instance_admin_and_its_admin_token():
    """dora reads one list of both services' events with her session and with a token of area ``admin``. alice, a token
    without the area and a token that names a fleet are 403, decided on the core's own tables for the last."""
    import logging

    import httpx
    from facade_interop import COOKIE_DOMAIN, SocketTransport
    from mecon_reader_backend import FacadeConfig, create_app
    from mecon_reader_backend.admin_events import PATH
    from mecon_reader_backend.app import COOKIE
    from mecon_reader_backend.http_core import HttpReaderCore
    from mecon_reader_backend.http_events import HttpEventCore
    from mecon_reader_backend.http_lookup import HttpSessionLookup
    from mecon_reader_backend.http_tokens import HttpTokenCore
    from mecon_reader_backend.logring import Ring
    from replay import BASE, PREFIX, READER, SAME_ORIGIN
    from stub_core import serve

    async def go():
        driver, ring = interop_driver.make_driver(), Ring()
        async with driver.case("fleet-roles", READER.worlds["worlds"]["fleet-roles"]) as ep:
            args = (ep.core_url, str(ep.token_file))
            app = create_app(HttpSessionLookup(ep.lookup_url, str(ep.token_file), timeout_s=10.0),
                             HttpReaderCore(*args, timeout_s=5.0, events_margin_s=5.0),
                             FacadeConfig(reader_origins=ep.reader_origins, lookup_timeout_s=12.0, core_timeout_s=11.0),
                             token_core=HttpTokenCore(*args, timeout_s=5.0), event_core=HttpEventCore(*args, timeout_s=5.0),
                             log_ring=ring)
            async with serve(app) as url:
                def client(**headers):
                    return httpx.AsyncClient(transport=SocketTransport(url), base_url=BASE,
                                             headers={"Origin": SAME_ORIGIN, **headers})
                async with client() as person, client() as other:
                    person.cookies.set(COOKIE, await driver.sign_in("dora"), domain=COOKIE_DOMAIN, path="/")
                    other.cookies.set(COOKIE, await driver.sign_in("alice"), domain=COOKIE_DOMAIN, path="/")
                    csrf = {"X-CSRF-Token": (await person.get(PREFIX + "/session")).json()["csrf_token"]}
                    logging.getLogger("mecon_core.jobs.broker").warning("broker lost", extra={"broker": "b1", "device": "dev-x"})
                    r = logging.LogRecord("mecon_reader_backend.http_core", logging.WARNING, "f", 1, "core slow", (), None)
                    ring.handle(r)

                    def seen(answer, **more):
                        assert answer.status_code == 200, answer.text
                        return {(e["service"], e["msg"]) for e in answer.json()["events"]}
                    both = {("core", "broker lost"), ("facade", "core slow")}
                    first = await person.get(PATH)
                    assert both <= seen(first) and [s["state"] for s in first.json()["sources"]] == ["ok", "ok"]
                    assert seen(await person.get(PATH, params={"device": "dev-x"})) == {("core", "broker lost")}
                    assert seen(await person.get(PATH, params={"since": f"{first.json()['next_since']:.6f}"})) == set()
                    assert (await other.get(PATH)).status_code == 403
                    fleet = next(iter(await driver.identity.read(
                        lambda c: c.execute("SELECT fleet_id FROM devices_fleets LIMIT 1").fetchone())))
                    for areas, extra, status in ((["admin"], {}, 200), (["devices", "events", "fleet"], {}, 403),
                                                 (["admin"], {"fleet_id": fleet}, 403)):
                        minted = await person.post("/api/tokens/v1/tokens", headers=csrf, json={
                            "class": "agent", "label": "ops", "binding": {"areas": areas, "access": "read"}, **extra})
                        assert minted.status_code == 201, minted.text
                        async with client(Authorization="Bearer " + minted.json()["secret"]) as agent:
                            got = await agent.get(PATH)
                            assert got.status_code == status, (areas, extra, got.text)
                            assert status != 200 or both <= seen(got)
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
