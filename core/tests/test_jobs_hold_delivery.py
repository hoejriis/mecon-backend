"""Device jobs over a Connector's hold (Issue #502): the worker sends over the armed hold when the device has one and over
the broker otherwise, each request on one of them only; a hold that drops before the frame is queued sends nothing, a
frame that may have left is not sent again; a revoked token or device gets nothing over an open hold; a held device is
online for as long as it is held. In process on the real store, worker and both transports, then over the core's own
``/gateway/ws`` and job routes, built from the config as ``serve`` builds them."""
from __future__ import annotations

import json
import time

import pytest
from starlette.testclient import TestClient

from broker_world import BACKEND_CREDENTIAL, FakeBroker, FakeLink, TestOnlyEnvelopes, World
from devices_helpers import enrolled
from helpers import make_cfg
from hold_world import NODE_KEY, FakeAgent
from identity_helpers import BASE_URL, ORIGIN, Clock, Recorder, Rig, key_file, token_file
from mecon_core.app import build_broker, create_app
from mecon_core.config import ConfigError, DeviceJobsConfig, IdentityConfig, parse
from mecon_core.db import transaction
from mecon_core.devices import api as devices_api
from mecon_core.identity import api as identity_api
from mecon_core.jobs.hold import HOLD_BROKER, HOLD_NEVER_SENT, HoldTransport
from mecon_core.jobs.worker import BrokerWorker
from mecon_core.service import Core
from test_jobs_broker import broker_cfg, envelopes
from tokens_world import TokenWorld


class HW(World):
    def __init__(self, path: str) -> None:
        super().__init__(path)
        self.hold = HoldTransport(self.env, self.clock, lambda d: NODE_KEY, seen=self.transport.seen,
                                  lock=self.transport.lock)
        self.boot()
        self.attach()

    def boot(self) -> None:
        self.worker = BrokerWorker(self.write, self.transport, signer=self.env, clock=self.clock, hold=self.hold)
        self.store = self.worker.store

    def agent(self, dev: str | None = None, *, arm: bool = True, live=None) -> FakeAgent:
        a = FakeAgent(self.hold, dev or self.dev)
        a.hold_id = self.hold.attach(a.device, a.socket, live)
        if arm and a.hold_id is not None:
            self.hold.arm(a.hold_id)
        return a

    def presence(self) -> dict | None:
        return self.write(lambda c: devices_api.presence(c, self.dev, self.clock.t))

    def rounds(self, n: int, s: int = 60) -> None:
        for _ in range(n):
            self.later(s)
            self.worker.step()


@pytest.fixture
def w(tmp_path):
    world = HW(str(tmp_path / "core.sqlite3"))
    yield world
    world.conn.close()


SENT = [{"outcome": "relayed", "hold": "hold_1"}]


# -- which transport ---------------------------------------------------------------------------------------------------

def test_an_armed_hold_carries_the_job_and_its_answer_ends_it(w):
    a, job = w.agent(), w.job()
    assert w.worker.step() == SENT
    v = w.view(job)
    att = v["attempts"][0]
    assert a.requests() == [{"type": "iface_req", "id": att["request_id"], "wire": att["bytes"]}]  # the stored bytes
    assert v["state"] == "dispatched" and att["dispositions"]["transport_accepted"] is not None
    assert att["dispositions"]["device_answered"] is None  # queued on the socket is not the device running it
    ack = a.answer(w.result(job, status="ok", state="applied"))
    assert ack["outcome"] == "recorded" and w.view(job)["state"] == "succeeded"
    w.rounds(70)
    assert len(a.requests()) == 1 and w.reqs() == []


def test_the_hold_is_used_and_the_broker_not_when_the_device_is_on_both(w):
    a = w.agent()
    w.later(1)
    w.devices[w.dev].connect("cloud")  # its own status on the broker is the later one
    w.job()
    assert w.worker.step() == SENT and len(a.requests()) == 1
    w.rounds(70)
    assert w.reqs() == []


def test_without_a_hold_or_before_it_is_armed_the_broker_carries_it(w):
    a = w.agent(arm=False)
    w.devices[w.dev].connect("cloud")
    w.job()
    assert w.worker.step() == [{"outcome": "published", "broker": "cloud"}]
    assert a.requests() == [] and len(w.reqs()) == 1
    w.hold.arm(a.hold_id)
    w.rounds(10)  # already out over the broker: the hold that is armed now does not get it too
    assert a.requests() == [] and len(w.reqs()) == 1


def test_a_busy_hold_makes_the_next_job_wait_and_never_turns_it_to_the_broker(w):
    a = w.agent()
    w.devices[w.dev].connect("cloud")
    first, second = w.job(), w.job()
    assert w.worker.step() == SENT
    w.later(7)
    assert w.worker.step() == [] and w.reqs() == []
    assert w.view(second)["attempts"] == []  # nothing was signed or counted for it
    a.answer(w.result(first, status="ok", state="applied"))
    assert w.worker.step() == SENT
    assert [r["id"] for r in a.requests()] == [w.view(j)["attempts"][0]["request_id"] for j in (first, second)]


