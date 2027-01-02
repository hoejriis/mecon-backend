"""The core's delivery of a Deployment's authority set to an enrolled device as a job, ``deployment.authority_update``
(contracts/device-dispatch/v1, section 1.1): one plain request the Deployment's authority key already signed, with no job
number and no manager signature, that only the Backend creates (``JobStore.create_backend_job``).

Covered: no user route makes it (the store's create, the dispatcher's create and the device-management preview refuse
it); the attempt's stored bytes are exactly the federation's request and are handed over unchanged on every re-delivery,
with no signer call and no job number; the answer correlates by request id and op, and by nothing less; the same answer
applied twice is recorded once; the device's refusals and its busy; the 8-statement window of the federation, through the
job path; the routes (direct or reader_bridge, never lora_relay); and the schema's step 5 (up, down and the rules it
holds). Every key is the firmware's public test key (valid nowhere) or generated in a test's temporary directory.
"""
from __future__ import annotations

import json
import sqlite3

import pytest

from mecon_core import migrations as M
from mecon_core.db import connect, transaction
from mecon_core.federation import api as F
from mecon_core.jobs import api as jobs_api
from mecon_core.jobs import dispatch
from mecon_core.jobs.routes import RouteTx
from mecon_core.jobs.store import _asked_again
from test_federation_rotation import Rig as FedRig
from test_federation_rotation import chain_of

OP = "deployment.authority_update"
T0 = 1790000000
DEV = "dev_1"


class Authority:
    """The ``Authority`` port: ``dev_1`` is an active Companion the Backend may act on, ``dev_off`` is blocked."""

    def __init__(self) -> None:
        self.devices = {DEV: "companion", "dev_off": "companion", "dev_2": "companion"}
        self.blocked = {"dev_off"}

    def role(self, device: str) -> str | None:
        return self.devices.get(device)

    def allowed(self, caller: str, device: str) -> bool:
        return caller == jobs_api.BACKEND and device in self.devices and device not in self.blocked


class Signer:
    def __init__(self) -> None:
        self.signed: list[str] = []

    def sign(self, device: str, request_id: str, job_number: int | None, command: dict) -> str:
        self.signed.append(request_id)
        return f"signed:{request_id}"


class Clock:
    def __init__(self, t: int) -> None:
        self.t = t

    def __call__(self) -> int:
        return self.t


class ReachPort:
    """The ``Reach`` port: every device is online on its own link unless a test says otherwise."""

    def __init__(self) -> None:
        self.online = True
        self.reader: dict | None = None
        self.gateway = False

    def device(self, device: str) -> dict | None:
        if device not in ("dev_1", "dev_2", "dev_gw"):
            return None
        return {"fleet": "flt_1", "role": "companion", "node_key": "nk_" + device, "state": "active",
                "online": self.online if device == DEV else (self.gateway and device == "dev_gw"),
                "owner": "acc_1", "assigned": None}

    def sessions(self) -> list[dict]:
        return [] if self.reader is None else [self.reader]

    def gateways(self, device: str) -> list[str]:
        return ["dev_gw"]


class Rig:
    def __init__(self, tmp_path, routes: bool = False) -> None:
        self.path = str(tmp_path / "jobs.sqlite3")
        self.authority, self.signer, self.clock, self.reach = Authority(), Signer(), Clock(T0), ReachPort()
        self.routes = routes
        conn = connect(self.path)
        M.ensure_framework(conn)
        M.up(conn, jobs_api.MODULE)
        conn.close()
        self.open()
        self.fed = FedRig(tmp_path)
        self.held = F.held_set(self.fed.c)

    def open(self) -> None:
        self.conn = connect(self.path)
        self.store = jobs_api.JobStore(self.conn, clock=self.clock, authority=self.authority, signer=self.signer,
                                       reach=self.reach if self.routes else None)

    def request_for(self, statements=()):
        return lambda rid: F.authority_update_request(self.held, rid, statements=list(statements))

    def make(self, device: str = DEV, statements=(), **kw):
        return self.store.create_backend_job(device, self.request_for(statements), **kw)

    def deliver(self, job: str = "job_1", worker: str = "w1"):
        assert self.store.claim(worker, job).response == {"outcome": "claimed"}
        return self.store.deliver(worker, job)

    def view(self, job: str = "job_1") -> dict:
        return next(v for v in self.store.views() if v["id"] == job)

    def answer(self, rid: str = "rq-1", **r):
        body = {"signed_by": DEV, "request_id": rid, "op": OP, "status": "ok", **r}
        return self.store.device_answer({k: v for k, v in body.items() if v is not None})

    def count(self, sql: str) -> int:
        return self.conn.execute(sql).fetchone()[0]


