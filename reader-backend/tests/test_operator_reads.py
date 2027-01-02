"""The jobs, enrolments and broker status in the facade (`operator_reads.py`), and their adapter to the core.

Each route belongs to one area of the access tokens contract. An agent token without it is 403 `forbidden` and the core is
never asked; with it, or with a browser session, the core decides what is seen. Every id here is made up.
"""
import asyncio
import dataclasses
import json
import logging
import runpy
import sys

import httpx
import pytest
import yaml

from mecon_reader_backend import FacadeConfig, create_app
from mecon_reader_backend.__main__ import build as build_entry
from mecon_reader_backend.__main__ import parse
from mecon_reader_backend.app import COOKIE
from mecon_reader_backend.fakes import build
from mecon_reader_backend.http_operator_reads import PATHS, HttpOperatorReads
from mecon_reader_backend.operator_read_schemas import OPERATIONS
from mecon_reader_backend.operator_reads import ROUTES
from mecon_reader_backend.ports import CoreError
from replay import BASE, REPO, SAME_ORIGIN, WORLDS
from stub_core import serve
from test_http_lookup import Scripted, answer
from test_tokens import C, REF, SERVICE_TOKEN, UNAVAILABLE, outcome, r, run, token_file

CONTRACTS = REPO / "contracts"
DOCS = {c: yaml.safe_load((CONTRACTS / c / "v1" / "openapi.yaml").read_text("utf-8")) for c in
        ("device-management", "admin-api")}
DM, ADMIN = "/api/device-management/v1", "/api/admin/v1"
AREAS = ("devices", "messaging", "send", "events", "observations", "fleet", "admin")


def fixture(name):
    return json.loads((CONTRACTS / "device-management" / "v1" / "fixtures" / name).read_text())


JOB, ENROLMENT, ENROLEE = fixture("job-logs.json"), fixture("enrolment-state.json"), fixture("enrolment-enrolee.json")
STATUS = {"brokers": [{"id": "broker-1", "label": "broker.example.invalid:8883", "role": "primary",
                       "connectivity": "connected", "health": "ok", "last_report_at": 1000,
                       "devices": {"online": 1, "unknown": 0, "offline": 2}, "connected_since": 900, "subscriptions": 9}],
          "drops": dict.fromkeys(("unknown_device", "bad_topic", "bad_status", "retained_envelope", "unverified",
                                  "duplicate", "uncertain", "bad_device_id"), 0)}
ANSWERS = {"listJobs": {"jobs": [JOB]}, "getJob": JOB, "listEnrolments": {"enrolments": [ENROLMENT]},
           "getEnrolment": ENROLMENT, "getBrokerStatus": STATUS}
# (operation, the path asked, what the core is asked with, the one area)
READS = [("listJobs", DM + "/jobs", {}, "fleet"),
         ("listJobs", DM + "/jobs?device_id=dev-1", {"device_id": "dev-1"}, "fleet"),
         ("getJob", DM + "/jobs/job-1", {"job_id": "job-1"}, "fleet"),
         ("listEnrolments", DM + "/enrolments", {}, "fleet"),
         ("getEnrolment", DM + "/enrolments/enr-1", {"enrolment_id": "enr-1"}, "fleet"),
         ("getBrokerStatus", ADMIN + "/status/brokers", {}, "admin")]


class Core:
    """An OperatorReadsCore that records what it is asked and answers from ANSWERS, or with a set refusal."""

    def __init__(self, error=None):
        self.error, self.calls = error, []

    async def read(self, op, caller, args):
        self.calls.append((op, caller.credential, args))
        if self.error is not None:
            raise self.error
        return ANSWERS[op]


