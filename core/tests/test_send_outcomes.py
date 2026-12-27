"""A send's outcome from its job (reader-core "Sends", contracts/job-lifecycle/v1 and device-dispatch/v1): the device's
answers and the job's end move the attempt, an attempt that went out is one history message, and nothing is ever sent
again. The job store is driven as the broker worker drives it, with a stand-in signer."""
from __future__ import annotations

import pytest

from devices_helpers import assign, tx, unassign
from mecon_core.app import build_broker
from mecon_core.jobs.device_ports import DeviceAuthority
from mecon_core.jobs.store import JobStore
from mecon_core.messaging import api as messaging_api
from test_sends import w  # noqa: F401  (the world fixture)


class Signer:
    def sign(self, device, request_id, job_number, command) -> str:
        return f"signed {device} {request_id} {job_number}"


class Run:
    """One send and the job store that delivers its job."""

    def __init__(self, world, n: str = "1", **kw) -> None:
        self.w, self.now = world, world.now
        r = world.send("alice", n, **kw)
        assert r.status_code == 201, r.text
        self.id = r.json()["id"]
        clock = lambda: self.now  # noqa: E731
        self.store = JobStore(world.c, clock=clock, authority=DeviceAuthority(world.c, clock), signer=Signer(),
                              observer=messaging_api.job_changed)
        seq = world.c.execute("SELECT seq FROM jobs_jobs WHERE idempotency_key = ?", (self.id,)).fetchone()[0]
        self.job = f"job_{seq}"
        self.handover = None

    def deliver(self) -> "Run":
        self.store.claim("worker", self.job)
        a = self.store.deliver("worker", self.job)
        [self.handover] = a.deliveries
        return self

    def answer(self, state: str | None = None, *, status: str = "ok", event: bool = False, **extra):
        r = {"signed_by": self.w.dev["a"], "request_id": self.handover["request_id"],
             "job_number": self.handover["job_number"], "status": status, **extra,
             **({} if state is None else {"state": state})}
        out = (self.store.device_event if event else self.store.device_answer)(r).response
        assert out == {"outcome": "applied"}, out
        return self.attempt()

    def later(self, seconds: int):
        self.now += seconds
        self.store.tick()
        return self.attempt()

    def attempt(self) -> dict:
        return self.w.get("alice", self.id).json()

    def state(self) -> str:
        return self.w.c.execute("SELECT state FROM jobs_jobs WHERE idempotency_key = ?", (self.id,)).fetchone()[0]


def listed(world) -> list[tuple]:
    return world.c.execute("SELECT direction, source_path, text, attempt_id FROM messaging_messages").fetchall()


def status(a: dict) -> tuple:
    e = a["status_evidence"]
    return a["status"], e["transmissions"], e["first_transmitted_at"] is not None, e["acked_at"] is not None


def nothing_is_sent_again(run: Run) -> None:
    """The job is over: one job, nothing more to claim or deliver, however long it waits."""
    run.later(100_000)
    assert run.store.claim("worker", run.job).response == {"outcome": "not_claimable"}
    assert run.store.deliver("worker", run.job).deliveries == []
    assert run.w.c.execute("SELECT count(*) FROM jobs_jobs").fetchone()[0] == 1
    assert run.w.recorded()[0] == 1


def test_a_contact_send_goes_from_held_to_transmitted_to_acked_and_is_one_message(w):  # noqa: F811
    run = Run(w).deliver()
    assert status(run.answer("queued")) == ("queued", 0, False, False)
    assert status(run.answer("duty-held", event=True)) == ("duty_held", 0, False, False)
    assert listed(w) == []
    assert status(run.answer("transmitted", event=True)) == ("transmitted", 1, True, False)
    assert listed(w) == [("outbound", "backend", "hello", run.id)]
    assert status(run.answer("transmitted", event=True, rf_count=2)) == ("transmitted", 3, True, False)
    assert status(run.answer("acked", event=True)) == ("acked", 3, True, True)
    assert listed(w) == [("outbound", "backend", "hello", run.id)] and run.state() == "succeeded"
    nothing_is_sent_again(run)
    [c] = w.rig.post("/reader/conversations/list", {"caller": w.ref["alice"]}).json()["items"]
    [m] = w.rig.post("/reader/messages/list", {"caller": w.ref["alice"], "conversation_id": c["id"]}).json()["items"]
    assert (c["title"], m["attempt_id"], m["observed_at"]) == (
        "bob", run.id, run.attempt()["status_evidence"]["first_transmitted_at"])


def test_an_ack_with_no_transmission_report_is_acked_and_listed(w):  # noqa: F811
    run = Run(w).deliver()
    assert status(run.answer("acked")) == ("acked", 1, True, True)
    assert listed(w) == [("outbound", "backend", "hello", run.id)]