@pytest.fixture
def rig(tmp_path):
    r = Rig(tmp_path)
    yield r
    r.conn.close()
    r.fed.c.close()


@pytest.fixture
def rrig(tmp_path):
    r = Rig(tmp_path, routes=True)
    yield r
    r.conn.close()
    r.fed.c.close()


# ---- no user route makes it ---------------------------------------------------------------------------------------------

def set_args(rig: Rig) -> dict:
    return json.loads(F.authority_update_request(rig.held, "rq-1"))["args"]


def test_the_catalogue_says_it_is_backend_only_unsigned_unnumbered_and_never_relayed(rig):
    entry = dispatch.OPS[OP]
    assert (entry["internal"], entry["numbered"], entry["signed"], entry["relay"], entry["routes"]) == (
        True, False, False, False, ["direct", "reader_bridge"])
    assert dispatch.un_numbered(OP) and not dispatch.un_numbered("device.reboot") and not dispatch.un_numbered(None)
    assert dispatch.validate_command({"op": OP, "args": set_args(rig)}, "companion", "caller") == "internal_op"
    assert dispatch.validate_command({"op": OP, "args": set_args(rig)}, "companion", "backend") is None


@pytest.mark.parametrize("caller", ["acc_1", jobs_api.BACKEND])
def test_a_request_for_it_from_any_caller_is_refused_and_creates_nothing(rig, caller):
    rig.authority.allowed = lambda c, d: True  # even a caller with every right
    a = rig.store.create(caller, {"device": DEV, "command": {"op": OP, "args": set_args(rig)}})
    assert a.response["outcome"] == "error" and a.response["error"]["code"] == "invalid"
    assert rig.count("SELECT count(*) FROM jobs_jobs") == 0 and rig.signer.signed == []


def test_the_dispatcher_does_not_number_or_sign_it_either(rig):
    d = jobs_api.Dispatcher(rig.conn, clock=rig.clock, reach=ReachPort(), signer=rig.signer)
    r = d.create(DEV, {"op": OP, "args": set_args(rig)}, by="backend").response
    assert r == {"outcome": "refused", "reason": "un_numbered_op"}
    assert rig.signer.signed == [] and rig.count("SELECT count(*) FROM jobs_requests") == 0
    assert rig.count("SELECT count(*) FROM jobs_device_numbers") == 0
    assert d.create(DEV, {"op": OP, "args": set_args(rig)}).response == {"outcome": "refused", "reason": "internal_op"}


def test_the_manager_signer_never_takes_it(rig):
    """The signer's own refusal (``not_manager_signed``) is tested in test_jobs_signer.py; here: the store never asks."""
    from mecon_core.jobs.signer import ROOT_SIGNED_OPS
    assert OP in ROOT_SIGNED_OPS
    rig.make()
    rig.deliver()
    assert rig.signer.signed == []


# ---- the stored bytes -----------------------------------------------------------------------------------------------------

def test_the_attempt_is_the_federation_request_exactly_with_no_number_and_no_signer_call(rig):
    a = rig.make()
    assert a.response == {"outcome": "created", "job_id": "job_1"}
    want = F.authority_update_request(rig.held, "rq-1")
    v = rig.view()
    assert v["caller"] == jobs_api.BACKEND and v["state"] == "accepted" and v["command"]["op"] == OP
    [att] = v["attempts"]
    assert att["bytes"] == want and att["job_number"] is None and att["request_id"] == "rq-1"
    assert att["dispositions"]["signed"] is not None and att["deliveries"] == 0
    assert json.loads(att["bytes"]) == {"v": 1, "id": "rq-1", "op": OP, "args": json.loads(want)["args"]}
    first = rig.deliver()
    assert first.response == {"outcome": "delivered", "attempt": "att_1", "delivery": 1}
    [h] = first.deliveries
    assert (h["bytes"], h["op"], h["job_number"], h["request_id"], h["kind"]) == (want, OP, None, "rq-1", "attempt")
    assert rig.signer.signed == []
    assert rig.count("SELECT count(*) FROM jobs_device_numbers") == 0
    assert rig.conn.execute("SELECT job_number, bytes FROM jobs_attempts").fetchall() == [(None, want)]


def test_a_redelivery_hands_over_the_same_bytes_and_never_signs_nor_reads_status(rig):
    rig.make()
    first = rig.deliver().deliveries[0]["bytes"]
    for n in range(2, 5):
        rig.clock.t += 61
        again = rig.deliver()
        assert again.response == {"outcome": "redelivered", "attempt": "att_1", "delivery": n}
        assert again.deliveries[0]["bytes"] == first and again.deliveries[0]["job_number"] is None
    rig.clock.t += 1000  # long quiet: another op would read its status now; this one has no job number to read
    r = rig.deliver()
    assert r.response["outcome"] == "redelivered" and [d["kind"] for d in r.deliveries] == ["attempt"]
    assert rig.view()["controls"] == [] and rig.signer.signed == []
    assert rig.count("SELECT count(*) FROM jobs_attempts") == 1


