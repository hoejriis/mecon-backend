"""The job lifecycle contract's fixtures (contracts/job-lifecycle/v1/fixtures), read in place and replayed against the
core's job store on a SQLite file.

Each lifecycle fixture (A to J) starts a fresh store with the fixture's devices and rights behind the ``Authority``
port, a signer whose bytes are ``signed:<request id>``, and a clock at the fixture's ``start`` that only ``advance``
moves. The adapter maps each step onto the store:

- ``create``, ``read``, ``list``, ``cancel``, ``claim``, ``sign``, ``deliver``, ``transport_ack``,
  ``device_answer``, ``device_event``: the store's operation of that name;
- ``advance``: the clock moves, then the store's ``tick`` (expiry and the abandon deadline);
- ``authority``: the world changes, then ``tick``;
- ``restart``: the connection is closed and the store opened again on the same file (a new boot), then ``tick``.

After every step the response, the deliveries, the cumulative ignored count and the view of every job must equal the
step's ``expect`` exactly, and each must fit its schema. Fixture K's documents must each fail their schema, and a
create request among them must be refused by the store.
"""
from __future__ import annotations

import json
import pathlib
import re
import sqlite3
from datetime import datetime

import pytest

from mecon_core import migrations as M
from mecon_core.db import connect
from mecon_core.jobs import api as jobs_api
from mecon_core.jobs import schema as jschema

ROOT = pathlib.Path(__file__).resolve().parents[2] / "contracts"
LC = ROOT / "job-lifecycle/v1"
DD = ROOT / "device-dispatch/v1"
FIXTURES = sorted(p for p in (LC / "fixtures").glob("*.json"))
LIFECYCLE = [p for p in FIXTURES if json.loads(p.read_text("utf-8"))["kind"] == "lifecycle"]
INVALID = [p for p in FIXTURES if json.loads(p.read_text("utf-8"))["kind"] == "invalid"]
K_CASES = [(p.stem, i, c) for p in INVALID for i, c in enumerate(json.loads(p.read_text("utf-8"))["cases"])]
ID = "https://example.test/mecon/job-lifecycle/v1/"
CHECKER = jschema.Checker({p.name: json.loads(p.read_text("utf-8"))
                           for p in [*(LC / "schemas").glob("*.json"),
                                     DD / "schemas/command.schema.json", DD / "schemas/dispositions.schema.json"]})


def canon(v) -> str:
    return json.dumps(v, sort_keys=True, separators=(",", ":"))


def epoch(text: str) -> int:
    return int(datetime.fromisoformat(text).timestamp())


class World:
    """The ``Authority`` port over a fixture's devices and rights."""

    def __init__(self, setup: dict) -> None:
        self.devices = json.loads(json.dumps(setup["devices"]))
        self.rights = {k: list(v) for k, v in setup["rights"].items()}

    def role(self, device: str) -> str | None:
        d = self.devices.get(device)
        return None if d is None else d["role"]

    def allowed(self, caller: str, device: str) -> bool:
        d = self.devices.get(device)
        return d is not None and device in self.rights.get(caller, []) and d["member"] and not d["blocked"]

    def set(self, s: dict) -> None:
        if "right" in s:
            have = self.rights.setdefault(s["caller"], [])
            self.rights[s["caller"]] = sorted(set(have) | {s["device"]}) if s["right"] else \
                [d for d in have if d != s["device"]]
        if "member" in s:
            self.devices[s["device"]]["member"] = s["member"]
        if "blocked" in s:
            self.devices[s["device"]]["blocked"] = s["blocked"]


class Signer:
    def __init__(self) -> None:
        self.signed: list[str] = []

    def sign(self, device: str, request_id: str, job_number: int | None, command: dict) -> str:
        assert request_id not in self.signed, "a request was signed twice"
        self.signed.append(request_id)
        return f"signed:{request_id}"


class Clock:
    def __init__(self, t: int) -> None:
        self.t = t

    def __call__(self) -> int:
        return self.t


