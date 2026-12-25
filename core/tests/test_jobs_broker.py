"""The jobs module's broker transport for the ``direct`` route (contracts/broker/v1, the Backend role and "A Backend on
more than one broker"; contracts/device-dispatch/v1 and job-lifecycle/v1), in process: fake brokers with the contract's
ACL, retained and will semantics, the real job store and devices module on SQLite, an injected clock, no sockets.

Covered: the stored bytes published as they are (QoS 0, never retained, on one broker); acceptance recorded only from
the broker and never as a device answer; a ``resp`` applied and ending the job; a retained online that is not a
sighting; two brokers with a stale offline; presence going stale after 600 s; a disconnect with no automatic resend;
the one explicit retry after a plain ``busy``; a handover the transport refused before anything was transmitted (the job
stays deliverable, the identical bytes go out later, never after an acceptance, an answer or a publish lost in flight,
and a cancel then ends it at once); an event stream with duplicates; per-device subscriptions; the service
refusing to start without envelopes; and the broker worker off without ``[broker]``.
"""
from __future__ import annotations

import json
import logging
import sqlite3
import threading

import pytest
from starlette.testclient import TestClient

from broker_world import BACKEND_CREDENTIAL, REBOOT, FakeLink, TestOnlyEnvelopes, World
from helpers import make_cfg
from mecon_core.app import build_broker, create_app
from mecon_core.config import BrokerConfig, BrokerUrl
from mecon_core.devices import api as devices_api
from mecon_core.errors import StartRefused
from mecon_core.jobs import api as jobs_api
from mecon_core.jobs.service import NO_ENVELOPES
from mecon_core.service import Core


@pytest.fixture
def w(tmp_path):
    world = World(str(tmp_path / "core.sqlite3"))
    world.attach()
    yield world
    world.conn.close()


def presence(w: World, dev: str) -> dict | None:
    return w.write(lambda c: devices_api.presence(c, dev, w.clock.t))


def online_on(w: World, broker: str, dev: str | None = None) -> None:
    d = w.devices[dev or w.dev]
    d.connect(broker)


# -- publishing --------------------------------------------------------------------------------------------------------

def test_the_stored_bytes_go_out_once_qos_0_not_retained_on_one_broker(w):
    online_on(w, "cloud")
    job = w.job()
    out = w.worker.step()
    assert out == [{"outcome": "published", "broker": "cloud"}]
    att = w.view(job)["attempts"][0]
    [m] = w.reqs()
    assert m["topic"] == f"mecon/{w.env.ids[w.dev]}/req"
    assert m["payload"] == att["bytes"].encode("utf-8")  # exactly the stored bytes, not re-encoded
    assert (m["qos"], m["retain"]) == (0, False)
    assert not any(t.endswith("/req") for t in w.brokers["cloud"].retained)
    assert w.devices[w.dev].requests == [att["bytes"].encode("utf-8")]
    assert w.reqs("proxy") == []
    assert w.env.signed == [att["request_id"]]


def test_acceptance_comes_only_from_the_broker_and_is_never_a_device_answer(w):
    online_on(w, "cloud")
    job = w.job()
    w.worker.step()
    v = w.view(job)
    assert v["state"] == "dispatched" and v["attempts"][0]["dispositions"]["transport_accepted"] is None
    w.later(1)
    w.links["cloud"].accept()
    v = w.view(job)
    disp = v["attempts"][0]["dispositions"]
    assert disp["transport_accepted"] is not None
    assert disp["device_answered"] is None
    assert v["state"] == "dispatched"  # the broker taking it is not the device running it


def test_a_resp_is_applied_and_ends_the_job(w):
    online_on(w, "cloud")
    job = w.job()
    w.worker.step()
    w.links["cloud"].accept()
    env = TestOnlyEnvelopes.answer(w.dev, w.result(job, status="ok", state="applied"))
    w.devices[w.dev].send("resp", env)
    v = w.view(job)
    assert v["state"] == "succeeded" and v["outcome"]["reason"] == "device_final"
    # The same envelope on the other broker (a device that moved, or a QoS 1 repeat) is counted once.
    assert w.transport.message("proxy", f"mecon/{w.env.ids[w.dev]}/resp", env, False) == "duplicate"
    assert w.store.ignored_results() == 0
    w.later(10_000)
    w.worker.step()
    assert len(w.reqs()) == 1