def test_the_numbers_of_numbered_jobs_are_not_used_up_by_it(rig):
    rig.make()
    rig.deliver()
    assert rig.store.create(jobs_api.BACKEND, {"device": DEV, "command": {"op": "device.reboot", "args": {}}}) \
        .response["job_id"] == "job_2"
    rig.store.claim("w1", "job_2")
    h = rig.store.deliver("w1", "job_2").deliveries[0]
    assert h["job_number"] == 1 and h["bytes"] == "signed:rq-2"


def test_it_ends_unknown_at_the_abandon_deadline_never_failed(rig):
    rig.make()
    rig.deliver()
    rig.clock.t += 3600
    rig.store.tick()
    v = rig.view()
    assert (v["state"], v["outcome"]["reason"]) == ("unknown", "abandon_deadline")


def test_a_job_never_delivered_expires_at_its_time_to_live(rig):
    rig.make(ttl_s=60)
    rig.clock.t += 60
    rig.store.tick()
    assert rig.view()["state"] == "expired"


def test_what_is_not_such_a_request_is_refused_and_consumes_nothing(rig):
    good = json.loads(F.authority_update_request(rig.held, "rq-1"))

    def text(**kw):
        return json.dumps({**good, **kw}, separators=(",", ":"))
    for bad in (lambda rid: "not json", lambda rid: text(id="rq-9"), lambda rid: text(op="device.reboot", args={}),
                lambda rid: text(v=2), lambda rid: text(extra=1), lambda rid: text(args=[]), lambda rid: 5,
                lambda rid: json.dumps({"v": 1, "id": rid, "op": "contact.put", "args": {}}),
                lambda rid: text(id=rid, args={"authority_set": "x"})):
        a = rig.store.create_backend_job(DEV, bad)
        assert a.response["outcome"] == "error" and a.response["error"]["code"] == "invalid", a.response
    for device in ("dev_off", "dev_none", 7):
        assert rig.store.create_backend_job(device, rig.request_for()).response["error"]["code"] == "not_found"
    assert rig.store.create_backend_job(DEV, rig.request_for(), ttl_s=0).response["error"]["code"] == "invalid"
    assert rig.count("SELECT count(*) FROM jobs_jobs") == 0 and rig.count("SELECT count(*) FROM jobs_attempts") == 0
    assert rig.conn.execute("SELECT name, value FROM jobs_counters WHERE value > 0 ORDER BY name").fetchall() \
        == [("boot", 1)]  # no id of any kind was counted
    assert rig.make().response == {"outcome": "created", "job_id": "job_1"}  # and the first real one is job_1, rq-1


def test_a_builder_that_raises_leaves_nothing_recorded(rig):
    def boom(rid):
        raise F.AuthorityRefused("device_needs_cable", "test")
    with pytest.raises(F.AuthorityRefused):
        rig.store.create_backend_job(DEV, boom)
    assert rig.count("SELECT count(*) FROM jobs_jobs") == 0
    assert rig.conn.execute("SELECT value FROM jobs_counters WHERE name = 'req'").fetchone()[0] == 0


# ---- the answer ---------------------------------------------------------------------------------------------------------

def test_the_answer_correlates_by_request_id_and_op_and_ends_the_job(rig):
    rig.make()
    rig.deliver()
    assert rig.answer().response == {"outcome": "applied"}
    v = rig.view()
    assert v["state"] == "succeeded" and v["outcome"] == {"reason": "device_final", "device_status": "ok",
                                                          "at": v["outcome"]["at"]}
    assert v["attempts"][0]["dispositions"]["device_answered"]["status"] == "ok"
    assert rig.store.ignored_results() == 0


@pytest.mark.parametrize("change", [
    {"op": "status.get"},                    # the right id, another op: not an answer to this request
    {"op": None},                            # the right id and no op at all
    {"op": "device.reboot"},
    {"job_number": 1},                       # a job number it never had
    {"signed_by": "dev_2"},                  # another device
    {"signed_by": None},
    {"request_id": "rq-2"},                  # another request
    {"state": "applied"},                    # a state its answer cannot have
    {"status": "refused", "error": "replay", "mark": 3},
    {"status": "refused", "error": "Not a code"},
    {"status": "refused", "error": 7},
    {"status": "ok", "error": "storage"},    # a success with an error
])
def test_an_answer_that_does_not_correlate_or_is_not_well_formed_is_ignored_and_counted(rig, change):
    rig.make()
    rig.deliver()
    before = rig.view()
    assert rig.answer(**change).response == {"outcome": "ignored"}
    assert rig.store.ignored_results() == 1
    assert rig.view() == {**before, "attempts": before["attempts"]} and rig.view()["state"] == "dispatched"