# -- a hold that ends --------------------------------------------------------------------------------------------------

def before_send(w, act) -> None:
    """``act`` runs once the store has committed the delivery, right before the hold is asked to send it."""
    real = w.hold.send

    def send(*args, **kw):
        w.hold.send = real
        act()
        return real(*args, **kw)
    w.hold.send = send


@pytest.mark.parametrize("ends, why", [("detach", "no_hold"), ("socket", "hold_closed")])
def test_a_hold_that_drops_before_the_frame_is_queued_sends_nothing_and_the_job_waits(w, ends, why):
    a, job = w.agent(), w.job()
    before_send(w, a.close if ends == "detach" else lambda: a.socket.close(1006, "gone"))
    assert w.worker.step() == [{"outcome": "refused", "reason": why}]
    if ends == "socket":
        a.close()
    att = w.view(job)["attempts"][0]
    assert a.requests() == [] and w.reqs() == [] and att["dispositions"]["transport_accepted"] is None
    w.rounds(3)
    assert w.view(job)["attempts"][0]["deliveries"] == 1
    b = w.agent()
    w.worker.step()
    assert [r["wire"] for r in b.requests()] == [att["bytes"]] and len(w.env.signed) == 1  # the identical bytes


def test_a_job_the_hold_never_took_goes_to_the_broker_in_a_later_round_only(w):
    a, job = w.agent(), w.job()
    before_send(w, a.close)
    w.later(1)
    w.devices[w.dev].connect("cloud")
    assert w.worker.step() == [{"outcome": "refused", "reason": "no_hold"}] and w.reqs() == []
    w.devices[w.dev].status()
    assert w.worker.step() == [{"outcome": "published", "broker": "cloud"}]
    assert [m["payload"].decode() for m in w.reqs()] == [w.view(job)["attempts"][0]["bytes"]]


@pytest.mark.parametrize("reason", sorted(HOLD_NEVER_SENT))
def test_a_hold_that_never_took_it_never_ends_a_false_unknown(w, reason):
    w.agent()
    job = w.job()
    w.hold.send = lambda *a, **kw: {"outcome": "refused", "reason": reason}
    w.rounds(70)
    v = w.view(job)
    assert v["state"] == "refused" and v["outcome"]["reason"] == "nothing_ran"


def test_a_frame_that_may_have_left_is_never_sent_again(w):
    a, job = w.agent(), w.job()
    w.worker.step()
    a.close()
    b = w.agent()  # a new hold, and the broker too
    w.devices[w.dev].connect("cloud")
    w.rounds(14)  # up to the first status read, which is another request
    assert b.requests() == [] and w.reqs() == [] and w.view(job)["state"] == "dispatched"
    w.rounds(56)
    v = w.view(job)
    assert v["state"] == "unknown" and v["outcome"]["reason"] == "abandon_deadline"
    first = v["attempts"][0]["request_id"]
    assert first not in [r["id"] for r in b.requests()] and w.reqs() == []


def test_a_plain_busy_brings_the_identical_bytes_out_again_over_the_hold(w):
    a, job = w.agent(), w.job()
    w.worker.step()
    a.answer(w.result(job, status="busy"))
    w.rounds(2)
    assert len(a.requests()) == 2 and a.requests()[0] == a.requests()[1] and w.reqs() == []
    a.close()  # one busy asks for one more try: that one may have left, so neither transport gets it again
    b = w.agent()
    w.devices[w.dev].connect("cloud")
    w.rounds(10)
    assert b.requests() == [] and w.reqs() == []


def test_a_busy_that_answers_the_retry_asks_for_one_more(w):
    a, job = w.agent(), w.job()
    w.worker.step()
    for n in (2, 3):
        a.answer(w.result(job, status="busy", epoch=n))
        w.rounds(3)
        assert len(a.requests()) == n
    assert len(w.env.signed) == 1


def test_a_retry_the_transport_refused_is_not_tried_again_and_ends_unknown(w):
    a, job = w.agent(), w.job()
    w.worker.step()
    a.answer(w.result(job, status="busy"))
    before_send(w, a.close)
    w.later(60)
    assert w.worker.step() == [{"outcome": "refused", "reason": "no_hold"}]
    b = w.agent()
    w.rounds(3)
    assert b.requests() == []
    w.rounds(70)
    assert w.view(job)["state"] == "unknown" and len(a.requests()) == 1


# -- the token ---------------------------------------------------------------------------------------------------------