def test_an_answer_that_does_not_verify_is_dropped(w):
    online_on(w, "cloud")
    job = w.job()
    w.worker.step()
    forged = TestOnlyEnvelopes.answer(w.dev, w.result(job, status="ok", state="applied"), key=b"another-made-up-key")
    assert w.transport.message("cloud", f"mecon/{w.env.ids[w.dev]}/resp", forged, False) == "unverified"
    # Signed by the other device: correlation refuses it (the store counts it ignored).
    other = TestOnlyEnvelopes.answer(w.rpt, w.result(job, status="ok", state="applied"))
    w.transport.message("cloud", f"mecon/{w.env.ids[w.rpt]}/resp", other, False)
    assert w.view(job)["state"] == "dispatched" and w.store.ignored_results() == 1
    assert w.transport.message("cloud", "mecon/ffffffffffffffffffffffffffffffff/resp", forged, False) \
        == "unknown_device"


# -- presence ----------------------------------------------------------------------------------------------------------

def test_a_retained_online_is_unknown_not_a_sighting(tmp_path):
    w = World(str(tmp_path / "core.sqlite3"))
    w.devices[w.dev].connect("cloud")  # its retained online is on the broker before the Backend attaches
    w.attach()
    assert presence(w, w.dev) is None  # handed over on subscribe: not recorded
    assert w.transport.route(w.dev) == (None, "presence_unknown")
    job = w.job()
    assert w.worker.step() == []
    v = w.view(job)
    assert v["state"] == "accepted" and v["attempts"] == []  # nothing signed, nothing counted
    w.later(601)
    assert w.transport.route(w.dev) == (None, "no_online_broker")  # unknown for at most 600 s
    w.devices[w.dev].status()  # the device's next live republish
    assert w.transport.route(w.dev) == ("cloud", None)
    second = w.job()
    assert w.worker.step() == [{"outcome": "published", "broker": "cloud"}]
    assert w.view(job)["state"] == "expired"  # never delivered within its time to live
    assert w.view(second)["state"] == "dispatched"


def test_no_status_at_all_is_offline_at_once(w):
    assert w.transport.route(w.dev) == (None, "no_online_broker")


def test_a_stale_offline_from_one_broker_never_overrides_an_online_on_another(w):
    d = w.devices[w.dev]
    d.connect("cloud")
    w.later(5)
    d.vanish(broker_expires=False)  # the link to cloud is gone; cloud still holds the session
    d.connect("proxy")
    w.later(30)
    w.brokers["cloud"].drop(d.login, clean=False)  # cloud expires it: the will, a late offline, arrives live
    p = presence(w, w.dev)
    assert (p["online"], p["broker"]) == (True, "proxy")
    job = w.job()
    w.worker.step()
    assert len(w.reqs("proxy")) == 1 and w.reqs("cloud") == []  # exactly one broker
    assert w.view(job)["state"] == "dispatched"


def test_online_on_both_goes_to_the_latest_live_status_only(w):
    d = w.devices[w.dev]
    d.connect("cloud")
    w.later(5)
    d.connect("proxy")  # a deliberate close of cloud: no will, its retained online stays there
    assert w.transport.route(w.dev) == ("proxy", None)
    w.job()
    w.worker.step()
    assert len(w.reqs("proxy")) == 1 and w.reqs("cloud") == []


def test_presence_goes_stale_after_600_s(w):
    online_on(w, "cloud")
    w.later(600)
    assert w.transport.route(w.dev) == ("cloud", None)
    w.later(1)
    assert w.transport.route(w.dev) == (None, "no_online_broker")
    job = w.job()
    assert w.worker.step() == []
    assert w.view(job)["attempts"] == []


def test_a_connectors_status_does_not_go_stale_until_its_offline(w):
    d = w.devices[w.rpt]
    d.connector = True
    d.connect("cloud")
    w.later(5000)
    assert w.transport.route(w.rpt) == ("cloud", None)
    d.status(False)  # an explicit release is read at once
    assert w.transport.route(w.rpt) == (None, "no_online_broker")