def test_the_same_answer_applied_twice_is_recorded_once(rig):
    rig.make()
    rig.deliver()
    assert rig.answer().response == {"outcome": "applied"}
    once = rig.view()
    assert rig.answer().response == {"outcome": "ignored"}
    assert rig.answer(status="refused", error="bad_authority_set").response == {"outcome": "ignored"}
    assert rig.store.ignored_results() == 2
    again = rig.view()
    assert (again["state"], again["outcome"], again["attempts"][0]["dispositions"]) == (
        once["state"], once["outcome"], once["attempts"][0]["dispositions"])


@pytest.mark.parametrize("code", ["bad_authority_set", "untrusted_authority_key", "bad_authority_signature",
                                  "wrong_deployment", "stale_revision", "deployment_record_corrupt",
                                  "enrolled-unsigned"])
def test_a_refusal_of_the_device_ends_the_job_refused_nothing_ran(rig, code):
    rig.make()
    rig.deliver()
    assert rig.answer(status="refused", error=code).response == {"outcome": "applied"}
    v = rig.view()
    assert (v["state"], v["outcome"]["reason"], v["outcome"]["device_status"]) == ("refused", "nothing_ran", "refused")
    assert v["attempts"][0]["dispositions"]["device_answered"]["error"] == code


@pytest.mark.parametrize("routes", [False, True])
def test_a_refusal_after_a_second_delivery_ends_it_unknown(tmp_path, routes):
    """The device applied the first delivery and its answer was lost: it refuses the same rotations the second time."""
    rig = Rig(tmp_path, routes)
    rig.make()
    rig.deliver()
    rig.clock.t += 61
    assert rig.deliver().deliveries
    assert rig.answer(status="refused", error="untrusted_authority_key").response == {"outcome": "applied"}
    v = rig.view()
    assert (v["state"], v["outcome"]["reason"]) == ("unknown", "device_reported_unknown")
    if routes:
        assert rig.conn.execute("SELECT ended FROM jobs_requests").fetchone()[0] == "device_final"


def test_a_handover_the_transport_refused_does_not_count_as_a_delivery(rrig):
    rrig.make()
    rrig.deliver()
    assert rrig.store.handover_refused("job_1", "att_1", 1).response["outcome"] == "settled"
    rrig.clock.t += 61
    assert rrig.deliver().deliveries
    rrig.answer(status="refused", error="untrusted_authority_key")
    assert rrig.view()["state"] == "refused"
    assert rrig.conn.execute("SELECT ended FROM jobs_requests").fetchone()[0] == "nothing_ran"


def test_over_routes_a_refusal_of_the_only_delivery_proves_nothing_ran(rrig):
    rrig.make()
    rrig.deliver()
    rrig.answer(status="refused", error="untrusted_authority_key")
    assert rrig.view()["state"] == "refused"
    assert rrig.conn.execute("SELECT ended FROM jobs_requests").fetchone()[0] == "nothing_ran"


@pytest.mark.parametrize("code", ["storage", "result-expired", "result-too-large", None])
def test_a_failed_answer_proves_neither_way_and_ends_it_unknown(rig, code):
    rig.make()
    rig.deliver()
    assert rig.answer(status="failed", error=code).response == {"outcome": "applied"}
    v = rig.view()
    assert v["state"] == "unknown" and v["attempts"][0]["dispositions"]["device_answered"]["error"] == code


@pytest.mark.parametrize("code", [None, "rate-limited", "marks"])
def test_a_busy_answer_leaves_it_standing_and_a_later_answer_ends_it(rig, code):
    rig.make()
    rig.deliver()
    assert rig.answer(status="busy", error=code).response == {"outcome": "applied"}
    assert rig.view()["state"] == "dispatched"
    rig.clock.t += 61
    assert rig.deliver().deliveries[0]["bytes"] == rig.view()["attempts"][0]["bytes"]  # the identical bytes again
    assert rig.answer().response == {"outcome": "applied"} and rig.view()["state"] == "succeeded"


@pytest.mark.parametrize("code", [None, "rate-limited", "marks", "no-memory"])
def test_every_busy_is_asked_again_over_the_routes_and_by_the_worker_whatever_its_code(rrig, code):
    """The deliverer in service re-sends nothing unanswered (``WORKER_SETTINGS``) and delivers over routes: a ``busy``
    with a code is a plain one there too."""
    rrig.store = jobs_api.JobStore(rrig.conn, clock=rrig.clock, authority=rrig.authority, signer=rrig.signer,
                                   reach=rrig.reach, settings=jobs_api.WORKER_SETTINGS)
    rrig.make()
    first = rrig.deliver().deliveries[0]["bytes"]
    assert rrig.answer(status="busy", error=code).response == {"outcome": "applied"}
    rrig.clock.t += 61
    again = rrig.deliver()
    assert again.response["outcome"] == "redelivered" and again.deliveries[0]["bytes"] == first
    assert rrig.answer().response == {"outcome": "applied"} and rrig.view()["state"] == "succeeded"