class Rig:
    def __init__(self, path: str, setup: dict) -> None:
        self.path = path
        self.world = World(setup)
        self.signer = Signer()
        self.clock = Clock(epoch(setup["start"]))
        conn = connect(path)
        M.ensure_framework(conn)
        M.up(conn, jobs_api.MODULE)
        conn.close()
        self.open()

    def open(self) -> None:
        self.conn = connect(self.path)
        self.store = jobs_api.JobStore(self.conn, clock=self.clock, authority=self.world, signer=self.signer)

    def close(self) -> None:
        self.conn.close()

    def run(self, s: dict) -> tuple[dict, list]:
        st, kind = self.store, s["step"]
        if kind == "create":
            body = {k: s[k] for k in ("device", "command", "ttl_s") if k in s}
            a = st.create(s["caller"], body, s.get("idempotency_key"))
        elif kind == "read":
            a = st.read(s["caller"], s["job_id"])
            if a.response["outcome"] == "read":
                assert canon(a.job) == canon(next(v for v in st.views() if v["id"] == s["job_id"]))
            else:
                assert a.job is None
        elif kind == "list":
            a = st.list(s["caller"])
        elif kind == "cancel":
            a = st.cancel(s["caller"], s["job_id"])
        elif kind in ("claim", "sign", "deliver"):
            a = getattr(st, kind)(s["worker"], s["job"])
        elif kind == "transport_ack":
            a = st.transport_ack(s["job"], s["target"])
        elif kind == "device_answer":
            a = st.device_answer(s["result"])
        elif kind == "device_event":
            a = st.device_event(s["result"])
        elif kind == "advance":
            self.clock.t += s["seconds"]
            return {"outcome": "advanced"}, st.tick().deliveries
        elif kind == "authority":
            self.world.set(s)
            return {"outcome": "set"}, st.tick().deliveries
        elif kind == "restart":
            before = (st.views(), st.ignored_results())
            self.close()
            self.open()
            assert (self.store.views(), self.store.ignored_results()) == before  # persisted state is unchanged
            return {"outcome": "restarted"}, self.store.tick().deliveries
        else:
            raise AssertionError(f"unknown step {kind}")
        return a.response, a.deliveries


def check_schemas(response: dict, out: list, jobs: list) -> None:
    assert CHECKER.valid(ID + "response", response), response
    for d in out:
        assert CHECKER.valid(ID + "delivery", d), d
    for j in jobs:
        assert CHECKER.valid(ID + "job", j), j


@pytest.mark.parametrize("path", LIFECYCLE, ids=[p.stem for p in LIFECYCLE])
def test_a_lifecycle_fixture_replays_step_by_step(tmp_path, path):
    fx = json.loads(path.read_text("utf-8"))
    rig = Rig(str(tmp_path / "jobs.sqlite3"), fx["setup"])
    try:
        for i, s in enumerate(fx["steps"]):
            response, out = rig.run(s)
            got = {"response": response, "out": out, "ignored_results": rig.store.ignored_results(),
                   "jobs": rig.store.views()}
            want = s["expect"]
            for part in ("response", "out", "ignored_results", "jobs"):
                assert canon(got[part]) == canon(want[part]), f"{path.stem} step {i} ({s['step']}): {part}"
            check_schemas(response, out, got["jobs"])
    finally:
        rig.close()


def test_every_lifecycle_fixture_is_replayed():
    assert [p.stem[0] for p in LIFECYCLE] == list("ABCDEFGHIJ")
    assert [p.stem[0] for p in INVALID] == ["K"]


@pytest.mark.parametrize("name, i, case", K_CASES, ids=[f"{n}-{i}" for n, i, _ in K_CASES])
def test_an_invalid_document_fails_its_schema(name, i, case):
    assert not CHECKER.valid(ID + case["schema"], case["value"]), case["note"]


CREATE_CASES = [c for _, _, c in K_CASES if c["schema"] == "create-request"]


@pytest.mark.parametrize("case", CREATE_CASES, ids=[c["note"] for c in CREATE_CASES])
def test_an_invalid_create_request_is_refused_by_the_store(tmp_path, case):
    device = case["value"]["device"]
    rig = Rig(str(tmp_path / "jobs.sqlite3"), {"start": "2026-01-01T00:00:00Z", "rights": {"cal_1": [device]},
                                               "devices": {device: {"role": "companion", "member": True,
                                                                    "blocked": False}}})
    try:
        ok = {k: v for k, v in case["value"].items() if k in ("device", "command")}
        assert rig.store.create("cal_1", case["value"]).response == {
            "outcome": "error", "error": {"code": "invalid", "message": "The request is not valid."}}
        assert rig.store.views() == []
        assert rig.store.create("cal_1", ok).response["outcome"] == "created"  # the same body made valid is taken
    finally:
        rig.close()


