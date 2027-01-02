"""A reboot is confirmed only by the device's return (``jobs.returns``, contracts/device-management/v1 ``dm-reboot``): a
signed answer to a ``hello`` the core asked for after the device's acknowledgement, with a higher boot counter than the
one it acknowledged under, over the broker or a hold. The real store, worker and both transports; the contract's own
cases are replayed in ``test_devices_enrolment_cases.py``."""
from __future__ import annotations

import json
import logging
import sqlite3

import pytest

from broker_world import REBOOT, TestOnlyEnvelopes
from mecon_core.devices import api as devices_api
from mecon_core.jobs import returns
from mecon_core.jobs.signer import SignerRefused
from test_jobs_hold_delivery import HW

FIRST, EVERY = 15, 30


class RW(HW):
    """The device is on the broker ``cloud`` or held by an agent; ``say`` is what it signs, over that link."""
    link = "broker"
    agent_: object = None

    def on(self, link: str) -> "RW":
        self.link = link
        if link == "hold":
            self.agent_ = self.agent()
        else:
            self.devices[self.dev].connect("cloud")
        return self

    def reboot(self) -> str:
        job = self.job(REBOOT)
        self.write(lambda c: returns.expect(c, int(job.split("_")[1])))
        return job

    def requests(self) -> list[dict]:
        raw = [r["wire"] for r in self.agent_.requests()] if self.link == "hold" else [r["payload"] for r in self.reqs()]
        return [json.loads(r) for r in raw]

    def hellos(self) -> list[dict]:
        return [r for r in self.requests() if r["command"]["op"] == "hello"]

    def say(self, *, by: str | None = None, **result) -> None:
        if self.link == "hold":
            self.agent_.answer({"status": "ok", **result})
        else:
            env = TestOnlyEnvelopes.answer(by or self.dev, {"status": "ok", **result})
            self.transport.message("cloud", f"mecon/{self.env.ids[by or self.dev]}/resp", env, False)

    def ack(self, job: str, boot: object = 4, state: str = "accepted") -> None:
        self.worker.step()
        self.say(**self.result(job, state=state, **({} if boot is None else {"boot": boot})))

    def hello(self, boot: object, *, id: str | None = None, **kw) -> None:
        named = {} if boot is None else {"boot": boot}
        self.say(request_id=id or self.hellos()[-1]["id"], job_number=None, hello=True, **named, **kw)

    def ask(self, s: int = FIRST) -> None:
        """A round ``s`` seconds on, in which the device is asked, and its link is still there."""
        self.later(s)
        n = len(self.hellos())
        self.worker.step()
        assert len(self.hellos()) == n + 1

    def state(self, job: str) -> str:
        return self.view(job)["state"]

    def ignored(self) -> int:
        return self.write(lambda c: self.store.ignored_results())

    def revision(self) -> int:
        return self.write(lambda c: devices_api.device_revision(c, self.dev))


@pytest.fixture
def world(tmp_path):
    w = RW(str(tmp_path / "core.sqlite3"))
    yield w
    w.conn.close()


@pytest.fixture(params=["broker", "hold"])
def w(world, request):
    return world.on(request.param)


@pytest.fixture
def b(world):
    return world.on("broker")


def test_a_reboot_succeeds_once_the_device_answers_a_hello_from_a_later_start(w):
    job, rev = w.reboot(), w.revision()
    w.ack(job)
    assert w.state(job) == "running"
    w.later(FIRST - 1)
    w.worker.step()
    assert w.hellos() == []
    w.ask(1)
    ask = w.hellos()[0]
    assert (ask["command"], ask["job_number"], ask["device"]) == ({"op": "hello", "args": {}}, None, w.dev)
    assert w.state(job) == "running" and w.revision() == rev
    w.hello(5)
    v = w.view(job)
    assert v["state"] == "succeeded" and v["outcome"]["reason"] == "device_final"
    assert v["outcome"]["device_status"] == "hello" and w.revision() == rev + 1
    w.rounds(70)
    assert len(w.requests()) == 2  # the reboot and one hello, nothing after


@pytest.mark.parametrize("boot", [4, 3, 0, None, True, "5", 5.0])
def test_a_hello_without_a_higher_boot_counter_confirms_nothing(w, boot):
    job = w.reboot()
    w.ack(job)
    w.ask()
    before, rev = w.ignored(), w.revision()
    w.hello(boot)
    assert w.state(job) == "running" and w.ignored() == before + 1 and w.revision() == rev
    assert w.conn.execute("SELECT no_evidence, boot_after FROM jobs_reboots").fetchall() == [(1, None)]
    w.ask(EVERY)  # and it is asked again
    w.hello(5)
    assert w.state(job) == "succeeded"


def test_each_hello_is_a_new_request_every_thirty_seconds_and_a_device_never_seen_again_ends_unknown(w):
    job, start = w.reboot(), w.clock.t
    w.ack(job)
    w.ask()
    w.later(EVERY - 1)
    w.worker.step()
    assert len(w.hellos()) == 1
    w.ask(1)
    while w.clock.t < start + 3599:
        w.later(1)
        if w.link == "broker" and w.clock.t % 300 == 0:
            w.devices[w.dev].status()
        w.worker.step()
    ids = [h["id"] for h in w.hellos()]
    assert len(ids) == len(set(ids)) == (3599 - FIRST) // EVERY + 1 and w.state(job) == "running"
    assert len([r for r in w.requests() if r["command"]["op"] == "device.reboot"]) == 1
    w.later(1)
    w.worker.step()
    assert w.view(job)["outcome"]["reason"] == "abandon_deadline" and w.state(job) == "unknown"
    w.hello(9)  # too late: a job that ended never changes
    assert w.state(job) == "unknown"