def test_a_busy_with_a_code_to_a_numbered_job_is_not_a_plain_one():
    said = {"dispositions": {"device_answered": {"status": "busy", "error": "job-open"}}}
    for number, plain in ((4, False), (None, True)):
        a = {**said, "ended": None, "job_number": number}
        assert (_asked_again(a), RouteTx.closed(a)) == (plain, not plain)


def test_an_answer_to_a_numbered_job_still_needs_its_job_number(rig):
    rig.store.create(jobs_api.BACKEND, {"device": DEV, "command": {"op": "device.reboot", "args": {}}})
    rig.store.claim("w1", "job_1")
    rig.store.deliver("w1", "job_1")
    base = {"signed_by": DEV, "request_id": "rq-1", "status": "ok", "state": "applied"}
    assert rig.store.device_answer({**base, "op": "device.reboot"}).response == {"outcome": "ignored"}  # no number
    assert rig.store.device_answer({**base, "job_number": 2}).response == {"outcome": "ignored"}
    assert rig.store.device_answer({**base, "job_number": 1}).response == {"outcome": "applied"}


# ---- the statements, through the job path -----------------------------------------------------------------------------

def test_eight_statements_go_in_one_request_and_nine_never_do(rig):
    chain_of(rig.fed, 9)  # the Deployment is at epoch 10
    held = F.held_set(rig.fed.c)
    rig.held = held
    eight = F.statements_from(rig.fed.c, 2)
    assert len(eight) == 8
    big = lambda sts: (lambda rid: F.authority_update_request(held, rid, statements=sts, bound=100000))  # noqa: E731
    assert rig.store.create_backend_job(DEV, big(eight)).response == {"outcome": "created", "job_id": "job_1"}
    sent = json.loads(rig.view()["attempts"][0]["bytes"])["args"]
    assert [r["rotation"] for r in sent["rotations"]] == [s["rotation"] for s in eight]
    assert list(sent) == ["rotations", "authority_set", "authority_set_sig"]
    with pytest.raises(F.AuthorityRefused) as e:  # the window of the federation: nine behind needs the cable
        F.statements_from(rig.fed.c, 1)
    assert e.value.code == "device_needs_cable"
    with pytest.raises(F.AuthorityRefused) as e:  # and the request refuses a ninth statement whatever gave it
        rig.store.create_backend_job(DEV, big(eight + eight[:1]))
    assert e.value.code == "device_needs_cable"
    with pytest.raises(F.AuthorityRefused) as e:  # a device ahead of the Deployment, or on another Deployment
        F.statements_from(rig.fed.c, 11)
    assert e.value.code == "device_needs_cable"
    with pytest.raises(F.AuthorityRefused) as e:
        F.statements_from(rig.fed.c, 3, device_deployment_id="ab" * 16)
    assert e.value.code == "foreign_deployment"
    assert rig.count("SELECT count(*) FROM jobs_jobs") == 1  # only the eight-statement job


def test_a_ninth_statement_is_refused_by_the_catalogue_args_as_well(rig):
    args = dict(set_args(rig), rotations=[{"rotation": "{}", "sig": "A" * 86 + "=="}] * 9)
    assert dispatch.validate_command({"op": OP, "args": args}, "companion", "backend") == "invalid_args"
    args["rotations"] = args["rotations"][:8]
    assert dispatch.validate_command({"op": OP, "args": args}, "companion", "backend") is None


# ---- the routes -------------------------------------------------------------------------------------------------------

def routes_of(rig: Rig) -> list[tuple]:
    return rig.conn.execute("SELECT r.job_number, r.owner, r.bytes, d.kind FROM jobs_requests r "
                            "LEFT JOIN jobs_deliveries d ON d.request_seq = r.request_seq").fetchall()


def test_it_goes_direct_when_the_link_is_up_with_its_request_stored_without_a_number(rrig):
    rrig.make()
    want = rrig.view()["attempts"][0]["bytes"]
    a = rrig.deliver()
    assert a.response["outcome"] == "delivered"
    [h] = a.deliveries
    assert h["route"] == {"kind": "direct", "via": None} and h["bytes"] == want and h["job_number"] is None
    assert routes_of(rrig) == [(None, "attempt", want, "direct")]
    assert rrig.signer.signed == []