def test_the_checker_reads_every_schema_and_accepts_a_valid_document():
    good = {"code": "not_found", "message": "Not found."}
    assert CHECKER.valid(ID + "error", good)
    assert not CHECKER.valid(ID + "error", {**good, "message": "Not found: job_1."})
    with pytest.raises(jschema.SchemaError):
        jschema.valid({"type": "string", "format": "email"}, "x")


def test_the_core_carries_the_contract_catalogue():
    assert jobs_api.CATALOGUE == json.loads((DD / "schemas/catalogue.json").read_text("utf-8"))


# -- send safety and the lease, beyond the fixtures ---------------------------------------------------------------

SETUP = {"start": "2026-01-01T00:00:00Z", "rights": {"cal_1": ["dev_1"]},
         "devices": {"dev_1": {"role": "companion", "member": True, "blocked": False}}}
PUT = {"op": "contact.put", "args": {"contact_ref": "ctc_1", "name": "One"}}


@pytest.fixture
def rig(tmp_path):
    r = Rig(str(tmp_path / "jobs.sqlite3"), SETUP)
    yield r
    r.close()


def test_a_restart_voids_a_live_lease(rig):
    rig.store.create("cal_1", {"device": "dev_1", "command": PUT})
    assert rig.store.claim("w1", "job_1").response == {"outcome": "claimed"}
    assert rig.store.claim("w2", "job_1").response == {"outcome": "held"}
    rig.close()
    rig.open()
    assert rig.store.deliver("w1", "job_1").response == {"outcome": "not_leased"}  # its worker is gone
    assert rig.store.claim("w2", "job_1").response == {"outcome": "claimed"}


def test_a_lapsed_lease_cannot_deliver(rig):
    rig.store.create("cal_1", {"device": "dev_1", "command": PUT})
    rig.store.claim("w1", "job_1")
    rig.clock.t += 30
    assert rig.store.deliver("w1", "job_1").response == {"outcome": "not_leased"}


def delivered(rig):
    rig.store.create("cal_1", {"device": "dev_1", "command": PUT})
    rig.store.claim("w1", "job_1")
    return rig.store.deliver("w1", "job_1")


def test_a_redelivery_carries_the_stored_bytes_and_never_signs_again(rig):
    first = delivered(rig).deliveries
    rig.clock.t += 60
    rig.store.claim("w1", "job_1")
    again = rig.store.deliver("w1", "job_1")
    assert again.response == {"outcome": "redelivered", "attempt": "att_1", "delivery": 2}
    assert again.deliveries[0]["bytes"] == first[0]["bytes"] and rig.signer.signed == ["rq-1"]


def test_every_request_id_the_store_produces_fits_the_device_alphabet(rig):
    """A request id is the signed device request's ``id``: 1 to 32 characters of ``[0-9A-Za-z._:-]``, no underscore."""
    alphabet = re.compile(r"[0-9A-Za-z._:-]{1,32}")
    ids = set()
    rig.store.create("cal_1", {"device": "dev_1", "command": PUT})
    rig.store.claim("w1", "job_1")
    ids.update(d["request_id"] for d in rig.store.deliver("w1", "job_1").deliveries)
    answer(rig, status="failed", error="duplicate")  # a status read: a control with a request id of its own
    rig.clock.t += 61
    rig.store.claim("w1", "job_1")
    ids.update(d["request_id"] for d in rig.store.deliver("w1", "job_1").deliveries)
    rig.store.cancel("cal_1", "job_1")  # a cancel: another control
    rig.clock.t += 61
    rig.store.claim("w1", "job_1")
    ids.update(d["request_id"] for d in rig.store.deliver("w1", "job_1").deliveries)
    for v in rig.store.views():
        ids.update(x["request_id"] for x in v["attempts"] + v["controls"])
    ids.update(rig.signer.signed)
    assert len(ids) >= 2 and rig.signer.signed  # an attempt and a status read were produced
    assert all(alphabet.fullmatch(i) and re.fullmatch(r"rq-[1-9][0-9]*", i) for i in ids), sorted(ids)


def test_no_redelivery_inside_the_cadence(rig):
    delivered(rig)
    rig.clock.t += 59
    rig.store.claim("w1", "job_1")
    assert rig.store.deliver("w1", "job_1").response == {"outcome": "too_soon"}


def answer(rig, **r):
    return rig.store.device_answer({"signed_by": "dev_1", "request_id": "rq-1", "job_number": 1, **r})


def test_an_opened_job_is_never_delivered_again(rig):
    delivered(rig)
    assert answer(rig, status="ok", state="progress").response == {"outcome": "applied"}
    for _ in range(3):
        rig.clock.t += 61
        rig.store.claim("w1", "job_1")
        a = rig.store.deliver("w1", "job_1")
        assert a.response == {"outcome": "idle"} and a.deliveries == []