def test_a_channel_send_ends_transmitted(w):  # noqa: F811
    run = Run(w, kind="channel", target="public").deliver()
    assert status(run.answer("transmitted")) == ("transmitted", 1, True, False) and run.state() == "succeeded"
    assert listed(w) == [("outbound", "backend", "hello", run.id)] and w.recorded()[2] == 1
    nothing_is_sent_again(run)


ENDS = {
    "the device ran it and it failed": (dict(status="failed"), "failed"),
    "the device refused it": (dict(status="refused"), "failed"),
    "another job was open": (dict(status="busy", error="job-open"), "failed"),
    "the device lost the job": (dict(status="failed", error="unknown-job"), "unknown"),
    "the device does not know": (dict(state="unknown"), "unknown"),
}


@pytest.mark.parametrize("name", ENDS)
def test_an_uncertain_or_failed_send_adds_no_message_and_is_never_sent_again(w, name):  # noqa: F811
    answer, expected = ENDS[name]
    run = Run(w).deliver()
    assert status(run.answer(**answer)) == (expected, 0, False, False)
    assert listed(w) == []
    nothing_is_sent_again(run)


def test_a_time_out_waits_for_a_late_ack(w):  # noqa: F811
    run = Run(w).deliver()
    assert status(run.answer("timed-out")) == ("timed_out", 0, False, False)
    assert listed(w) == []
    assert status(run.answer("acked", event=True)) == ("acked", 1, True, True)


def test_a_time_out_that_nothing_follows_stays_timed_out(w):  # noqa: F811
    run = Run(w).deliver()
    run.answer("timed-out")
    assert run.later(3600)["status"] == "timed_out" and run.state() == "unknown"
    assert listed(w) == []
    nothing_is_sent_again(run)


@pytest.mark.parametrize("state", [None, "queued", "duty-held"])
def test_a_delivered_send_that_nothing_settles_ends_unknown(w, state):  # noqa: F811
    run = Run(w).deliver()
    if state is not None:
        run.answer(state)
    assert run.later(3599)["status"] != "unknown"
    assert run.later(1)["status"] == "unknown" and run.state() == "unknown"
    assert listed(w) == []
    nothing_is_sent_again(run)


def test_a_transmitted_send_without_an_ack_stays_transmitted(w):  # noqa: F811
    run = Run(w).deliver()
    run.answer("transmitted")
    assert run.later(3600)["status"] == "transmitted" and run.state() == "unknown"
    assert len(listed(w)) == 1


def test_a_send_that_expired_before_it_was_delivered_is_unknown(w):  # noqa: F811
    run = Run(w)
    assert run.later(599)["status"] == "queued"
    assert run.later(1)["status"] == "unknown" and run.state() == "expired"
    assert listed(w) == []
    nothing_is_sent_again(run)


def test_a_send_refused_for_lost_authority_failed_before_it_was_sent(w):  # noqa: F811
    run = Run(w)
    unassign(w.c, w.dev["a"], w.now)
    run.store.claim("worker", run.job)
    assert run.store.deliver("worker", run.job).deliveries == []
    assert w.c.execute("SELECT status FROM messaging_send_attempts").fetchone() == ("failed",)


def test_a_device_given_to_another_gets_no_message_of_the_former_holders_send(w):  # noqa: F811
    run = Run(w).deliver()
    unassign(w.c, w.dev["a"], w.now)
    assign(w.c, w.dev["a"], w.id["bram"], w.now)
    run.store.device_answer({"signed_by": w.dev["a"], "request_id": run.handover["request_id"],
                             "job_number": run.handover["job_number"], "status": "ok", "state": "transmitted"})
    assert w.c.execute("SELECT status FROM messaging_send_attempts").fetchone() == ("transmitted",)
    assert listed(w) == []


def test_a_job_that_is_not_the_attempts_own_moves_nothing(w):  # noqa: F811
    attempt_id = w.send().json()["id"]
    from mecon_core.jobs.api import JobProgress

    def report(caller, key, op="message.send"):
        tx(w.c, messaging_api.job_changed, JobProgress(caller, key, op, "failed", "device_final", None, 0, None,
                                                       None, w.now))
        return w.get("alice", attempt_id).json()["status"]
    assert report(w.id["bram"], attempt_id) == "queued"
    assert report(w.id["alice"], "another-key") == "queued"
    assert report(w.id["alice"], attempt_id, op="packet.transmit") == "queued"
    assert report(w.id["alice"], attempt_id) == "failed"


def test_the_running_brokers_worker_reports_outcomes(w, tmp_path):  # noqa: F811
    from test_jobs_broker import broker_cfg, envelopes
    core = w.rig.core
    cfg, core.cfg = core.cfg, type(core.cfg)(**{**core.cfg.__dict__, "broker": broker_cfg(tmp_path)})
    try:
        service = build_broker(core, envelopes(), link=lambda url, cfg, transport: None)
        assert service.observer is messaging_api.job_changed
    finally:
        core.cfg = cfg