def test_it_goes_over_a_reader_bridge_when_the_link_is_down_and_a_reader_holds_the_device(rrig):
    rrig.reach.online = False
    rrig.reach.reader = {"session": "rdr_1", "account": "acc_1", "link_node_key": "nk_dev_1", "online": True}
    rrig.make()
    [h] = rrig.deliver().deliveries
    assert h["route"] == {"kind": "reader_bridge", "via": None} and h["job_number"] is None


def test_it_is_never_sent_over_lora_relay_even_with_an_eligible_gateway(rrig):
    rrig.reach.online = False
    rrig.reach.gateway = True
    rrig.make()
    a = rrig.deliver()
    assert a.deliveries == [] and a.response == {"outcome": "waiting", "reason": "no_route"}
    assert rrig.count("SELECT count(*) FROM jobs_deliveries") == 0 and rrig.view()["attempts"][0]["deliveries"] == 0
    rrig.clock.t += 60  # the link comes up within its time to live: now it goes
    rrig.reach.online = True
    assert rrig.deliver().deliveries[0]["route"]["kind"] == "direct"


def test_over_routes_the_answer_correlates_by_op_and_the_duplicate_is_recorded_once(rrig):
    rrig.make()
    rrig.deliver()
    assert rrig.answer(op="status.get", state="accepted").response == {"outcome": "ignored"}
    assert rrig.answer().response == {"outcome": "applied"}
    row = rrig.conn.execute("SELECT ended, dispositions FROM jobs_requests").fetchone()
    assert row[0] == "device_final" and json.loads(row[1])["device_answered"]["status"] == "ok"
    rrig.clock.t += 5  # a second recording would carry the later time
    assert rrig.answer().response == {"outcome": "ignored"}
    assert rrig.conn.execute("SELECT dispositions FROM jobs_requests").fetchone()[0] == row[1]  # not recorded twice
    assert rrig.view()["state"] == "succeeded"


# ---- migration step 5 -------------------------------------------------------------------------------------------------

def fresh(tmp_path, upto: int = 5):
    path = str(tmp_path / "m.sqlite3")
    c = connect(path)
    M.ensure_framework(c)
    M.up(c, jobs_api.MODULE, to=upto)
    return path, c


JOB = ("INSERT INTO jobs_jobs (seq, caller, device, command, request_body, state, created_at, updated_at, expires_at) "
       "VALUES (?, 'backend', 'd', ?, '{}', 'accepted', 0, 0, 100)")
ATT = ("INSERT INTO jobs_attempts (seq, job_seq, device, request_seq, job_number, bytes, dispositions, signed_at) "
       "VALUES (?, ?, 'd', ?, ?, 'x', '{}', 0)")
REQ = ("INSERT INTO jobs_requests (request_seq, device, command, job_number, plain_read, owner, dispositions) "
       "VALUES (?, 'd', ?, ?, 0, 'dispatch', '{}')")
UPD = json.dumps({"op": OP, "args": {}})
REB = json.dumps({"op": "device.reboot", "args": {}})


def test_step_5_lets_only_the_unnumbered_op_have_no_number(tmp_path):
    path, c = fresh(tmp_path, upto=5)
    other = connect(path)  # a connection opened before the step, used below
    with transaction(c):
        c.execute(JOB, (1, UPD))
        c.execute(JOB, (2, REB))
    with transaction(c):
        c.execute(ATT, (1, 1, 1, None))      # the un-numbered op, no number
        c.execute(ATT, (2, 2, 2, 1))         # a numbered op, its number
        c.execute(REQ, (11, UPD, None))
        c.execute(REQ, (12, REB, 7))
    for sql, args in ((ATT, (3, 1, 3, 5)),     # the un-numbered op never has one
                      (ATT, (4, 2, 4, None)),  # a numbered op always does
                      (REQ, (13, UPD, 5)), (REQ, (14, REB, None))):
        with pytest.raises(sqlite3.IntegrityError, match="jobs_job_number_and_op"):
            with transaction(c):
                c.execute(sql, args)
    for sql, args in ((ATT, (5, 2, 5, 0)), (ATT, (6, 2, 6, 4294967296)), (REQ, (15, REB, 0))):
        with pytest.raises(sqlite3.IntegrityError):  # the range of a number is as before
            with transaction(c):
                c.execute(sql, args)
    with pytest.raises(sqlite3.IntegrityError):  # the attempt's own rules still hold
        with transaction(c):
            c.execute("UPDATE jobs_attempts SET bytes = 'other' WHERE seq = 1")
    assert other.execute("SELECT count(*) FROM jobs_attempts WHERE job_number IS NULL").fetchone()[0] == 1
    with transaction(other):  # a connection opened before the step sees the rebuilt tables too
        other.execute(JOB, (3, UPD))
        other.execute(ATT, (7, 3, 7, None))
    assert c.execute("PRAGMA integrity_check").fetchall() == [("ok",)] and c.execute("PRAGMA foreign_key_check").fetchall() == []
    other.close()
    c.close()


