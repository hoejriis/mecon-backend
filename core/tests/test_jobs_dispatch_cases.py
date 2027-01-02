"""The device dispatch contract's fixtures (contracts/device-dispatch/v1/fixtures), read in place and replayed against
the core's dispatcher on a SQLite file, plus what section 7 states that no fixture reaches.

- **I** (dispositions): the setup's attempts are declared with their request ids and job numbers; ``sign``,
  ``transport_accept`` and ``result`` are the dispatcher's ``sign``, ``transport_accept_request`` and ``result``.
- **J** (typed commands): every case's verdict is the catalogue check's, and the dispatcher's ``create`` refuses each
  refused command with the same reason before anything is numbered or signed.
- **K** (invalid): every document fails its schema; the commands among them are refused at ``create`` and the results
  among them are ignored and counted.
- **L** (origins): each run is one send of ``origin_open``, each step one ``origin_step``.
- **M** (routes): each run starts a fresh store with the run's devices and Reader sessions behind the ``Reach`` port, a
  signer whose bytes are ``bytes_<n>`` for request ``rq-<n>``, and a clock at ``start`` + ``t``. The connection is
  closed and opened again before every step, so nothing is carried outside SQLite. ``create``, ``deliver``,
  ``transport_accept``, ``relay_answer`` and ``result`` are the dispatcher's operations of that name; ``world``
  changes the port and runs ``tick``. The fixtures name a request's job ``job_<k>``, the k-th created; the dispatcher
  names it by its request id, and the adapter checks the two always agree (``job_<k>`` is ``rq-<k>``).

After every step the response, the handovers, the cumulative ignored count and every job's facts must equal the
step's ``expect`` exactly, and each must fit its schema.
"""
from __future__ import annotations

import json
import pathlib
import sqlite3
from datetime import datetime

import pytest

from mecon_core import migrations as M
from mecon_core.db import connect
from mecon_core.jobs import api as jobs_api
from mecon_core.jobs import dispatch, routes
from mecon_core.jobs import schema as jschema

ROOT = pathlib.Path(__file__).resolve().parents[2] / "contracts"
DD = ROOT / "device-dispatch/v1"
FX = {p.stem[0]: json.loads(p.read_text("utf-8")) for p in sorted((DD / "fixtures").glob("*.json"))}
ID = "https://example.test/mecon/device-dispatch/v1/"
CHECKER = jschema.Checker({p.name: json.loads(p.read_text("utf-8")) for p in (DD / "schemas").glob("*.schema.json")})
VERSION = "1.0.0-draft.5"


def canon(v) -> str:
    return json.dumps(v, sort_keys=True, separators=(",", ":"))


def epoch(text: str) -> int:
    return int(datetime.fromisoformat(text).timestamp())


class Reach:
    """The ``Reach`` port over a route fixture's devices, Reader sessions and seeded gateway order."""

    def __init__(self, setup: dict) -> None:
        self.devices = json.loads(json.dumps(setup.get("devices", {})))
        self.readers = json.loads(json.dumps(setup.get("readers", [])))
        self.order = list(setup.get("order", []))
        self.asked: list[str] = []

    def device(self, device: str) -> dict | None:
        self.asked.append(device)
        d = self.devices.get(device)
        return None if d is None else dict(d)

    def sessions(self) -> list[dict]:
        return [dict(r) for r in self.readers]

    def gateways(self, device: str) -> list[str]:
        return list(self.order)

    def set(self, s: dict) -> None:
        if "device" in s:
            self.devices[s["device"]].update(s["set"])
        else:
            next(r for r in self.readers if r["session"] == s["reader"]).update(s["set"])


class Signer:
    def __init__(self) -> None:
        self.signed: list[str] = []

    def sign(self, device: str, request_id: str, job_number: int | None, command: dict) -> str:
        assert request_id not in self.signed, "a request was signed twice"
        self.signed.append(request_id)
        return "bytes_" + request_id.removeprefix("rq-")


class Clock:
    def __init__(self, t: int) -> None:
        self.t = t

    def __call__(self) -> int:
        return self.t


class Rig:
    def __init__(self, path: str, setup: dict) -> None:
        self.path = path
        self.start = epoch(setup["start"])
        self.clock = Clock(self.start)
        self.reach = Reach(setup)
        self.signer = Signer()
        dl = setup.get("deadlines_s", {})
        self.settings = jobs_api.RouteSettings(
            direct_deadline_s=dl.get("direct", 60), bridge_deadline_s=dl.get("reader_bridge", 60),
            relay_deadline_s=dl.get("lora_relay", 120),
            relay_budget_per_hour=setup.get("relay_budget_per_hour", 6))
        conn = connect(path)
        M.ensure_framework(conn)
        M.up(conn, jobs_api.MODULE)
        conn.close()
        self.open()

    def open(self) -> None:
        self.conn = connect(self.path)
        self.d = jobs_api.Dispatcher(self.conn, clock=self.clock, reach=self.reach, signer=self.signer,
                                     settings=self.settings)

    def reopen(self) -> None:
        self.conn.close()
        self.open()

    def close(self) -> None:
        self.conn.close()