class Rig:
    def __init__(self, core=None):
        self.world, lookup, reader = build(WORLDS["worlds"]["fleet-roles"])
        self.world.reader_origins = (SAME_ORIGIN,)
        self.core = core or Core()
        self.app = create_app(lookup, reader, FacadeConfig(reader_origins=(SAME_ORIGIN,)), operator_reads_core=self.core)

    def token(self, *areas, access="read"):
        return self.client(bearer=self.world.mint_agent_token("dora", list(areas), access).credential)

    def client(self, user=None, bearer=None):
        c = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url=BASE,
                              headers={"Authorization": "Bearer " + bearer} if bearer else {})
        if user:
            c.cookies.set(COOKIE, self.world.mint_session(user).credential, domain="reader.example.test", path="/")
        return c


def refused(resp, status, code, retryable=False):
    assert resp.status_code == status, resp.text
    body = resp.json()
    assert (body["code"], body["retryable"]) == (code, retryable) and set(body) == {"code", "message", "request_id",
                                                                                     "retryable"}
    assert body["request_id"].startswith("req-") and body["request_id"][4:].isdigit()
    assert resp.headers["cache-control"] == "no-store"


# ---- the areas ----

def test_the_table_names_one_area_for_every_operation_served():
    assert ROUTES == {op: area for op, _, _, area in READS}
    assert set(ROUTES) == set(OPERATIONS) == set(PATHS)
    assert all(isinstance(a, str) and a in AREAS for a in ROUTES.values())


@pytest.mark.parametrize("op,path,args,area", READS)
def test_a_token_with_the_routes_area_reads_and_one_with_every_other_area_does_not(op, path, args, area):
    async def go():
        rig = Rig()
        async with rig.token(area) as c:
            got = await c.get(path)
        assert got.status_code == 200 and got.json() == ANSWERS[op]
        assert got.headers["cache-control"] == "no-store" and "set-cookie" not in got.headers
        assert rig.core.calls == [(op, "agent_token", args)]
        for access in ("read", "write"):
            async with rig.token(*(a for a in AREAS if a != area), access=access) as c:
                refused(await c.get(path), 403, "forbidden")
        assert len(rig.core.calls) == 1  # the core was not asked
    run(go())


@pytest.mark.parametrize("op,path,args,area", READS)
def test_a_browser_session_reads_and_the_core_decides(op, path, args, area):
    async def go():
        rig = Rig()
        for user in ("alice", "dora"):
            async with rig.client(user) as c:
                assert (await c.get(path)).json() == ANSWERS[op]
        assert [c[0::2] for c in rig.core.calls] == [(op, args)] * 2
        async with rig.client() as c:
            refused(await c.get(path), 401, "unauthenticated")
        assert len(rig.core.calls) == 2
    run(go())


def test_the_areas_are_a_tokens_and_a_browser_session_of_no_area_still_reaches_the_core():
    """A fleet member an enrolment names has no fleet area; the core shows them that enrolment."""
    async def go():
        rig = Rig()
        inner = rig.app.state.sessions.lookup

        class NoArea:
            async def resolve(self, *a, **kw):
                return dataclasses.replace(await inner.resolve(*a, **kw), capabilities=dict.fromkeys(AREAS, "forbidden"))

            def revocations(self):
                return inner.revocations()
        rig.app.state.sessions.lookup = NoArea()
        async with rig.client("alice") as c:
            for op, path, _, _ in READS:
                assert (await c.get(path)).json() == ANSWERS[op]
        async with rig.token(*AREAS) as c:
            for _, path, _, _ in READS:
                refused(await c.get(path), 403, "forbidden")
    run(go())


def test_nothing_but_a_read_is_served():
    async def go():
        rig = Rig()
        async with rig.token(*AREAS, access="write") as c:
            for _, path, _, _ in READS:
                for method in ("POST", "PUT", "PATCH", "DELETE"):
                    assert (await c.request(method, path)).status_code == 405, (method, path)
            for path in (DM + "/jobs/job-1/cancel", DM + "/previews", ADMIN + "/nodes", ADMIN + "/retention"):
                assert (await c.post(path)).status_code == 404 and (await c.get(path)).status_code == 404, path
        assert rig.core.calls == []
    run(go())


# ---- ids and refusals ----