def test_step_5_down_is_refused_while_a_request_has_no_number(tmp_path):
    path, c = fresh(tmp_path, upto=5)
    with transaction(c):
        c.execute(JOB, (1, UPD))
        c.execute(JOB, (2, REB))
        c.execute(ATT, (1, 1, 1, None))
        c.execute(ATT, (2, 2, 2, 1))
    with pytest.raises(sqlite3.IntegrityError):
        M.down(c, jobs_api.MODULE, 4)
    assert M.current(c, "jobs") == 5 and c.execute("SELECT count(*) FROM jobs_attempts").fetchone()[0] == 2
    assert c.execute("SELECT count(*) FROM sqlite_schema WHERE name LIKE 'jobs_%number_fits%'").fetchone()[0] == 2
    c.close()


def test_step_5_down_restores_step_4_and_up_again_keeps_every_row(tmp_path):
    path, e = fresh(tmp_path, upto=5)
    with transaction(e):
        e.execute(JOB, (1, REB))
        e.execute(ATT, (1, 1, 1, 3))
        e.execute(REQ, (1, REB, 4))
    assert M.down(e, jobs_api.MODULE, 4) == [5]
    assert e.execute("SELECT job_number FROM jobs_attempts").fetchall() == [(3,)]  # the rows are as they were
    assert e.execute("SELECT count(*) FROM sqlite_schema WHERE name LIKE 'jobs_%number_fits%'").fetchone()[0] == 0
    for sql, args in ((ATT, (2, 1, 2, None)), (REQ, (2, UPD, None))):
        with pytest.raises(sqlite3.IntegrityError, match="NOT NULL"):
            with transaction(e):
                e.execute(sql, args)
    assert M.up(e, jobs_api.MODULE, to=5) == [5]
    assert e.execute("SELECT job_number FROM jobs_attempts").fetchall() == [(3,)]
    assert e.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    assert M.down(e, jobs_api.MODULE, 0) == [5, 4, 3, 2, 1]
    e.close()


def test_a_database_at_step_4_takes_step_5_and_the_head(tmp_path):
    assert len(jobs_api.MODULE.steps) == 10
    path, c = fresh(tmp_path, upto=4)
    with transaction(c):
        c.execute(JOB, (1, REB))
        c.execute(ATT, (1, 1, 1, 9))
    assert M.up(c, jobs_api.MODULE) == [5, 6, 7, 8, 9, 10]
    assert c.execute("SELECT job_number FROM jobs_attempts").fetchall() == [(9,)]
    c.close()


def snapshot(c: sqlite3.Connection) -> dict:
    tables = [r[0] for r in c.execute("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'jobs_%' "
                                      "ORDER BY name")]
    return {t: c.execute(f"SELECT * FROM {t} ORDER BY 1, 2").fetchall() for t in tables}


def test_a_populated_database_keeps_every_row_and_key_through_step_5_down_and_up(rrig):
    """The rebuild of step 5 on a store that numbered jobs ran in (attempts, requests, deliveries, a status read):
    every row of every jobs table is the same at step 4 and at the head again, and no foreign key breaks."""
    r = rrig
    for i in range(3):
        assert r.store.create(jobs_api.BACKEND, {"device": DEV, "command": {"op": "device.reboot", "args": {}}}) \
            .response["outcome"] == "created"
    for job in ("job_1", "job_2", "job_3"):
        r.store.claim("w1", job)
        r.store.deliver("w1", job)
    r.store.device_answer({"signed_by": DEV, "request_id": "rq-1", "job_number": 1, "status": "ok", "state": "done"})
    r.clock.t += 1000  # quiet long enough for a status read of the unanswered ones
    for job in ("job_2", "job_3"):
        r.store.claim("w1", job)
        r.store.deliver("w1", job)
    before = snapshot(r.conn)
    for t in ("jobs_jobs", "jobs_attempts", "jobs_requests", "jobs_deliveries"):
        assert before[t], t
    assert M.down(r.conn, jobs_api.MODULE, 4) == [10, 9, 8, 7, 6, 5]
    later = ("jobs_handovers", "jobs_relays", "jobs_reboots", "jobs_hellos")  # the tables of steps 7 to 9
    assert snapshot(r.conn) == {t: rows for t, rows in before.items() if t not in later}
    assert r.conn.execute("PRAGMA foreign_key_check").fetchall() == []
    assert M.up(r.conn, jobs_api.MODULE) == [5, 6, 7, 8, 9, 10]
    assert snapshot(r.conn) == {**before, **{t: [] for t in later}}
    assert r.conn.execute("PRAGMA foreign_key_check").fetchall() == []
    assert r.conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    assert r.conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    assert r.conn.execute("PRAGMA legacy_alter_table").fetchone()[0] == 0
    names = {n for (n,) in r.conn.execute("SELECT name FROM sqlite_schema WHERE type IN ('index', 'trigger')")}
    assert {"jobs_attempts_job", "jobs_attempt_is_fixed", "jobs_attempt_numbers_increase", "jobs_one_new_attempt",
            "jobs_request_is_fixed", "jobs_request_numbers_increase", "jobs_attempt_number_fits_its_op",
            "jobs_request_number_fits_its_op"} <= names
    assert not any("rebuilt" in n for n in names | {t for t in snapshot(r.conn)})
    # the store goes on working on the rebuilt tables, numbered and un-numbered alike
    assert r.make().response["outcome"] == "created"