@pytest.fixture
def tmpdb(tmp_path):
    return str(tmp_path / "jobs.sqlite3")


def test_every_dispatch_fixture_is_replayed_and_names_this_version():
    assert sorted(FX) == list("IJKLM")
    assert [FX[k]["kind"] for k in "IJKLM"] == ["dispatch", "commands", "invalid", "origin", "route"]
    assert all(FX[k]["contract_version"] == VERSION for k in FX)


# -- I: dispositions --------------------------------------------------------------------------------------------------

def test_fixture_i_dispositions_replay_step_by_step(tmpdb):
    fx = FX["I"]
    rig = Rig(tmpdb, fx["setup"])
    try:
        for a in fx["setup"]["attempts"]:
            assert rig.d.declare(a["request_id"], a["device"], a["job_number"], a["command"]).response == {
                "outcome": "declared"}
        for i, s in enumerate(fx["steps"]):
            rig.clock.t = rig.start + s["t"]
            if s["step"] == "sign":
                assert rig.d.sign(s["request_id"]).response == {"outcome": "signed"}
                applied = None
            elif s["step"] == "transport_accept":
                applied = rig.d.transport_accept_request(s["request_id"]).response == {"outcome": "recorded"}
            elif s["step"] == "result":
                applied = rig.d.result(s["result"]).response == {"outcome": "applied"}
            else:
                raise AssertionError(s["step"])
            views = rig.d.views()
            got = {"applied": applied, "ignored_results": rig.d.ignored_results(),
                   "attempts": {k: v["dispositions"] for k, v in views.items()}}
            for part in ("applied", "ignored_results", "attempts"):
                assert canon(got[part]) == canon(s["expect"][part]), f"I step {i} ({s['step']}): {part}"
            for disp in got["attempts"].values():
                assert CHECKER.valid(ID + "dispositions", disp), disp
    finally:
        rig.close()


# -- J: typed commands ------------------------------------------------------------------------------------------------

J_CASES = FX["J"]["cases"]


@pytest.mark.parametrize("case", J_CASES, ids=[c["note"] for c in J_CASES])
def test_fixture_j_a_command_is_checked_before_anything_is_signed(tmpdb, case):
    reason = dispatch.validate_command(case["command"], case["role"], case["by"])
    assert ({"valid": True} if reason is None else {"valid": False, "reason": reason}) == case["expect"]
    rig = Rig(tmpdb, {"start": "2026-01-01T00:00:00Z", "devices": {
        "dev_1": {"fleet": "flt_1", "role": case["role"], "node_key": "nk_1", "state": "active", "online": True,
                  "owner": "acc_1", "assigned": None}}})
    try:
        r = rig.d.create("dev_1", case["command"], by=case["by"]).response
        if case["expect"]["valid"] and dispatch.un_numbered(case["command"]["op"]):
            # No job number and no signature of the manager's: the dispatcher never makes it (``create_backend_job`` does)
            assert r == {"outcome": "refused", "reason": "un_numbered_op"}
            assert rig.signer.signed == [] and rig.d.views() == {}
            assert rig.conn.execute("SELECT count(*) FROM jobs_device_numbers").fetchone()[0] == 0
        elif case["expect"]["valid"]:
            assert r == {"outcome": "created", "reason": None, "request_id": "rq-1"}
            assert rig.signer.signed == ["rq-1"]
        else:
            assert r == {"outcome": "refused", "reason": case["expect"]["reason"]}
            assert rig.signer.signed == [] and rig.d.views() == {}
            assert rig.conn.execute("SELECT count(*) FROM jobs_device_numbers").fetchone()[0] == 0
    finally:
        rig.close()


def test_fixture_j_covers_every_op_and_every_reason():
    ops = {c["command"]["op"] for c in J_CASES if c["expect"]["valid"]}
    assert ops == set(dispatch.OPS)
    assert {c["expect"]["reason"] for c in J_CASES if not c["expect"]["valid"]} == {
        "unknown_op", "internal_op", "wrong_role", "invalid_args"}


# -- K: documents the schemas reject ------------------------------------------------------------------------------

K_CASES = FX["K"]["cases"]


@pytest.mark.parametrize("case", K_CASES, ids=[f"{i}-{c['note']}" for i, c in enumerate(K_CASES)])
def test_fixture_k_an_invalid_document_fails_its_schema(case):
    assert not CHECKER.valid(ID + case["schema"], case["value"]), case["note"]