def test_a_token_that_no_longer_holds_gets_nothing_and_ends_the_hold(w):
    a = w.agent(live=lambda: False)
    w.job()
    assert w.worker.step() == [{"outcome": "refused", "reason": "no_hold"}]
    assert a.socket.frames == [{"type": "refused", "reason": "connector token revoked"}]
    assert a.socket.closed == (1008, "revoked") and w.hold.holds() == [] and not w.presence()["online"]


def test_a_token_check_that_fails_sends_nothing_and_is_asked_again(w):
    answers = [RuntimeError("test: no database"), True]

    def live():
        r = answers.pop(0)
        if isinstance(r, Exception):
            raise r
        return r
    a = w.agent(live=live)
    w.job()
    assert w.worker.step() == [{"outcome": "refused", "reason": "token_unchecked"}] and a.requests() == []
    assert w.worker.step() == SENT and len(a.requests()) == 1


def test_a_revoked_device_gets_nothing_over_an_open_hold(w):
    a, job = w.agent(), w.job()
    with transaction(w.conn):
        w.conn.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (w.dev,))
    w.rounds(3)
    assert a.requests() == [] and w.view(job)["state"] == "refused" and w.env.signed == []


# -- presence ----------------------------------------------------------------------------------------------------------

def test_a_held_device_stays_online_whatever_its_broker_link_says(w):
    a = w.agent()
    d = w.devices[w.dev]
    d.connect("cloud")
    d.vanish()
    assert not w.presence()["online"]
    w.job()
    assert w.worker.step() == SENT  # recorded again before the job is looked at
    assert w.presence() == {"online": True, "said_online": True, "source": "connector", "broker": HOLD_BROKER,
                            "live_at": w.clock.t}
    a.close()
    w.worker.step()
    assert not w.presence()["online"]


def test_an_online_written_after_the_hold_ended_is_ignored(w):
    a = w.agent()
    a.close()
    assert w.worker.presence(w.dev, True, "connector", HOLD_BROKER) == "ignored"
    assert not w.presence()["online"]


def test_a_start_ends_the_sightings_a_stopped_core_left_on_its_holds(w):
    w.agent()
    with transaction(w.conn):
        devices_api.record_presence(w.conn, w.rpt, True, "connector", "cloud", w.clock.t)
    w.later(5)
    w.hold = HoldTransport(w.env, w.clock, lambda d: NODE_KEY)
    w.boot()
    assert not w.presence()["online"] and w.presence()["live_at"] == w.clock.t
    assert w.write(lambda c: devices_api.presence(c, w.rpt, w.clock.t))["online"]  # a broker's is not touched


def test_an_answer_is_applied_once_whichever_transport_brings_it(w):
    a, job = w.agent(), w.job()
    w.worker.step()
    env = TestOnlyEnvelopes.answer(w.dev, w.result(job, status="busy"))
    assert a.upload({"type": "iface_result", "message": env.decode()})["outcome"] == "recorded"
    assert w.transport.message("cloud", f"mecon/{w.env.ids[w.dev]}/resp", env, False) == "duplicate"


# -- the core as ``serve`` builds it -----------------------------------------------------------------------------------

@pytest.fixture
def app(tmp_path):
    clock = Clock()
    path, token = token_file(tmp_path)
    core = Core(make_cfg(tmp_path, broker=broker_cfg(tmp_path), device_jobs=DeviceJobsConfig("peer-a")),
                clock=clock).open()
    cfg = IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                         hmac_key_file=key_file(tmp_path))
    ident = identity_api.Identity(core, cfg, mailer=Recorder(), clock=clock, sweep_s=3600)

    def link(url, cfg, transport):
        b = FakeBroker(url.name)
        b.add_login("backend-test", BACKEND_CREDENTIAL, "backend", [])
        return FakeLink(b, transport)
    svc = build_broker(core, envelopes(), link=link)
    # hold_recheck_s: the periodic check never runs here, so only the check at the send can stop a revoked token
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident, broker=svc, hold_recheck_s=3600)) as c:
        t = TokenWorld(Rig(core, ident, c, token, clock, Recorder()))
        with transaction(t.c):
            enrolled(t.c, t.dev["a"], ["reboot"], t.id["nora"])
        t.client, t.svc = c, svc
        yield t
        t.close()
    core.close()


def dm(t, who, path, **body):
    r = t.rig.post(f"/device-management/{path}", {"caller": t.ref(who), **body})
    return r.status_code, r.json()


def reboot(t) -> str:
    _, p = dm(t, "nora", "previews/create", device_id=t.dev["a"], request={"operation": "device.reboot"})
    status, job = dm(t, "nora", "previews/apply", preview_id=p["preview_id"], idempotency_key="k-1",
                     confirm_token=p["confirm_token"])
    assert status == 202, job
    return job["job"]["id"]