def test_a_duplicate_is_read_never_resent(rig):
    delivered(rig)
    answer(rig, status="failed", error="duplicate")
    rig.clock.t += 61
    rig.store.claim("w1", "job_1")
    assert rig.store.deliver("w1", "job_1").response == {"outcome": "sent", "control": "ctl_1", "op": "job.get"}
    rig.clock.t += 61
    rig.store.claim("w1", "job_1")
    assert rig.store.deliver("w1", "job_1").response == {"outcome": "idle"}
    assert rig.signer.signed == ["rq-1", "rq-2"]


def test_a_replay_after_two_deliveries_is_read_not_resigned(rig):
    delivered(rig)
    rig.clock.t += 60
    rig.store.claim("w1", "job_1")
    rig.store.deliver("w1", "job_1")
    answer(rig, status="refused", error="replay", mark=9)
    rig.store.claim("w1", "job_1")
    assert rig.store.deliver("w1", "job_1").response["op"] == "job.get"
    assert rig.store.views()[0]["attempts"][0]["nothing_ran"] is False


def test_unknown_at_the_abandon_deadline_is_final_and_never_resent(rig):
    delivered(rig)
    rig.clock.t += 3599
    rig.store.tick()
    assert rig.store.views()[0]["state"] == "dispatched"
    rig.clock.t += 1
    rig.store.tick()
    v = rig.store.views()[0]
    assert v["state"] == "unknown" and v["outcome"]["reason"] == "abandon_deadline"
    assert rig.store.claim("w1", "job_1").response == {"outcome": "not_claimable"}
    assert answer(rig, status="ok", state="confirmed").response == {"outcome": "ignored"}  # a late answer
    assert rig.store.views()[0]["state"] == "unknown"


def test_a_forged_answer_is_ignored(rig):
    delivered(rig)
    assert answer(rig, status="ok", state="confirmed", signed_by="dev_2").response == {"outcome": "ignored"}
    assert rig.store.device_answer({"signed_by": "dev_1", "request_id": "rq-1", "job_number": 2, "status": "ok",
                                    "state": "confirmed"}).response == {"outcome": "ignored"}
    assert rig.store.views()[0]["state"] == "dispatched" and rig.store.ignored_results() == 2


def test_a_cancel_after_dispatch_does_not_settle_the_job(rig):
    delivered(rig)
    assert rig.store.cancel("cal_1", "job_1").response == {"outcome": "cancel_requested"}
    assert rig.store.views()[0]["state"] == "dispatched"
    rig.store.claim("w1", "job_1")
    assert rig.store.deliver("w1", "job_1").deliveries == []  # no acknowledgement yet: nothing is sent
    answer(rig, status="ok", state="accepted")
    rig.store.claim("w1", "job_1")
    assert rig.store.deliver("w1", "job_1").response["op"] == "job.cancel"


def test_authority_lost_before_a_redelivery_halts_it_for_good(rig):
    delivered(rig)
    rig.world.set({"caller": "cal_1", "device": "dev_1", "right": False})
    rig.clock.t += 60
    rig.store.claim("w1", "job_1")
    assert rig.store.deliver("w1", "job_1").response == {"outcome": "halted"}
    rig.world.set({"caller": "cal_1", "device": "dev_1", "right": True})
    rig.clock.t += 60
    rig.store.claim("w1", "job_1")
    a = rig.store.deliver("w1", "job_1")
    assert a.response == {"outcome": "halted"} and a.deliveries == []


def test_authority_is_checked_before_the_first_delivery(rig):
    rig.store.create("cal_1", {"device": "dev_1", "command": PUT})
    rig.store.claim("w1", "job_1")
    rig.world.set({"device": "dev_1", "blocked": True})
    a = rig.store.deliver("w1", "job_1")
    assert a.response == {"outcome": "refused"} and a.deliveries == [] and rig.signer.signed == []


# -- the schema's own guards --------------------------------------------------------------------------------------