@pytest.mark.parametrize("case", [c for c in K_CASES if c["schema"] == "command"],
                         ids=[c["note"] for c in K_CASES if c["schema"] == "command"])
def test_fixture_k_an_invalid_command_is_refused_at_create(tmpdb, case):
    rig = Rig(tmpdb, {"start": "2026-01-01T00:00:00Z", "devices": {
        "dev_1": {"fleet": "flt_1", "role": "companion", "node_key": "nk_1", "state": "active", "online": True,
                  "owner": "acc_1", "assigned": None}}})
    try:
        assert rig.d.create("dev_1", case["value"]).response["outcome"] == "refused"
        assert rig.signer.signed == [] and rig.d.views() == {}
    finally:
        rig.close()


K_RESULTS = [c for c in K_CASES if c["schema"] == "result"]


@pytest.mark.parametrize("case", K_RESULTS, ids=[c["note"] for c in K_RESULTS])
@pytest.mark.parametrize("op", ["message.send", "contact.put"])
def test_fixture_k_an_invalid_result_is_ignored_and_counted(tmpdb, case, op):
    """Each invalid result names ``rq-1`` of ``dev_1``: it meets a signed request it would otherwise answer."""
    command = {"message.send": {"op": "message.send", "args": {"kind": "direct", "target": "ctc_2", "text": "x"}},
               "contact.put": {"op": "contact.put", "args": {"contact_ref": "ctc_1", "name": "One"}}}[op]
    rig = Rig(tmpdb, {"start": "2026-01-01T00:00:00Z"})
    try:
        rig.d.declare("rq-1", "dev_1", 1, command)
        rig.d.sign("rq-1")
        before = rig.d.views()
        assert rig.d.result(case["value"]).response == {"outcome": "ignored"}
        assert rig.d.views() == before and rig.d.ignored_results() == 1
    finally:
        rig.close()


# -- L: origins -----------------------------------------------------------------------------------------------------

L_RUNS = FX["L"]["runs"]


@pytest.mark.parametrize("run", L_RUNS, ids=[r["note"][:60] for r in L_RUNS])
def test_fixture_l_origins_replay_step_by_step(tmpdb, run):
    rig = Rig(tmpdb, run["setup"])
    try:
        send = rig.d.origin_open(run["setup"])
        for i, s in enumerate(run["steps"]):
            rig.reopen()
            got = rig.d.origin_step(send, s)
            assert canon(got) == canon(s["expect"]), f"L step {i} ({s['step']})"
            assert CHECKER.valid(ID + "origin-state", got), got
    finally:
        rig.close()


# -- M: routes ------------------------------------------------------------------------------------------------------

M_RUNS = FX["M"]["runs"]


class RouteReplay:
    """Fixture M's steps on the dispatcher, with the fixture's job names for its request ids."""

    def __init__(self, rig: Rig) -> None:
        self.rig = rig
        self.names: dict[str, str] = {}  # rq-<k> to job_<k>

    def rq(self, job: str) -> str:
        return next(rq for rq, name in self.names.items() if name == job)

    def run(self, s: dict) -> tuple[dict | None, list]:
        d, kind = self.rig.d, s["step"]
        if kind == "create":
            a = d.create(s["device"], s["command"], by=s.get("by", "caller"), via=s.get("via"))
            r = a.response
            if r["outcome"] != "created":
                assert set(r) == {"outcome", "reason"}
                return r, a.deliveries
            k = len(self.names) + 1
            assert r["request_id"] == f"rq-{k}"  # the k-th created job is the k-th request
            self.names[r["request_id"]] = f"job_{k}"
            return {"outcome": "created", "reason": None, "job": f"job_{k}"}, a.deliveries
        if kind == "deliver":
            a = d.deliver(self.rq(s["job"]))
            out = []
            for h in a.deliveries:
                assert h["job"] is None  # a request outside the job store
                out.append({**h, "job": self.names[h["request_id"]]})
            return a.response, out
        if kind == "transport_accept":
            a = d.transport_accept(s["delivery"])
            assert a.response == {"outcome": "recorded"}
        elif kind == "relay_answer":
            a = d.relay_answer(s["delivery"], s["answer"], wait_s=s.get("wait_s"), code=s.get("code"))
            assert a.response == {"outcome": "recorded"}
        elif kind == "result":
            a = d.result(s["result"])
            assert a.response["outcome"] in ("applied", "ignored")
        elif kind == "world":
            self.rig.reach.set(s)
            a = d.tick()
        elif kind == "tick":
            a = d.tick()
        else:
            raise AssertionError(f"unknown step {kind}")
        assert a.deliveries == []
        return None, []

    def jobs(self) -> dict:
        return {self.names[rq]: v for rq, v in self.rig.d.views().items()}