@pytest.mark.parametrize("path", [DM + "/jobs/tok-1", DM + "/jobs/job-", DM + "/jobs/job-1a", DM + "/jobs/job-" + "1" * 61,
                                  DM + "/jobs/job-1%0A", DM + "/jobs/job-%D9%A1", DM + "/enrolments/job-1",
                                  DM + "/enrolments/enr-x"])
def test_a_malformed_id_is_not_found_and_does_not_reach_the_core(path):
    async def go():
        rig = Rig()
        async with rig.token("fleet") as c:
            refused(await c.get(path), 404, "not_found")
        async with rig.token("admin") as c:
            refused(await c.get(path), 403, "forbidden")  # the area first
        assert rig.core.calls == []
    run(go())


@pytest.mark.parametrize("device", ["..", "", "a" * 65, "dev 1", "dev-1%0A"])
def test_no_job_is_for_a_device_id_no_device_can_have(device):
    async def go():
        rig = Rig()
        async with rig.token("fleet") as c:
            got = await c.get(DM + "/jobs?device_id=" + device)
        assert (got.status_code, got.json(), rig.core.calls) == (200, {"jobs": []}, [])
    run(go())


REFUSED = [(CoreError("forbidden", "session_ended"), 401, "unauthenticated", False),
           (CoreError("forbidden", "forbidden"), 403, "forbidden", False),
           (CoreError("not_found", "not_found"), 404, "not_found", False),
           (CoreError("throttled", "rate_limited", retry_after_s=7), 429, "rate_limited", True),
           (CoreError("unavailable", "core_unavailable"), 503, "unavailable", True),
           (CoreError("conflict", "something_else"), 503, "unavailable", True),
           (ConnectionError("no route"), 503, "unavailable", True),
           (RuntimeError("a bug holding nonce-in-the-message"), 503, "unavailable", True)]


@pytest.mark.parametrize("error,status,code,retryable", REFUSED, ids=[str(i) for i in range(len(REFUSED))])
def test_a_refusal_of_the_core_keeps_its_meaning(error, status, code, retryable, caplog):
    async def go():
        rig = Rig(Core(error))
        async with rig.token("fleet", "admin") as c:
            for _, path, _, _ in READS:
                got = await c.get(path)
                refused(got, status, code, retryable)
                assert "set-cookie" not in got.headers  # a bearer has no cookie to clear
                assert got.headers.get("retry-after") == ("7" if status == 429 else None)
        async with rig.client("dora") as c:
            got = await c.get(DM + "/jobs")
            refused(got, status, code, retryable)
            assert ("set-cookie" in got.headers) == (status == 401)
    run(go())
    assert "nonce-in-the-message" not in caplog.text


# ---- the adapter ----

async def adapter(tmp_path, handlers, asks, timeout_s=2.0):
    pending = list(handlers)

    async def handler(req, receive, send):
        await pending.pop(0)(req, receive, send)
    app, got = Scripted(handler), []
    async with serve(app) as base:
        core = HttpOperatorReads(base + "/prefix", token_file(tmp_path), timeout_s=timeout_s)
        try:
            for op, args in asks:
                try:
                    got.append(await core.read(op, C, args))
                except CoreError as e:
                    got.append(outcome(e))
        finally:
            await core.aclose()
    return got, app.seen


def test_each_read_is_sent_to_its_path_with_the_caller_and_the_service_token(tmp_path):
    got, seen = run(adapter(tmp_path, [answer(200, ANSWERS[op]) for op, *_ in READS], [(op, a) for op, _, a, _ in READS]))
    assert got == [ANSWERS[op] for op, *_ in READS]
    assert [(s["method"], s["path"], s["body"]) for s in seen] == [
        ("POST", "/prefix" + PATHS[op], {"caller": REF, **a}) for op, _, a, _ in READS]
    assert all(s["headers"]["authorization"] == "Bearer " + SERVICE_TOKEN for s in seen)