def test_the_schema_refuses_what_no_code_path_may_do(rig):
    delivered(rig)
    c = rig.conn
    for sql in ("UPDATE jobs_attempts SET bytes = 'other' WHERE seq = 1",
                "UPDATE jobs_attempts SET deliveries = 0 WHERE seq = 1",
                "UPDATE jobs_jobs SET state = 'accepted' WHERE seq = 1",
                ("INSERT INTO jobs_attempts (seq, job_seq, device, request_seq, job_number, bytes, dispositions, "
                 "signed_at) VALUES (9, 1, 'dev_1', 9, 1, 'x', '{}', 0)")):
        with pytest.raises(sqlite3.IntegrityError):
            c.execute(sql)
    c.execute("UPDATE jobs_jobs SET state = 'unknown', outcome_reason = 'abandon_deadline', outcome_at = 1 "
              "WHERE seq = 1")
    for sql in ("UPDATE jobs_jobs SET state = 'succeeded', outcome_reason = 'device_final' WHERE seq = 1",
                "UPDATE jobs_jobs SET outcome_reason = 'device_lost_job' WHERE seq = 1",
                "UPDATE jobs_jobs SET outcome_at = 2 WHERE seq = 1"):
        with pytest.raises(sqlite3.IntegrityError):
            c.execute(sql)


def test_a_job_never_delivered_expires_at_its_time_to_live(rig):
    """No fixture reaches ``expired``: expiry bounds dispatch only, signed or not."""
    rig.store.create("cal_1", {"device": "dev_1", "command": PUT, "ttl_s": 100})
    rig.store.create("cal_1", {"device": "dev_1", "command": PUT})
    rig.store.claim("w1", "job_2")
    assert rig.store.sign("w1", "job_2").response == {"outcome": "signed", "attempt": "att_1"}
    rig.clock.t += 99
    rig.store.tick()
    assert [v["state"] for v in rig.store.views()] == ["accepted", "accepted"]
    rig.clock.t += 1
    rig.store.tick()
    assert [v["state"] for v in rig.store.views()] == ["expired", "accepted"]
    rig.clock.t += 500
    rig.store.claim("w1", "job_2")
    assert rig.store.deliver("w1", "job_2").response == {"outcome": "terminal"}
    v = rig.store.views()[1]
    assert v["state"] == "expired" and v["outcome"] == {"reason": "expiry", "device_status": None,
                                                        "at": "2026-01-01T00:10:00Z"}
    assert v["attempts"][0]["deliveries"] == 0


def test_the_abandon_deadline_counts_from_signing_not_from_the_latest_answer(rig):
    delivered(rig)
    rig.clock.t += 3000
    answer(rig, status="ok", state="progress")
    rig.clock.t += 600
    rig.store.tick()
    assert rig.store.views()[0]["state"] == "unknown"


def test_a_cancelled_state_nobody_asked_for_is_ignored(rig):
    delivered(rig)
    assert answer(rig, status="ok", state="cancelled").response == {"outcome": "ignored"}
    assert rig.store.views()[0]["state"] == "dispatched" and rig.store.ignored_results() == 1


@pytest.mark.parametrize("r", [{"status": "busy"}, {"status": "failed", "error": "duplicate"},
                               {"status": "busy", "error": "job-open"},
                               {"status": "refused", "error": "replay", "mark": 7}])
def test_a_nothing_ran_or_duplicate_answer_to_a_running_job_is_ignored(rig, r):
    delivered(rig)
    answer(rig, status="ok", state="progress")
    before = rig.store.views()
    assert answer(rig, **r).response == {"outcome": "ignored"}
    assert rig.store.views() == before and rig.store.ignored_results() == 1


def test_authority_is_checked_at_signing(rig):
    rig.store.create("cal_1", {"device": "dev_1", "command": PUT})
    rig.store.claim("w1", "job_1")
    rig.world.set({"device": "dev_1", "member": False})
    assert rig.store.sign("w1", "job_1").response == {"outcome": "refused"}
    assert rig.signer.signed == [] and rig.store.views()[0]["outcome"]["reason"] == "authority"


def test_only_the_creator_may_cancel(rig):
    rig.store.create("cal_1", {"device": "dev_1", "command": PUT})
    assert rig.store.cancel("cal_2", "job_1").response["error"]["code"] == "not_found"
    assert rig.store.views()[0]["state"] == "accepted"


@pytest.mark.parametrize("device", ["dev_1", "dev_9"])
def test_authority_comes_before_the_command_check(rig, device):
    """A device the caller cannot reach is ``not_found`` whatever the command: no existence oracle."""
    bad = {"op": "job.get", "args": {"target_job_number": 1}}
    rig.world.set({"caller": "cal_1", "device": "dev_1", "right": False})
    assert rig.store.create("cal_1", {"device": device, "command": bad}).response["error"]["code"] == "not_found"