def test_losing_a_broker_ends_its_sightings_and_only_its_own(w):
    online_on(w, "cloud")
    online_on(w, "proxy", w.rpt)
    w.links["cloud"].lose()
    assert w.transport.route(w.dev) == (None, "no_online_broker")
    assert presence(w, w.dev)["online"] is False
    assert w.transport.route(w.rpt) == ("proxy", None)
    w.links["cloud"].start()  # resubscribed: the retained online handed over is not a sighting
    assert w.transport.route(w.dev) == (None, "presence_unknown")


def test_after_a_broker_restart_with_no_status_handed_over_the_device_is_offline_at_once(tmp_path):
    w = World(str(tmp_path / "core.sqlite3"))
    w.devices[w.dev].connect("cloud")
    w.attach()
    assert w.transport.route(w.dev) == (None, "presence_unknown")
    w.links["cloud"].lose()
    w.brokers["cloud"].retained.clear()  # a restart drops retained messages
    w.links["cloud"].start()
    assert w.transport.route(w.dev) == (None, "no_online_broker")


# -- no resend by itself -----------------------------------------------------------------------------------------------

def test_a_disconnect_never_brings_an_automatic_resend(w):
    online_on(w, "cloud")
    job = w.job()
    w.worker.step()
    rid = w.view(job)["attempts"][0]["request_id"]
    w.links["cloud"].lose()  # before the broker's acceptance came back: uncertain
    assert w.transport.counts.get("uncertain") == 1
    w.links["cloud"].start()
    w.devices[w.dev].status()
    for _ in range(70):  # an hour and more, a round a minute
        w.later(60)
        w.devices[w.dev].status()
        w.worker.step()
    attempt_bytes = w.view(job)["attempts"][0]["bytes"].encode("utf-8")
    assert [m["payload"] for m in w.reqs()].count(attempt_bytes) == 1
    assert len(w.view(job)["attempts"]) == 1
    v = w.view(job)
    assert v["state"] == "unknown" and v["attempts"][0]["dispositions"]["transport_accepted"] is None
    # The transport itself refuses the same request id again, unless it is an explicit retry.
    assert w.transport.send(w.dev, rid, attempt_bytes, (job, "att_1")) == \
        {"outcome": "refused", "reason": "already_published"}


def test_only_a_plain_busy_brings_the_identical_bytes_out_again(w):
    online_on(w, "cloud")
    job = w.job()
    w.worker.step()
    w.links["cloud"].accept()
    w.devices[w.dev].send("resp", TestOnlyEnvelopes.answer(w.dev, w.result(job, status="busy")))
    w.later(59)
    w.worker.step()
    assert len(w.reqs()) == 1
    w.later(1)
    w.devices[w.dev].status()
    assert w.worker.step() == [{"outcome": "published", "broker": "cloud"}]
    first, second = w.reqs()
    assert first["payload"] == second["payload"]
    assert len(w.env.signed) == 1


def test_a_request_is_refused_naming_why_when_the_device_is_not_online(w):
    job = w.job()
    w.worker.step()
    assert w.reqs() == [] and w.view(job)["state"] == "accepted"
    assert w.transport.send(w.dev, "rq-99", b"x", (job, "att_1")) == {"outcome": "refused",
                                                                     "reason": "no_online_broker"}


# -- a handover the transport refused before anything was transmitted --------------------------------------------------

def gone_before_send(w: World) -> None:
    """Presence changes between the worker's route check and the transport's send: the device's link is lost and its
    will (a live offline) arrives first."""
    real = w.transport.send

    def send(*args, **kw):
        w.transport.send = real
        w.devices[w.dev].vanish()
        return real(*args, **kw)
    w.transport.send = send


def attempt_publishes(w: World, job: str) -> int:
    """How often the attempt's own bytes were published (status reads go out on the same topic)."""
    att = w.view(job)["attempts"][0]["bytes"].encode("utf-8")
    return [m["payload"] for m in w.reqs()].count(att)


def run_rounds(w: World, n: int, *, online: bool) -> None:
    for _ in range(n):  # a round a minute
        w.later(60)
        if online:
            w.devices[w.dev].status()
        w.worker.step()