ADAPTER_REFUSALS = [
    (401, r("unauthenticated"), ("forbidden", "session_ended", False, None)),
    (401, r("session_ended"), ("forbidden", "session_ended", False, None)),
    (403, r("forbidden"), ("forbidden", "forbidden", False, None)),
    (404, r("not_found"), ("not_found", "not_found", False, None)),
    (429, r("rate_limited", True, retry_after_s=12), ("throttled", "rate_limited", True, 12)),
    (401, {"code": "service_unauthorized"}, UNAVAILABLE),
    (404, b"Not Found", UNAVAILABLE),  # a core that does not serve the route is not "no such job"
    (404, r("forbidden"), UNAVAILABLE),
    (409, r("conflict"), UNAVAILABLE),
    (422, r("malformed_request"), UNAVAILABLE),
    (503, r("core_unavailable", True), UNAVAILABLE),
    (302, b"", UNAVAILABLE),
    (200, b"<html>", UNAVAILABLE),
    (200, r("forbidden"), UNAVAILABLE),
    (200, {"jobs": [{**JOB, "detail": "x"}]}, UNAVAILABLE),
    (200, {"jobs": [{k: v for k, v in JOB.items() if k != "state"}]}, UNAVAILABLE),
]


def test_each_answer_of_the_core_is_checked_before_use(tmp_path):
    got, _ = run(adapter(tmp_path, [answer(s, b) for s, b, _ in ADAPTER_REFUSALS],
                         [("listJobs", {})] * len(ADAPTER_REFUSALS)))
    assert got == [w for _, _, w in ADAPTER_REFUSALS]


def test_a_list_that_carries_a_nonce_and_a_status_that_carries_more_are_refused(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    broken = {**STATUS, "brokers": [{**STATUS["brokers"][0], "login": "backend"}]}
    got, _ = run(adapter(tmp_path, [answer(200, {"enrolments": [ENROLEE]}), answer(200, broken), answer(200, ENROLEE)],
                         [("listEnrolments", {}), ("getBrokerStatus", {}), ("getEnrolment", {"enrolment_id": "enr-1"})]))
    assert got == [UNAVAILABLE, UNAVAILABLE, ENROLEE]
    assert ENROLEE["binding_nonce"] and ENROLEE["binding_nonce"] not in caplog.text


def test_a_core_that_does_not_answer_in_time_is_unavailable(tmp_path):
    async def slow(req, receive, send):
        await asyncio.sleep(1)
    got, _ = run(adapter(tmp_path, [slow], [("listJobs", {})], timeout_s=0.1))
    assert got == [UNAVAILABLE]


def test_the_wait_of_a_rate_limit_is_taken_from_the_header_too(tmp_path):
    got, _ = run(adapter(tmp_path, [answer(429, r("rate_limited", True), extra=[(b"retry-after", b"9")])], [("listJobs", {})]))
    assert got == [("throttled", "rate_limited", True, 9)]


# ---- the contracts and the wiring ----

def test_the_schemas_are_what_the_script_writes_from_the_contracts(monkeypatch):
    scripts = REPO / "reader-backend" / "scripts"
    monkeypatch.setattr(sys, "path", [str(scripts), *sys.path])
    made = runpy.run_path(str(scripts / "operator_read_schemas.py"))
    assert made["OUT"].read_text("utf-8") == made["render"](), "run python scripts/operator_read_schemas.py"


def test_the_paths_are_the_contracts():
    for op, o in OPERATIONS.items():
        doc = DOCS["admin-api" if op == "getBrokerStatus" else "device-management"]
        path = o["path"].removeprefix(doc["servers"][0]["url"])
        assert doc["paths"][path][o["method"].lower()]["operationId"] == op


def test_the_entry_point_wires_the_adapter_and_an_app_without_it_serves_none(tmp_path):
    app, _, _ = build_entry(parse(["--core-url", "http://core.internal:8080/prefix", "--token-file",
                                   str(token_file(tmp_path))]))
    assert {x.name for x in app.routes} >= set(ROUTES)
    assert set(app.state.token_operations) == {"mintToken", "listTokens", "revokeToken"}
    _, lookup, reader = build(WORLDS["worlds"]["fleet-roles"])
    assert not {x.name for x in create_app(lookup, reader).routes} & set(ROUTES)
