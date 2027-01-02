"""The public core (core/ in this repository) over HTTP, through its driver `core/tests/interop_driver.py`:

- the Reader API session cases through the facade (`facade_interop.py`). The core serves sign-in, sessions, the
  session lookup and its revocation feed, `listDevices`, `readEvents`, `listIdentities`, the conversation reads and the read mark: the
  session cases and the history cases that need only these must pass;
- the reader-core cases the core serves, replayed raw against it (`core_replay.DriverReplay`): every one must pass.

Any other outcome, a new failure or an expected failure passing, fails this test, so the lists are kept true.
"""
import asyncio
import logging
import pathlib
import sys

import pytest

CORE = pathlib.Path(__file__).resolve().parents[2] / "core"
for p in (CORE / "src", CORE / "tests"):
    if str(p) not in sys.path:
        sys.path.append(str(p))

from core_replay import DriverReplay  # noqa: E402
from facade_interop import replay_one  # noqa: E402
from replay import load_cases  # noqa: E402
from stub_reader_core import CORE as READER_CORE  # noqa: E402

interop_driver = pytest.importorskip("interop_driver")

SESSION_CASES = [c for f, c in load_cases() if f == "session"]

# The first unmet expectation of each case the core cannot pass yet, and why.
EXPECTED: dict[str, str] = {}

# The Reader API cases that need only the identities, the conversation and message reads and the read mark (with sign-in,
# the session and the arrival of a channel message): every one passes. messaging-01 needs an identity that can send;
# messaging-11 to -14 read contacts, channels or sends. The core does not serve those.
HISTORY_CASE_IDS = ["messaging-02", *(f"messaging-{n:02d}" for n in range(3, 11)), "unread-01", "unread-02",
                    "packethash-01", "packethash-02", "packethash-03"]
HISTORY_CASES = [c for _, c in load_cases() if c["id"] in HISTORY_CASE_IDS]


def test_the_listed_history_cases_exist():
    assert {c["id"] for c in HISTORY_CASES} == set(HISTORY_CASE_IDS)


@pytest.mark.interop
@pytest.mark.parametrize("case", HISTORY_CASES, ids=[c["id"] for c in HISTORY_CASES])
def test_the_history_cases_against_the_core(case):
    r = asyncio.run(replay_one(case, interop_driver.make_driver()))
    assert r.outcome == "pass", r.detail


@pytest.mark.interop
@pytest.mark.parametrize("case", SESSION_CASES, ids=[c["id"] for c in SESSION_CASES])
def test_the_session_cases_against_the_core(case):
    r = asyncio.run(replay_one(case, interop_driver.make_driver()))
    if case["id"] in EXPECTED:
        assert r.outcome == "fail" and r.first_failure == EXPECTED[case["id"]], r.detail
    else:
        assert r.outcome == "pass", r.detail


REQUEST_ID_CASES = [c for f, c in load_cases() if f == "diagnostics" and c["id"] in
                    ("diagnostics-09", "diagnostics-10", "diagnostics-11")]


@pytest.mark.interop
@pytest.mark.parametrize("case", REQUEST_ID_CASES, ids=[c["id"] for c in REQUEST_ID_CASES])
def test_the_request_id_cases_against_the_core(case):
    r = asyncio.run(replay_one(case, interop_driver.make_driver()))
    assert r.outcome == "pass", r.detail


@pytest.mark.interop
def test_a_request_has_the_same_id_and_account_in_the_facades_and_the_cores_log(caplog):
    caplog.set_level(logging.INFO, "mecon_reader_backend.access")
    caplog.set_level(logging.INFO, "mecon_core.access")
    [case] = [c for c in SESSION_CASES if c["id"] == "session-06"]
    assert asyncio.run(replay_one(case, interop_driver.make_driver())).outcome == "pass"
    facade, core = ({(r.request_id, r.account) for r in caplog.records if r.name == name and r.account}
                    for name in ("mecon_reader_backend.access", "mecon_core.access"))
    assert facade & core  # a read may be answered from the lookup cache, so not every facade line has one in the core
    assert core <= facade


NATIVE_CASES = [c for f, c in load_cases() if f == "native"]


@pytest.mark.interop
@pytest.mark.parametrize("case", NATIVE_CASES, ids=[c["id"] for c in NATIVE_CASES])
def test_the_native_coverage_credential_cases_against_the_core(case):
    """Draft 22: the seven operations through the facade against the core, and the uploads against the coverage
    service reading the core's own database. Every case passes. The facade learns of an ended session over the core's
    revocation feed, which the first lookup starts: native-24 reads the session at once after ending it, so the
    wait after `end-session` is longer than the harness's default 0.3 s (it failed at 0.3 s and passed at 2 s)."""
    r = asyncio.run(replay_one(case, interop_driver.make_driver(), revocation_settle_s=2.0))
    assert r.outcome == "pass", r.detail


NATIVE_PUSH_CASES = [c for f, c in load_cases() if f == "nativepush"]


@pytest.mark.interop
@pytest.mark.parametrize("case", NATIVE_PUSH_CASES, ids=[c["id"] for c in NATIVE_PUSH_CASES])
def test_the_native_push_token_cases_against_the_core(case):
    """Draft 28: registerNativePush and deregisterNativePush through the facade against the core; the tokens the core
    holds are read from its own database. The wait after `end-session` is the same as for the native cases."""
    r = asyncio.run(replay_one(case, interop_driver.make_driver(), revocation_settle_s=2.0))
    assert r.outcome == "pass", r.detail


DIAGNOSTICS_CASES = [c for f, c in load_cases() if f == "diagnostics"]


@pytest.mark.interop
@pytest.mark.parametrize("case", DIAGNOSTICS_CASES, ids=[c["id"] for c in DIAGNOSTICS_CASES])
def test_the_diagnostics_cases_against_the_core(case):
    """Draft 29: submitDiagnostics through the facade against the core, every refusal included, and the request ids."""
    r = asyncio.run(replay_one(case, interop_driver.make_driver()))
    assert r.outcome == "pass", r.detail


LEASE_CASES = [c for f, c in load_cases() if f == "leases"]


@pytest.mark.interop
@pytest.mark.parametrize("case", LEASE_CASES, ids=[c["id"] for c in LEASE_CASES])
def test_the_offline_lease_cases_against_the_core(case):
    """The core holds no identities or channels of its own yet (Issue #541): the driver's lease directory gives the
    world's, so these cases show the lease, its signature, the switches and the keys, not where a name comes from."""
    r = asyncio.run(replay_one(case, interop_driver.make_driver(), revocation_settle_s=2.0))
    assert r.outcome == "pass", r.detail


# The reader-core cases the core serves today (listDevices, readEvents, listIdentities and the conversation reads). reads-10 also needs
# listContacts, which the core does not serve; its other steps are in the core's own tests.
# The endpoint-discovery cases (Issue #4) run with the driver's `endpoint_discovery` switch.
CORE_CASES = ["session-01", "transport-01", "reads-01", "reads-02", "reads-05", "reads-06", "reads-07", "reads-08", "reads-09", "reads-11", "transport-04", "transport-05", "transport-07",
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