def test_a_refused_handover_stays_deliverable_and_the_identical_bytes_go_out_later(w):
    online_on(w, "cloud")
    job = w.job()
    gone_before_send(w)
    assert w.worker.step() == [{"outcome": "refused", "reason": "no_online_broker"}]
    assert w.reqs() == []
    v = w.view(job)
    att = v["attempts"][0]
    assert v["state"] == "dispatched" and att["deliveries"] == 1  # the count never goes down
    run_rounds(w, 3, online=False)  # no broker counts the device online: nothing is handed over
    assert w.reqs() == [] and w.view(job)["attempts"][0]["deliveries"] == 1
    w.devices[w.dev].connect("cloud")
    assert w.worker.step() == [{"outcome": "published", "broker": "cloud"}]
    [m] = w.reqs()
    v = w.view(job)
    assert m["payload"] == att["bytes"].encode("utf-8")  # the identical stored bytes, never signed again
    assert len(v["attempts"]) == 1 and v["attempts"][0]["request_id"] == att["request_id"]
    assert v["attempts"][0]["bytes"] == att["bytes"] and w.env.signed == [att["request_id"]]
    assert v["attempts"][0]["deliveries"] == 2
    w.links["cloud"].accept()
    run_rounds(w, 65, online=True)  # transmitted once and unanswered: uncertain, never sent again
    v = w.view(job)
    assert attempt_publishes(w, job) == 1 and len(v["attempts"]) == 1
    assert v["state"] == "unknown" and v["outcome"]["reason"] == "abandon_deadline"


@pytest.mark.parametrize("reason", ["no_online_broker", "presence_unknown", "unknown_device", "link_down"])
def test_a_refused_handover_never_ends_a_false_unknown(w, reason):
    online_on(w, "cloud")
    job = w.job()
    real = w.transport.send
    w.transport.send = lambda *a, **kw: {"outcome": "refused", "reason": reason}
    assert w.worker.step() == [{"outcome": "refused", "reason": reason}]
    run_rounds(w, 65, online=True)  # every handover refused, past the time to live and the abandon deadline
    w.transport.send = real
    v = w.view(job)
    assert w.reqs() == []
    assert v["state"] == "refused" and v["outcome"]["reason"] == "nothing_ran"  # nothing ran, not unknown
    assert len(v["attempts"]) == 1 and len(w.env.signed) == 1


def test_a_second_publish_refused_by_the_guard_is_never_settled_as_never_sent(w):
    # The guard refuses because the bytes already went out: that handover may have run, so it stays uncertain.
    online_on(w, "cloud")
    job = w.job()
    real = w.transport.send
    w.transport.send = lambda *a, **kw: {"outcome": "refused", "reason": "already_published"}
    assert w.worker.step() == [{"outcome": "refused", "reason": "already_published"}]
    run_rounds(w, 65, online=True)
    w.transport.send = real
    v = w.view(job)
    assert v["state"] == "unknown" and v["outcome"]["reason"] == "abandon_deadline"
    assert len(v["attempts"]) == 1 and w.env.signed.count(v["attempts"][0]["request_id"]) == 1  # status reads only


def test_a_handover_on_a_route_the_broker_does_not_carry_stays_deliverable(w):
    online_on(w, "cloud")
    job = w.job()
    real = w.worker.hand
    w.worker.hand = lambda dev, h, retry: real(dev, {**h, "route": {"kind": "reader_bridge", "via": None}}, retry)
    assert w.worker.step() == [{"outcome": "refused", "reason": "route_not_carried"}]
    w.worker.hand = real
    w.later(60)
    w.devices[w.dev].status()
    assert w.worker.step() == [{"outcome": "published", "broker": "cloud"}]
    assert w.reqs()[0]["payload"] == w.view(job)["attempts"][0]["bytes"].encode("utf-8")
    assert len(w.env.signed) == 1


def test_a_handover_the_broker_accepted_is_never_settled_as_refused(w):
    online_on(w, "cloud")
    job = w.job()
    w.worker.step()
    w.links["cloud"].accept()
    assert w.store.handover_refused(job, "att_1", 1).response == {"outcome": "transmitted"}
    with pytest.raises(sqlite3.IntegrityError, match="jobs_untransmitted_after_transmission"):
        w.write(lambda c: c.execute("INSERT INTO jobs_untransmitted (attempt_seq, delivery, at) VALUES (1, 1, 0)"))
    run_rounds(w, 65, online=True)
    v = w.view(job)
    assert attempt_publishes(w, job) == 1 and len(v["attempts"]) == 1
    assert v["state"] == "unknown" and v["outcome"]["reason"] == "abandon_deadline"