@pytest.mark.parametrize("run", M_RUNS, ids=[r["note"][:60] for r in M_RUNS])
def test_fixture_m_routes_replay_step_by_step(tmpdb, run):
    rig = Rig(tmpdb, run["setup"])
    replay = RouteReplay(rig)
    try:
        for i, s in enumerate(run["steps"]):
            rig.reopen()
            rig.clock.t = rig.start + s["t"]
            response, out = replay.run(s)
            got = {"response": response, "out": out, "ignored_results": rig.d.ignored_results(),
                   "jobs": replay.jobs()}
            for part in ("response", "out", "ignored_results", "jobs"):
                assert canon(got[part]) == canon(s["expect"][part]), f"M step {i} ({s['step']}): {part}"
            for j in got["jobs"].values():
                assert CHECKER.valid(ID + "dispositions", j["dispositions"]), j
                for dl in j["deliveries"]:
                    assert CHECKER.valid(ID + "delivery", dl), dl
    finally:
        rig.close()


def test_the_fixtures_replay_every_step():
    """The counts the report gives: I, L and M steps, J cases and K documents."""
    assert len(FX["I"]["steps"]) == 26 and len(J_CASES) == 36 and len(K_CASES) == 33
    assert (len(L_RUNS), sum(len(r["steps"]) for r in L_RUNS)) == (8, 54)
    assert (len(M_RUNS), sum(len(r["steps"]) for r in M_RUNS)) == (15, 106)


# -- section 7, beyond the fixtures -----------------------------------------------------------------------------------

WORLD = {
    "start": "2026-01-01T00:00:00Z",
    "deadlines_s": {"direct": 60, "reader_bridge": 60, "lora_relay": 120},
    "relay_budget_per_hour": 6,
    "devices": {
        "tgt_1": {"fleet": "flt_1", "role": "companion", "node_key": "nk_tgt_1", "state": "active", "online": False,
                  "owner": "acc_owner", "assigned": None},
        "tgt_2": {"fleet": "flt_1", "role": "repeater", "node_key": "nk_tgt_2", "state": "active", "online": False,
                  "owner": "acc_owner", "assigned": None},
        "gw_1": {"fleet": "flt_1", "role": "companion", "node_key": "nk_gw_1", "state": "active", "online": True,
                 "owner": "acc_owner", "assigned": None},
        "gw_2": {"fleet": "flt_1", "role": "companion", "node_key": "nk_gw_2", "state": "active", "online": True,
                 "owner": "acc_owner", "assigned": None},
    },
    "readers": [],
    "order": ["gw_1", "gw_2"],
}
REBOOT = {"op": "device.reboot", "args": {}}
STATUS = {"op": "status.get", "args": {}}


@pytest.fixture
def rig(tmpdb):
    r = Rig(tmpdb, WORLD)
    yield r
    r.close()


def at(rig: Rig, t: int) -> None:
    rig.clock.t = rig.start + t


def relayed(rig: Rig, command=REBOOT, **kw) -> str:
    rq = rig.d.create("tgt_1", command, **kw).response["request_id"]
    assert rig.d.deliver(rq).response == {"outcome": "sent", "reason": None}
    return rq


def deliveries(rig: Rig, rq: str = "rq-1") -> list[dict]:
    return rig.d.views()[rq]["deliveries"]


def test_the_owners_reader_session_is_a_bridge_and_an_offline_or_unproven_one_is_not(rig):
    rig.reach.order = []
    rig.reach.readers = [{"session": "rdr_off", "account": "acc_owner", "link_node_key": "nk_tgt_1", "online": False},
                         {"session": "rdr_none", "account": "acc_owner", "link_node_key": None, "online": True}]
    rq = rig.d.create("tgt_1", STATUS).response["request_id"]
    assert rig.d.deliver(rq).response == {"outcome": "waiting", "reason": "no_route"}
    rig.reach.readers.append({"session": "rdr_owner", "account": "acc_owner", "link_node_key": "nk_tgt_1",
                              "online": True})
    a = rig.d.deliver(rq)
    assert a.response["outcome"] == "sent" and a.deliveries[0]["route"] == {"kind": "reader_bridge", "via": None}


@pytest.mark.parametrize("change", [{"device": "tgt_1", "set": {"online": False}},
                                    {"reader": "rdr_owner", "set": {"online": False}}])
def test_a_direct_or_bridge_route_that_drops_before_a_transport_took_it_is_settled_ineligible(rig, change):
    if "reader" in change:
        rig.reach.readers = [{"session": "rdr_owner", "account": "acc_owner", "link_node_key": "nk_tgt_1",
                              "online": True}]
    else:
        rig.reach.devices["tgt_1"]["online"] = True
    rq = rig.d.create("tgt_1", STATUS).response["request_id"]
    rig.d.deliver(rq)
    rig.reach.set(change)
    rig.d.tick()
    assert deliveries(rig, rq)[0]["settled"] == "ineligible"
    a = rig.d.deliver(rq)  # settled, so another route at once: the relay, with the same bytes
    assert a.deliveries[0]["route"] == {"kind": "lora_relay", "via": "gw_1"} and a.deliveries[0]["bytes"] == "bytes_1"