def test_a_hello_before_the_acknowledgement_leaves_the_job_as_it_was(w):
    job = w.reboot()
    w.worker.step()
    w.later(FIRST)
    w.worker.step()
    assert w.hellos() == [] and w.state(job) == "dispatched"
    w.hello(9, id=w.view(job)["attempts"][0]["request_id"])  # one named after the reboot's own request is no answer to a hello
    w.hello(9, id="rq-99")
    w.hello(9, id="x")
    assert w.state(job) == "dispatched"


def test_a_result_is_not_a_return_and_the_first_answer_is_the_acknowledgement(w):
    job = w.reboot()
    w.ack(job, state="applied")
    assert w.state(job) == "running"
    w.say(**w.result(job, state="confirmed", boot=8))  # a later start's counter in it neither ends the job nor moves its baseline
    assert w.state(job) == "running"
    assert w.conn.execute("SELECT boot_before FROM jobs_reboots").fetchone() == (4,)


def test_a_reboot_the_device_refused_or_failed_ends_as_any_job(w):
    job = w.reboot()
    w.worker.step()
    w.say(**{**w.result(job), "status": "refused"})
    assert w.state(job) == "refused" and w.view(job)["outcome"]["reason"] == "nothing_ran"


@pytest.mark.parametrize("boot", [None, True, -1, "4"])
def test_an_acknowledgement_without_a_boot_counter_is_never_confirmed_and_nothing_is_asked(b, boot):
    job = b.reboot()
    b.ack(job, boot=boot)
    b.rounds(5)
    assert b.hellos() == [] and b.state(job) == "running"
    b.rounds(60)
    assert b.state(job) == "unknown"


def test_only_the_jobs_own_device_answers_its_hello(b):
    job, other = b.reboot(), b.rpt
    b.ack(job)
    b.ask()
    b.say(by=other, request_id=b.hellos()[-1]["id"], job_number=None, hello=True, boot=9)
    assert b.state(job) == "running"
    b.hello(5)
    assert b.state(job) == "succeeded"


def test_an_agents_own_unsigned_hello_confirms_nothing(world):
    w = world.on("hold")
    job = w.reboot()
    w.ack(job)
    assert w.agent_.upload({"type": "iface_hello", "hello": {"epoch": 99}})["outcome"] == "recorded"
    assert w.state(job) == "running"


def test_a_device_that_is_away_is_asked_when_a_transport_reaches_it_and_over_that_one(b):
    job = b.reboot()
    b.ack(job)
    b.devices[b.dev].vanish()
    b.rounds(5)
    assert b.hellos() == []
    b.on("hold")  # it comes back held by an agent: the hello is a request of its own, so it goes where the device is
    b.worker.step()
    assert len(b.hellos()) == 1
    b.hello(5)
    assert b.state(job) == "succeeded"


def test_nothing_is_asked_of_a_device_that_was_revoked(w):
    job = w.reboot()
    w.ack(job)
    w.write(lambda c: c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (w.dev,)))
    w.rounds(5)
    assert w.hellos() == []
    w.write(lambda c: c.execute("UPDATE devices_devices SET lifecycle = 'active' WHERE device_id = ?", (w.dev,)))
    w.rounds(5)
    assert w.hellos() == [] and w.state(job) == "running"  # halted for good, as a delivery is


def test_the_right_is_asked_again_at_the_hello_itself(b):
    """The right ended after this round's deliveries were looked at: the request is still not signed, for good."""
    job = b.reboot()
    b.ack(job)
    b.later(FIRST)
    signed = len(b.env.signed)
    b.write(lambda c: c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (b.dev,)))
    assert b.write(lambda c: b.store.ask_hello(job)).response == {"outcome": "halted"}
    b.write(lambda c: c.execute("UPDATE devices_devices SET lifecycle = 'active' WHERE device_id = ?", (b.dev,)))
    assert b.write(lambda c: b.store.hellos_due()) == []
    assert b.write(lambda c: b.store.ask_hello(job)).response == {"outcome": "idle"}
    assert len(b.env.signed) == signed


def test_what_was_acknowledged_and_asked_outlives_a_restart(b):
    job = b.reboot()
    b.ack(job)
    b.ask()
    b.boot()
    b.hello(5)
    assert b.state(job) == "succeeded"


def test_a_hello_the_signer_refuses_is_logged_and_tried_at_the_next_time(b, caplog):
    job, real = b.reboot(), b.env.sign
    b.ack(job)

    def refuse(device, *a):
        raise SignerRefused("unknown_device", device)
    b.env.sign = refuse
    b.later(FIRST)
    with caplog.at_level(logging.WARNING, "mecon_core.jobs.worker"):
        assert b.worker.step() == [] and b.worker.step() == []
    assert [r.message for r in caplog.records] == [f"job {job}: its hello request was not signed: unknown_device"]
    b.env.sign = real
    b.ask(EVERY)
    b.hello(5)
    assert b.state(job) == "succeeded"


def test_the_schema_lets_a_reboot_succeed_only_by_its_return(b):
    job = b.reboot()
    b.ack(job)
    b.ask()
    for sql, why in (
            ("UPDATE jobs_jobs SET state = 'succeeded', outcome_reason = 'device_final', outcome_at = 1",
             "jobs_reboot_not_returned"),
            ("UPDATE jobs_reboots SET boot_before = 1", "jobs_reboot_baseline_is_fixed"),
            ("UPDATE jobs_reboots SET boot_after = 4", "CHECK constraint failed"),
            ("UPDATE jobs_hellos SET job_seq = 2", "jobs_hello_is_fixed")):
        with pytest.raises(sqlite3.IntegrityError, match=why):
            b.write(lambda c, q=sql: c.execute(q))