def test_an_answered_handover_and_an_earlier_one_are_never_settled_as_refused(w):
    online_on(w, "cloud")
    job = w.job()
    w.worker.step()
    assert w.store.handover_refused(job, "att_1", 0).response == {"outcome": "unknown_target"}
    assert w.store.handover_refused(job, "att_2", 1).response == {"outcome": "unknown_target"}
    w.devices[w.dev].send("resp", TestOnlyEnvelopes.answer(w.dev, w.result(job, status="busy")))
    assert w.store.handover_refused(job, "att_1", 1).response == {"outcome": "transmitted"}


def test_a_lost_in_flight_publish_stays_uncertain_and_ends_unknown(w):
    online_on(w, "cloud")
    job = w.job()
    assert w.worker.step() == [{"outcome": "published", "broker": "cloud"}]
    w.links["cloud"].lose()  # the broker may have taken it: never settled as refused
    w.links["cloud"].start()
    run_rounds(w, 65, online=True)
    v = w.view(job)
    assert attempt_publishes(w, job) == 1 and len(v["attempts"]) == 1
    assert v["state"] == "unknown" and v["outcome"]["reason"] == "abandon_deadline"
    # The store itself never records it as untransmitted (not only the transport's guard holding a second publish).
    assert w.store.conn.execute("SELECT COUNT(*) FROM jobs_untransmitted").fetchone()[0] == 0


def test_a_cancel_after_a_refused_handover_ends_the_job_with_nothing_sent(w):
    online_on(w, "cloud")
    job = w.job()
    gone_before_send(w)
    w.worker.step()
    assert w.store.cancel(w.owner, job).response == {"outcome": "cancelled"}
    w.devices[w.dev].connect("cloud")
    w.worker.step()
    v = w.view(job)
    assert w.reqs() == [] and v["state"] == "cancelled" and v["outcome"]["reason"] == "caller_before_dispatch"


def test_a_cancel_while_the_handover_is_in_flight_ends_the_job_once_it_is_refused(w):
    online_on(w, "cloud")
    job = w.job()
    real = w.transport.send

    def send(*args, **kw):
        assert w.store.cancel(w.owner, job).response == {"outcome": "cancel_requested"}
        return {"outcome": "refused", "reason": "no_online_broker"}
    w.transport.send = send
    w.worker.step()
    w.transport.send = real
    w.later(60)
    w.devices[w.dev].status()
    w.worker.step()
    v = w.view(job)
    assert w.reqs() == [] and v["state"] == "cancelled" and v["outcome"]["reason"] == "caller_before_dispatch"


# -- events ------------------------------------------------------------------------------------------------------------

def test_an_event_stream_moves_the_job_once_per_envelope(w):
    online_on(w, "cloud")
    job = w.job()
    w.worker.step()
    root = f"mecon/{w.env.ids[w.dev]}"
    progress = TestOnlyEnvelopes.event(w.dev, "job", w.result(job, status="ok", state="progress", epoch=4, seq=1))
    w.devices[w.dev].send("ev/job", progress)
    assert w.view(job)["state"] == "running"
    assert w.transport.message("proxy", f"{root}/ev/job", progress, False) == "duplicate"
    assert len(w.view(job)["events"]) == 1
    assert w.transport.message("cloud", f"{root}/ev/bad.name", progress, False) == "bad_topic"
    assert w.transport.message("cloud", f"{root}/ev/job", progress, True) == "retained_envelope"
    done = TestOnlyEnvelopes.event(w.dev, "job", w.result(job, status="ok", state="applied", epoch=4, seq=2))
    w.devices[w.dev].send("ev/job", done)
    v = w.view(job)
    assert v["state"] == "succeeded" and [e["state"] for e in v["events"]] == ["progress", "applied"]
    # A new epoch with the same seq is a new envelope.
    again = TestOnlyEnvelopes.event(w.dev, "job", w.result(job, status="ok", state="applied", epoch=5, seq=2))
    assert w.transport.message("cloud", f"{root}/ev/job", again, False) == "ev"
    # a result envelope on an event topic, or an event of another stream, is not opened: the signature names the stream
    as_result = TestOnlyEnvelopes.answer(w.dev, w.result(job, status="ok", state="applied", epoch=6, seq=1))
    assert w.transport.message("cloud", f"{root}/ev/job", as_result, False) == "unverified"
    other = TestOnlyEnvelopes.event(w.dev, "logs", w.result(job, status="ok", state="applied", epoch=6, seq=1))
    assert w.transport.message("cloud", f"{root}/ev/job", other, False) == "unverified"
    # a telemetry event that names no job opens but is nothing for the job store
    ignored_before = w.store.ignored_results()
    telemetry = TestOnlyEnvelopes.event(w.dev, "debug", {"seq": 1, "epoch": 7, "data": {"sub": "boot", "ev": "reset"}})
    assert w.transport.message("cloud", f"{root}/ev/debug", telemetry, False) == "ev"
    assert w.store.ignored_results() == ignored_before and w.transport.counts.get("event_no_job") == 1