def test_a_direct_delivery_a_transport_took_stays_open_when_the_link_drops(rig):
    rig.reach.devices["tgt_1"]["online"] = True
    rq = rig.d.create("tgt_1", STATUS).response["request_id"]
    dl = rig.d.deliver(rq).deliveries[0]["delivery"]
    at(rig, 1)
    rig.d.transport_accept(dl)
    rig.reach.devices["tgt_1"]["online"] = False
    at(rig, 59)
    assert rig.d.deliver(rq).response == {"outcome": "waiting", "reason": "delivery_open"}
    at(rig, 60)
    assert rig.d.deliver(rq).response["outcome"] == "sent"
    assert [d["settled"] for d in deliveries(rig, rq)] == ["deadline_passed", None]


def test_eligibility_is_asked_of_the_port_at_every_delivery(rig):
    rq = relayed(rig)
    rig.d.relay_answer("dlv_1", "relay_busy", wait_s=5)
    before = len(rig.reach.asked)
    rig.d.deliver(rq)
    assert len(rig.reach.asked) > before


@pytest.mark.parametrize("state", ["revoked", "contested", "removed"])
def test_a_gateway_that_is_not_active_is_never_a_relay(rig, state):
    rig.reach.devices["gw_1"]["state"] = state
    rq = rig.d.create("tgt_1", REBOOT).response["request_id"]
    assert rig.d.deliver(rq).deliveries[0]["route"]["via"] == "gw_2"


def test_the_target_itself_and_an_unknown_device_are_never_a_relay(rig):
    rig.reach.order = ["tgt_1", "gw_9", "gw_2"]
    rig.reach.devices["tgt_1"]["role"] = "companion"
    rq = rig.d.create("tgt_1", REBOOT).response["request_id"]
    assert rig.d.deliver(rq).deliveries[0]["route"]["via"] == "gw_2"
    rq = rig.d.create("tgt_1", REBOOT, via="tgt_1").response["request_id"]
    assert rig.d.deliver(rq).response == {"outcome": "refused", "reason": "ineligible"}


def test_an_online_target_is_never_its_own_relay(rig):
    """Unreachable through a delivery (an online target is ``direct`` first), so asked of the rule itself."""
    rig.reach.devices["tgt_1"]["online"] = True
    assert not routes.relay_eligible(rig.reach, "tgt_1", "tgt_1")
    assert routes.relay_eligible(rig.reach, "gw_1", "tgt_1")


def test_the_first_end_of_a_request_stands_and_a_later_answer_is_still_kept(rig):
    rq = relayed(rig)
    rig.d.result({"signed_by": "tgt_1", "request_id": rq, "job_number": 1, "status": "refused", "error": "replay",
                  "mark": 4})
    at(rig, 5)
    assert rig.d.result({"signed_by": "tgt_1", "request_id": rq, "job_number": 1, "status": "ok",
                         "state": "applied"}).response == {"outcome": "applied"}
    v = rig.d.views()[rq]
    assert v["ended"] == "nothing_ran" and v["dispositions"]["device_answered"]["state"] == "applied"


def test_a_named_gateway_in_its_relay_wait_is_waited_for_never_replaced(rig):
    rq = relayed(rig, via="gw_2")
    rig.d.relay_answer("dlv_1", "relay_busy", wait_s=30)
    at(rig, 29)
    assert rig.d.deliver(rq).response == {"outcome": "waiting", "reason": "no_route"}
    at(rig, 30)
    assert rig.d.deliver(rq).deliveries[0]["route"] == {"kind": "lora_relay", "via": "gw_2"}


def test_a_named_gateway_that_refused_is_not_asked_again_nor_replaced(rig):
    rq = relayed(rig, via="gw_2")
    rig.d.relay_answer("dlv_1", "relay_refused", code="too-large")
    at(rig, 3600)
    assert rig.d.deliver(rq).response == {"outcome": "waiting", "reason": "no_route"}