def schema_rows(c: sqlite3.Connection) -> dict:
    return {r[1]: r for r in c.execute("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name LIKE 'jobs_%' "
                                       "OR tbl_name LIKE 'jobs_%' ORDER BY name")}


def test_step_5_changes_only_the_two_table_texts_and_adds_its_two_triggers(tmp_path):
    """Every jobs index, trigger and table other than the two rebuilt tables reads exactly as steps 1 to 4 wrote it,
    after step 5 and after going down again: a trigger made again with drifted text fails here."""
    path, c = fresh(tmp_path, upto=4)
    at4 = schema_rows(c)
    assert not any("AUTOINCREMENT" in (r[3] or "").upper() for r in at4.values())  # no sqlite_sequence to carry
    assert M.up(c, jobs_api.MODULE, to=5) == [5]
    at5 = schema_rows(c)
    changed = {n for n in at4 if at4[n] != at5.get(n)}
    assert changed == {"jobs_attempts", "jobs_requests"}
    assert set(at5) - set(at4) == {"jobs_attempt_number_fits_its_op", "jobs_request_number_fits_its_op"}
    assert M.down(c, jobs_api.MODULE, 4) == [5]
    back = schema_rows(c)
    assert set(back) == set(at4)
    for n, row in back.items():
        if n in ("jobs_attempts", "jobs_requests"):  # the rename stores the table's name quoted; nothing else differs
            row = row[:3] + (row[3].replace(f'CREATE TABLE "{n}" (', f"CREATE TABLE {n} (", 1),)
        assert row == at4[n], n
    c.close()


# ---- migration step 10 -----------------------------------------------------------------------------------------------

GET = json.dumps({"op": "deployment.get", "args": {}})


def test_step_10_is_the_head_and_lets_the_read_of_the_record_have_no_number_too(tmp_path):
    assert len(jobs_api.MODULE.steps) == 10
    path, c = fresh(tmp_path, upto=9)
    with transaction(c):
        c.execute(JOB, (1, GET))
    with pytest.raises(sqlite3.IntegrityError, match="jobs_job_number_and_op"):  # step 9 does not know the op
        with transaction(c):
            c.execute(ATT, (1, 1, 1, None))
    assert M.up(c, jobs_api.MODULE) == [10]
    with transaction(c):
        c.execute(JOB, (2, UPD))
        c.execute(JOB, (3, REB))
        c.execute(ATT, (1, 1, 1, None))
        c.execute(ATT, (2, 2, 2, None))
        c.execute(ATT, (3, 3, 3, 1))
        c.execute(REQ, (11, GET, None))
        c.execute(REQ, (12, UPD, None))
    for sql, args in ((ATT, (4, 1, 4, 5)), (ATT, (5, 3, 5, None)), (REQ, (13, GET, 5)), (REQ, (14, REB, None))):
        with pytest.raises(sqlite3.IntegrityError, match="jobs_job_number_and_op"):
            with transaction(c):
                c.execute(sql, args)
    c.close()


def test_step_10_goes_down_to_the_triggers_of_step_9_but_not_while_a_read_is_open(tmp_path):
    path, c = fresh(tmp_path, upto=9)
    at9 = schema_rows(c)
    assert M.up(c, jobs_api.MODULE) == [10]
    with transaction(c):
        c.execute(JOB, (1, GET))
        c.execute(ATT, (1, 1, 1, None))
    with pytest.raises(sqlite3.IntegrityError):
        M.down(c, jobs_api.MODULE, 9)
    assert M.current(c, "jobs") == 10
    with transaction(c):
        c.execute("DELETE FROM jobs_attempts")
        c.execute("DELETE FROM jobs_jobs")
    assert M.down(c, jobs_api.MODULE, 9) == [10]
    assert schema_rows(c) == at9
    c.close()