# -- subscriptions -----------------------------------------------------------------------------------------------------

def test_it_subscribes_per_device_with_no_wildcard_device_level(w):
    for link in w.links.values():
        topics = sorted(t for t, _ in link.subscriptions)
        assert topics == sorted(f"mecon/{t}/{k}" for t in w.env.ids.values() for k in ("resp", "status", "ev/+"))
        assert link.refused_subscriptions == []
    w.env.ids["dev_new"] = "ffeeddccbbaa99887766554433221100"
    w.worker.step()
    assert ("mecon/ffeeddccbbaa99887766554433221100/resp", 1) in w.links["cloud"].subscriptions


# -- the service -------------------------------------------------------------------------------------------------------

def broker_cfg(tmp_path, *, mode: int = 0o600) -> BrokerConfig:
    cred = tmp_path / "broker-credential"
    cred.write_text(BACKEND_CREDENTIAL + "\n")
    cred.chmod(mode)
    return BrokerConfig(brokers=(BrokerUrl("cloud:8883", "cloud", 8883, True, False),), login="backend-test",
                        credential_file=str(cred))


def envelopes() -> jobs_api.Envelopes:
    e = TestOnlyEnvelopes()
    return jobs_api.Envelopes(signer=e, verifier=e, device_ids=e)


@pytest.fixture
def core_dir(tmp_path):
    def make(broker: BrokerConfig | None):
        return Core(make_cfg(tmp_path, broker=broker), clock=lambda: 1_800_000_000).open()
    return make


def test_the_worker_is_off_without_broker_config(core_dir):
    core = core_dir(None)
    try:
        assert build_broker(core) is None
        with TestClient(create_app(core, close_on_shutdown=False)) as client:
            assert client.app.state.broker is None
            assert client.get("/healthz").status_code == 200
            assert not any(t.name == "jobs-broker-worker" for t in threading.enumerate())
    finally:
        core.close()