def test_a_gateways_wait_and_budget_hold_across_requests(rig):
    rig.reach.order = ["gw_1"]
    relayed(rig)
    rig.d.relay_answer("dlv_1", "relay_busy", wait_s=10)
    rq2 = rig.d.create("tgt_1", STATUS).response["request_id"]
    assert rig.d.deliver(rq2).response == {"outcome": "waiting", "reason": "no_route"}  # its wait is the gateway's
    for t in range(10, 15):
        at(rig, t)
        rq = rig.d.create("tgt_1", STATUS).response["request_id"]
        assert rig.d.deliver(rq).response["outcome"] == "sent"
    at(rig, 20)
    assert rig.d.deliver(rq2).response == {"outcome": "waiting", "reason": "no_route"}  # 6 in the last hour
    at(rig, 3599)
    assert rig.d.deliver(rq2).response == {"outcome": "waiting", "reason": "no_route"}
    at(rig, 3600)  # the first, sent at 0, is out of the last hour
    assert rig.d.deliver(rq2).response["outcome"] == "sent"


def test_a_relay_answer_is_taken_once_and_only_for_an_open_relay_delivery(rig):
    rig.reach.devices["tgt_1"]["online"] = True
    relayed(rig)
    assert rig.d.relay_answer("dlv_1", "relay_accepted").response == {"outcome": "unknown_delivery"}  # direct
    rig.reach.devices["tgt_1"]["online"] = False
    rq = rig.d.create("tgt_1", REBOOT).response["request_id"]
    rig.d.deliver(rq)
    assert rig.d.relay_answer("dlv_2", "relay_busy").response == {"outcome": "invalid"}  # no wait_s
    assert rig.d.relay_answer("dlv_2", "relay_refused", code="nope").response == {"outcome": "invalid"}
    assert rig.d.relay_answer("dlv_2", "ok").response == {"outcome": "invalid"}
    assert rig.d.relay_answer("dlv_2", "relay_accepted").response == {"outcome": "recorded"}
    assert rig.d.relay_answer("dlv_2", "relay_refused", code="too-large").response == {
        "outcome": "unknown_delivery"}
    v = rig.d.views()[rq]
    assert v["deliveries"][0]["relay"]["answer"] == "relay_accepted" and v["dispositions"]["device_answered"] is None
    assert v["ended"] is None
    assert rig.d.transport_accept("dlv_2").response == {"outcome": "unknown_delivery"}  # a relay is taken by its answer


@pytest.mark.parametrize("answer, closes", [
    ({"status": "busy"}, False),
    ({"status": "ok", "state": "accepted"}, True),
    ({"status": "failed", "error": "duplicate"}, True),
    ({"status": "failed", "error": "unknown-job"}, True),
    ({"status": "ok", "state": "applied"}, True),
    ({"status": "busy", "error": "job-open"}, True),
])
def test_a_request_is_never_delivered_again_once_an_answer_may_mean_it_ran(rig, answer, closes):
    rq = relayed(rig)
    rig.d.relay_answer("dlv_1", "relay_accepted")
    rig.d.result({"signed_by": "tgt_1", "request_id": rq, "job_number": 1, **answer})
    assert deliveries(rig, rq)[0]["settled"] == "device_answered"
    at(rig, 200)
    r = rig.d.deliver(rq)
    assert (r.response == {"outcome": "closed", "reason": "answered"}) is closes and (r.deliveries == []) is closes
    if not closes:
        assert r.deliveries[0]["bytes"] == "bytes_1" and rig.signer.signed == ["rq-1"]


def test_an_answer_from_another_route_settles_the_open_delivery(rig):
    rq = relayed(rig)
    rig.d.relay_answer("dlv_1", "relay_accepted")
    at(rig, 30)  # the target's answer comes back over its own link, not the relay
    rig.d.result({"signed_by": "tgt_1", "request_id": rq, "job_number": 1, "status": "ok", "state": "applied"})
    v = rig.d.views()[rq]
    assert v["deliveries"][0]["settled"] == "device_answered" and v["ended"] == "device_final"


def test_the_ineligible_check_never_settles_a_relay_the_gateway_took(rig):
    rq = relayed(rig)
    rig.d.relay_answer("dlv_1", "relay_accepted")
    rig.reach.devices["gw_1"]["fleet"] = "flt_2"
    rig.d.tick()
    assert deliveries(rig, rq)[0]["settled"] is None


def test_the_schema_holds_the_route_rules(rig):
    rq = relayed(rig)
    c = rig.conn
    for sql in ("INSERT INTO jobs_deliveries (seq, request_seq, kind, via, at, deadline) "
                "VALUES (99, 1, 'lora_relay', 'gw_2', 0, 120)",  # a second open delivery
                "INSERT INTO jobs_deliveries (seq, request_seq, kind, via, at, deadline) "
                "VALUES (99, 1, 'direct', 'gw_2', 0, 60)",  # via on a direct delivery
                "UPDATE jobs_deliveries SET via = 'gw_2' WHERE seq = 1",
                "UPDATE jobs_deliveries SET deadline = 500 WHERE seq = 1",
                "UPDATE jobs_requests SET bytes = 'other' WHERE request_seq = 1",
                "UPDATE jobs_requests SET job_number = 7 WHERE request_seq = 1",
                ("INSERT INTO jobs_requests (request_seq, device, command, job_number, plain_read, owner, "
                 "dispositions) VALUES (9, 'tgt_1', '{}', 1, 0, 'dispatch', '{}')")):  # a job number not above 1
        with pytest.raises(sqlite3.IntegrityError):
            c.execute(sql)
    rig.d.relay_answer("dlv_1", "relay_busy", wait_s=5)
    for sql in ("UPDATE jobs_deliveries SET settled = NULL, settled_at = NULL WHERE seq = 1",
                "UPDATE jobs_deliveries SET relay_wait_s = 1 WHERE seq = 1",
                "UPDATE jobs_deliveries SET settled = 'deadline_passed' WHERE seq = 1"):
        with pytest.raises(sqlite3.IntegrityError):
            c.execute(sql)
    assert rig.d.sign(rq).response == {"outcome": "already_signed"} and rig.signer.signed == ["rq-1"]