def until(fn, s: float = 10.0):
    end = time.monotonic() + s
    while not (got := fn()):
        assert time.monotonic() < end, "it did not happen"
        time.sleep(0.02)
    return got


def test_a_reboot_asked_over_http_goes_out_on_the_socket_and_its_answer_ends_it(app):
    secret = app.device_token("nora", "connector", "a")["secret"]
    job = reboot(app)
    with app.client.websocket_connect("/gateway/ws", headers={"Authorization": f"Bearer {secret}"}) as ws:
        ws.send_text(json.dumps({"type": "iface_relay"}))
        req = json.loads(ws.receive_text())
        body = json.loads(req["wire"])
        assert req["type"] == "iface_req" and body["command"]["op"] == "device.reboot" and body["id"] == req["id"]
        answer = TestOnlyEnvelopes.answer(app.dev["a"], {"request_id": req["id"], "job_number": body["job_number"],
                                                         "status": "ok", "state": "applied"})
        ws.send_text(json.dumps({"type": "iface_result", "ref": 1, "message": answer.decode()}))
        assert json.loads(ws.receive_text())["outcome"] == "recorded"
    status, got = dm(app, "nora", "jobs/read", job_id=job)
    assert status == 200 and got["state"] == "succeeded" and got["peer_id"] == "peer-a"


def test_a_token_revoked_on_an_open_socket_gets_no_request_even_before_the_recheck(app):
    made = app.device_token("nora", "connector", "a")
    with app.client.websocket_connect("/gateway/ws", headers={"Authorization": f"Bearer {made['secret']}"}) as ws:
        ws.send_text(json.dumps({"type": "iface_relay"}))
        until(app.svc.hold.holds)
        assert app.revoke("nora", made["token"]["id"]).status_code == 200
        reboot(app)
        assert json.loads(ws.receive_text()) == {"type": "refused", "reason": "connector token revoked"}


def test_the_job_routes_answer_once_configured_and_only_with_the_service_token(app):
    job = reboot(app)
    r = app.client.post("/device-management/jobs/list", json={"caller": app.ref("nora")})
    assert r.status_code == 401 and r.json()["code"] == "service_unauthorized"
    assert [j["id"] for j in dm(app, "nora", "jobs/list")[1]["jobs"]] == [job]
    assert dm(app, "sam", "jobs/list")[1]["jobs"] == []


# -- the config --------------------------------------------------------------------------------------------------------

BROKER = {"urls": ["mqtts://b.example.org"], "login": "backend-a", "credential_file": "/s/c"}
IDENTITY = {"origins": ["https://reader.example.org"], "public_base_url": "https://reader.example.org/api",
            "token_file": "/s/t", "hmac_key_file": "/s/h"}


def test_the_config_table():
    base = {"config_version": 1, "storage": {"data_dir": "/d"}}
    full = {**base, "identity": IDENTITY, "broker": BROKER, "device_jobs": {"peer_id": "peer-a"}}
    assert parse(full).device_jobs == DeviceJobsConfig("peer-a")
    assert parse({**base, "identity": IDENTITY, "broker": BROKER}).device_jobs is None
    for table in ("identity", "broker"):
        with pytest.raises(ConfigError, match=rf"\[device_jobs\] needs \[{table}\]"):
            parse({k: v for k, v in full.items() if k != table})
    with pytest.raises(ConfigError, match="device_jobs.peer_id is not 1 to 64"):
        parse({**full, "device_jobs": {"peer_id": "peer a"}})
    dep = "0" * 32
    enrolment = {**full, "signer": {"manager_key_file": "/s/m", "deployment_id": dep, "authority_revision": 1},
                 "deployment": {"root_key_file": "/s/r", "deployment_id": f"dep_{dep}"},
                 "enrolment": {"peer_id": "peer-b", "deployment_name": "Home", "broker_host": "b.example.org",
                               "broker_port": 8883, "broker_fingerprint": "ab"}}
    with pytest.raises(ConfigError, match="is not enrolment.peer_id"):
        parse(enrolment)
    assert parse({**enrolment, "device_jobs": {"peer_id": "peer-b"}}).device_jobs == DeviceJobsConfig("peer-b")


def test_a_second_send_the_guard_refuses_is_never_settled_as_never_sent(w):
    a, job = w.agent(), w.job()
    real = w.hold.send

    def twice(*args, **kw):  # the bytes go out, their acceptance is lost, and the caller sees only the guard's refusal
        w.hold.sink = None
        assert real(*args, **kw)["outcome"] == "relayed"
        w.hold.sink = w.worker
        return real(*args, **kw)
    w.hold.send = twice
    assert w.worker.step() == [{"outcome": "refused", "reason": "already_sent"}]
    assert w.conn.execute("SELECT count(*) FROM jobs_untransmitted").fetchone()[0] == 0
    w.rounds(70)
    assert w.view(job)["state"] == "unknown"