def test_with_broker_config_and_no_envelopes_the_start_is_refused(core_dir, tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    core = core_dir(broker_cfg(tmp_path))
    try:
        with pytest.raises(StartRefused) as e:
            create_app(core, close_on_shutdown=False)
        assert str(e.value) == NO_ENVELOPES
    finally:
        core.close()
    assert BACKEND_CREDENTIAL not in caplog.text


def test_an_open_credential_file_refuses_the_start_naming_only_the_key(core_dir, tmp_path):
    cfg = broker_cfg(tmp_path, mode=0o644)
    core = core_dir(cfg)
    try:
        with pytest.raises(StartRefused) as e:
            build_broker(core, envelopes())
        assert "broker.credential_file" in str(e.value)
        assert cfg.credential_file not in str(e.value) and BACKEND_CREDENTIAL not in str(e.value)
    finally:
        core.close()


def test_the_service_runs_the_worker_on_the_cores_writer(core_dir, tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    core = core_dir(broker_cfg(tmp_path))
    links = []

    def link(url, cfg, transport):
        from broker_world import FakeBroker
        b = FakeBroker(url.name)
        b.add_login("backend-test", BACKEND_CREDENTIAL, "backend", [])
        links.append(FakeLink(b, transport))
        return links[-1]

    try:
        svc = build_broker(core, envelopes(), link=link)
        assert isinstance(svc, jobs_api.BrokerService)
        with TestClient(create_app(core, close_on_shutdown=False, broker=svc)) as client:
            assert client.app.state.broker is svc
            assert any(t.name == "jobs-broker-worker" for t in threading.enumerate())
            assert links[0].up and "cloud:8883" in svc.transport.attached
            svc.worker.step()  # a round through the writer (and the open store on its connection)
        assert not any(t.name == "jobs-broker-worker" and t.is_alive() for t in threading.enumerate())
    finally:
        core.close()
    assert BACKEND_CREDENTIAL not in caplog.text


def test_the_paho_link_never_logs_its_credential(tmp_path, caplog):
    """A real paho session against a closed loopback port: it fails and retries; nothing it logs holds the
    credential."""
    import socket
    import time

    from mecon_core.jobs.mqtt import PahoLink

    caplog.set_level(logging.DEBUG)
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]  # closed again before the link connects
    cfg = broker_cfg(tmp_path)
    url = BrokerUrl(f"127.0.0.1:{port}", "127.0.0.1", port, False, False)
    cfg = BrokerConfig(brokers=(url,), login=cfg.login, credential_file=cfg.credential_file)
    transport = jobs_api.BrokerTransport({}, TestOnlyEnvelopes(), TestOnlyEnvelopes(), lambda: 0)
    link = PahoLink(url, cfg, transport, retry_s=30)
    link.start()
    try:
        end = time.monotonic() + 5
        while "no connection" not in caplog.text and time.monotonic() < end:
            time.sleep(0.01)
    finally:
        link.stop()
    assert "no connection" in caplog.text
    assert BACKEND_CREDENTIAL not in caplog.text and BACKEND_CREDENTIAL not in repr(link)
    assert all(BACKEND_CREDENTIAL not in str(r.args) for r in caplog.records)


def test_store_defaults_still_redeliver_and_the_worker_does_not():
    assert jobs_api.DEFAULTS.redeliver_unanswered is True
    assert jobs_api.WORKER_SETTINGS.redeliver_unanswered is False
    assert REBOOT["op"] == "device.reboot"


# -- the hold as the direct route --------------------------------------------------------------------------------------

DEBUG_START = {"op": "sub.start", "args": {"stream": "debug"}}


def with_hold(w: World):
    """The world's hold transport, on the worker as its sink and route, and the signer's nonce source."""
    from hold_world import NODE_KEY, FakeAgent
    from mecon_core.jobs.hold import HoldTransport
    hold = HoldTransport(w.env, w.clock, lambda d: NODE_KEY)
    hold.sink = w.worker
    w.worker.hold = hold
    w.env.channel_nonce = hold.channel_nonce
    agent = FakeAgent(hold, w.dev)
    assert agent.connect() is not None
    return hold, agent


def hello(agent, nonce: str | None) -> None:
    from hold_world import NODE_KEY
    h = {"node_key": NODE_KEY} if nonce is None else {"node_key": NODE_KEY, "channel_nonce": nonce}
    assert agent.upload({"type": "iface_hello", "hello": h})["outcome"] == "recorded"


def test_a_held_devices_job_goes_out_over_its_hold_and_never_over_a_broker(w):
    online_on(w, "cloud")  # the device is also online on a broker: the hold comes first
    hold, agent = with_hold(w)
    job = w.job()
    assert w.worker.step() == [{"outcome": "relayed", "hold": agent.hold_id}]
    assert w.reqs() == []
    [req] = agent.requests()
    att = w.view(job)["attempts"][0]
    assert req == {"type": "iface_req", "id": att["request_id"], "wire": att["bytes"]}
    assert att["dispositions"]["transport_accepted"] is not None  # the hold's acceptance reached the store
    agent.answer(w.result(job, status="ok", state="applied"))
    assert w.view(job)["state"] == "succeeded"
    # a job for a device with no hold waits for the broker route as before
    job2 = w.job(dev=w.rpt)
    assert w.worker.step() == [] and w.view(job2)["attempts"] == []
    assert w.worker.held[job2] == "no_online_broker"


def test_a_sensitive_request_is_signed_with_the_holds_nonce_and_refused_without_a_hold(w):
    """No catalogue op is sensitive, so the test envelopes treat the reboot as one; the real signer's rule (a private
    stream's ``sub.start``, the sensitive ops) is in ``test_jobs_signer``. The worker's part is the same for any
    wire that carries a nonce."""
    w.env.sensitive_ops.add("device.reboot")
    online_on(w, "cloud")
    job = w.job()
    assert w.worker.step() == [] and w.view(job)["attempts"] == []  # no hold: not signed, nothing numbered
    assert w.worker.held[job] == "not signed: no_channel_nonce"
    hold, agent = with_hold(w)
    assert w.worker.step() == [] and w.worker.held[job] == "not signed: no_channel_nonce"  # held, no hello yet
    hello(agent, "n0nce-for-this-link")
    assert w.worker.step() == [{"outcome": "relayed", "hold": agent.hold_id}]
    att = w.view(job)["attempts"][0]
    assert w.env.nonce_of(att["bytes"]) == "n0nce-for-this-link" and job not in w.worker.held
    assert agent.requests()[0]["wire"] == att["bytes"] and w.reqs() == []


def test_a_request_signed_for_one_link_is_never_sent_on_another_nor_on_a_broker(w):
    w.env.sensitive_ops.add("device.reboot")
    hold, agent = with_hold(w)
    hello(agent, "first-link")
    job = w.job()
    real = w.worker.hand

    def hand(device, h, retry):  # the device made its link again between the signing and the handover
        w.worker.hand = real
        hello(agent, "second-link")
        return real(device, h, retry)

    w.worker.hand = hand
    assert w.worker.step() == [{"outcome": "refused", "reason": "stale_nonce"}]
    assert agent.requests() == [] and w.reqs() == []
    v = w.view(job)
    [att] = v["attempts"]
    assert w.env.nonce_of(att["bytes"]) == "first-link" and att["deliveries"] == 1 and v["state"] == "dispatched"
    # every later round: the identical bytes, never signed again, never sent
    w.later(60)
    assert w.worker.step() == [{"outcome": "refused", "reason": "stale_nonce"}]
    assert w.env.signed == [att["request_id"]] and w.view(job)["attempts"][0]["deliveries"] == 2
    # the hold ends and the device shows up on a broker: still nothing goes out
    agent.close()
    online_on(w, "cloud")
    w.later(60)
    assert w.worker.step() == [{"outcome": "refused", "reason": "no_hold"}]
    assert w.reqs() == [] and agent.requests() == []
    # a plain request for the same device goes over the broker as before
    w.env.sensitive_ops.clear()
    plain = w.job()
    w.later(60)
    out = w.worker.step()
    assert {"outcome": "published", "broker": "cloud"} in out and len(w.reqs()) == 1
    assert w.view(plain)["attempts"][0]["deliveries"] == 1


def test_the_service_wires_the_hold_into_the_signer_and_the_worker(core_dir, tmp_path):
    from mecon_core.jobs.signer import ManagerKey
    e = TestOnlyEnvelopes()
    real = jobs_api.DeviceSigner(ManagerKey(bytes.fromhex("11" * 32)), deployment_id="ab" * 16, authority_revision=1,
                                 node_key=lambda d: None)
    assert real.channel_nonce is None
    core = core_dir(broker_cfg(tmp_path))
    try:
        svc = build_broker(core, jobs_api.Envelopes(signer=real, verifier=e, device_ids=e), link=FakeLinkFactory())
        assert svc.hold is not None and real.channel_nonce == svc.hold.channel_nonce
        svc.start()
        try:
            assert svc.worker.hold is svc.hold and svc.hold.sink is svc.worker
        finally:
            svc.stop()
    finally:
        core.close()
    # without a node-key source there is no hold, and the signer keeps no source
    other = jobs_api.DeviceSigner(ManagerKey(bytes.fromhex("22" * 32)), deployment_id="ab" * 16, authority_revision=1,
                                  node_key=lambda d: None)
    svc = jobs_api.BrokerService(broker_cfg(tmp_path), lambda fn: None,
                                 jobs_api.Envelopes(signer=other, verifier=e, device_ids=e), link=FakeLinkFactory())
    assert svc.hold is None and other.channel_nonce is None


class FakeLinkFactory:
    def __call__(self, url, cfg, transport):
        from broker_world import FakeBroker
        b = FakeBroker(url.name)
        b.add_login("backend-test", BACKEND_CREDENTIAL, "backend", [])
        return FakeLink(b, transport)