# -- the job store with routes --------------------------------------------------------------------------------------

class Authority:
    def __init__(self, reach: Reach) -> None:
        self.reach = reach

    def role(self, device: str) -> str | None:
        d = self.reach.devices.get(device)
        return None if d is None else d["role"]

    def allowed(self, caller: str, device: str) -> bool:
        return caller == "cal_1" and device in self.reach.devices


class StoreRig(Rig):
    def open(self) -> None:
        super().open()
        self.store = jobs_api.JobStore(self.conn, clock=self.clock, authority=Authority(self.reach),
                                       signer=self.signer, reach=self.reach, routes=self.settings)


@pytest.fixture
def srig(tmpdb):
    r = StoreRig(tmpdb, WORLD)
    yield r
    r.close()


def deliver(srig: StoreRig, job: str = "job_1"):
    srig.store.claim("w1", job)
    return srig.store.deliver("w1", job)


def test_the_store_hands_each_delivery_to_its_route(srig):
    srig.reach.devices["tgt_1"]["online"] = True
    assert srig.store.create("cal_1", {"device": "tgt_1", "command": STATUS}).response["outcome"] == "created"
    a = deliver(srig)
    assert a.response == {"outcome": "delivered", "attempt": "att_1", "delivery": 1}
    h = a.deliveries[0]
    assert (h["route"], h["route_delivery"], h["request_id"], h["bytes"]) == (
        {"kind": "direct", "via": None}, "dlv_1", "rq-1", "bytes_1")
    srig.store.transport_ack("job_1", "att_1")
    assert srig.d.views()["rq-1"]["deliveries"][0]["transport_accepted"] == "2026-01-01T00:00:00Z"


def test_the_store_sends_nothing_and_counts_nothing_without_a_route(srig):
    srig.reach.order = []
    srig.store.create("cal_1", {"device": "tgt_1", "command": STATUS})
    a = deliver(srig)
    assert a.response == {"outcome": "waiting", "reason": "no_route"} and a.deliveries == []
    v = srig.store.views()[0]
    assert v["state"] == "accepted" and v["attempts"][0]["deliveries"] == 0 and srig.signer.signed == ["rq-1"]
    srig.reach.devices["tgt_1"]["online"] = True
    at(srig, 5)
    a = deliver(srig)
    assert a.response["outcome"] == "delivered" and a.deliveries[0]["bytes"] == "bytes_1"
    assert srig.signer.signed == ["rq-1"]  # the stored bytes: never signed again


def test_the_store_never_tries_a_second_route_while_a_delivery_is_open(srig):
    srig.store.create("cal_1", {"device": "tgt_1", "command": REBOOT})
    first = deliver(srig).deliveries[0]
    assert first["route"] == {"kind": "lora_relay", "via": "gw_1"}
    srig.store.relay_answer("dlv_1", "relay_accepted")
    v = srig.store.views()[0]
    assert v["state"] == "dispatched" and v["attempts"][0]["dispositions"]["transport_accepted"] is not None
    assert v["attempts"][0]["dispositions"]["device_answered"] is None
    srig.reach.devices["tgt_1"]["online"] = True
    at(srig, 60)  # the store's re-delivery cadence is due, the relay's deadline is not
    assert deliver(srig).response == {"outcome": "waiting", "reason": "delivery_open"}
    at(srig, 120)
    a = deliver(srig)
    assert a.response == {"outcome": "redelivered", "attempt": "att_1", "delivery": 2}
    again = a.deliveries[0]
    assert again["route"] == {"kind": "direct", "via": None}
    assert (again["bytes"], again["request_id"], again["job_number"]) == (
        first["bytes"], first["request_id"], first["job_number"])
    assert srig.signer.signed == ["rq-1"]


def test_the_store_routes_a_named_gateway_and_refuses_one_for_an_op_that_is_not_relayable(srig):
    put = {"op": "contact.put", "args": {"contact_ref": "ctc_1", "name": "One"}}
    a = srig.store.create("cal_1", {"device": "tgt_1", "command": put, "via": "gw_2"})
    assert a.response["error"]["code"] == "invalid" and a.reason == "not_relayable"
    assert srig.store.views() == [] and srig.signer.signed == []
    srig.store.create("cal_1", {"device": "tgt_1", "command": REBOOT, "via": "gw_2"})
    assert deliver(srig).deliveries[0]["route"] == {"kind": "lora_relay", "via": "gw_2"}
    srig.store.create("cal_1", {"device": "tgt_1", "command": REBOOT, "via": "gw_9"})
    a = deliver(srig, "job_2")
    assert a.response == {"outcome": "route_refused", "reason": "ineligible"} and a.deliveries == []


def test_a_store_without_the_port_takes_no_gateway(tmpdb):
    rig = Rig(tmpdb, WORLD)
    try:
        store = jobs_api.JobStore(rig.conn, clock=rig.clock, authority=Authority(rig.reach), signer=rig.signer)
        a = store.create("cal_1", {"device": "tgt_1", "command": REBOOT, "via": "gw_2"})
        assert a.response["error"]["code"] == "invalid" and store.views() == []
    finally:
        rig.close()


def test_a_relayed_answer_moves_the_job_and_settles_the_delivery(srig):
    srig.store.create("cal_1", {"device": "tgt_1", "command": REBOOT})
    deliver(srig)
    srig.store.relay_answer("dlv_1", "relay_accepted")
    a = srig.store.device_answer({"signed_by": "gw_1", "request_id": "rq-1", "job_number": 1, "status": "ok",
                                  "state": "applied"})
    assert a.response == {"outcome": "ignored"} and srig.store.views()[0]["state"] == "dispatched"
    srig.store.device_answer({"signed_by": "tgt_1", "request_id": "rq-1", "job_number": 1, "status": "ok",
                              "state": "applied"})
    assert srig.store.views()[0]["state"] == "succeeded"
    assert srig.d.views()["rq-1"]["deliveries"][0]["settled"] == "device_answered"


def test_a_replay_over_a_relay_gets_a_new_attempt_which_may_take_the_same_relay(srig):
    srig.store.create("cal_1", {"device": "tgt_1", "command": REBOOT})
    deliver(srig)
    srig.store.relay_answer("dlv_1", "relay_accepted")
    srig.store.device_answer({"signed_by": "tgt_1", "request_id": "rq-1", "job_number": 1, "status": "refused",
                              "error": "replay", "mark": 9})
    assert srig.d.views()["rq-1"]["ended"] == "nothing_ran"
    a = deliver(srig)
    h = a.deliveries[0]
    assert (h["request_id"], h["job_number"], h["bytes"], h["route"]) == (
        "rq-2", 10, "bytes_2", {"kind": "lora_relay", "via": "gw_1"})


def test_the_store_routes_a_status_read_and_holds_one_no_route_can_carry(srig):
    srig.store.create("cal_1", {"device": "tgt_1", "command": REBOOT})
    deliver(srig)
    srig.store.relay_answer("dlv_1", "relay_accepted")
    srig.store.device_answer({"signed_by": "tgt_1", "request_id": "rq-1", "job_number": 1, "status": "failed",
                              "error": "duplicate"})
    at(srig, 120)
    a = deliver(srig)
    assert a.response == {"outcome": "sent", "control": "ctl_1", "op": "job.get"}
    assert a.deliveries[0]["route"] == {"kind": "lora_relay", "via": "gw_1"} and a.deliveries[0]["job_number"] is None
    srig.store.device_answer({"signed_by": "tgt_1", "request_id": "rq-2", "job_number": 1, "status": "ok",
                              "state": "applied"})
    assert srig.store.views()[0]["state"] == "succeeded"
    # a message is read with message.get, which no relay carries: nothing is signed while no other route exists
    srig.reach.devices["tgt_1"]["online"] = True
    send = {"op": "message.send", "args": {"kind": "direct", "target": "ctc_2", "text": "x"}}
    srig.store.create("cal_1", {"device": "tgt_1", "command": send})
    deliver(srig, "job_2")
    srig.store.device_answer({"signed_by": "tgt_1", "request_id": "rq-3", "job_number": 2, "status": "failed",
                              "error": "duplicate"})
    srig.reach.devices["tgt_1"]["online"] = False
    at(srig, 300)
    signed = list(srig.signer.signed)
    assert deliver(srig, "job_2").response == {"outcome": "waiting", "reason": "no_route"}
    assert srig.signer.signed == signed
    srig.reach.devices["tgt_1"]["online"] = True
    assert deliver(srig, "job_2").response == {"outcome": "sent", "control": "ctl_2", "op": "message.get"}
