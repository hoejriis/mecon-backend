"""A job whose device's own link is down goes through a gateway of its fleet (Issue #503; contracts/device-dispatch/v1,
section 7): the stored bytes unchanged inside one signed ``rf.request`` per delivery, over the gateway's broker or hold,
and the gateway's answer kept on the delivery and never taken for the device's. On the real store, worker and both
transports, with a fake gateway."""
from __future__ import annotations

import json
import sqlite3

import pytest

from broker_world import BACKEND_CREDENTIAL, BACKEND_LOGIN, REBOOT, FakeDevice, TestOnlyEnvelopes
from devices_helpers import device, enrolled, fleet
from mecon_core import migrations as M
from mecon_core.jobs.broker import LinkDown
from mecon_core.jobs.signer import DeviceSigner, ManagerKey, SignerRefused
from mecon_core.registry import MODULES
from test_jobs_hold_delivery import HW

KEY = {"dev": "d0" * 32, "gw": "9a" * 32}
CONFIG = {"op": "config.apply", "args": {"settings": {"tx_power": 14}}}
OK = {"status": "ok", "relayed": True}


class GW(HW):
    """The Companion ``dev`` is away; the Companion ``gw`` of its fleet is on the broker ``cloud`` or held."""

    def __init__(self, path: str) -> None:
        super().__init__(path)
        self.south = fleet(self.conn, self.owner, "south")
        self.gw = self.companion("gate", KEY["gw"], "ff" * 16)
        enrolled(self.conn, self.dev, [], self.owner, node_key=KEY["dev"])
        self.link, self.held = "broker", None

    def companion(self, name: str, key: str, topic: str) -> str:
        d = device(self.conn, self.fleet, "companion", name)
        enrolled(self.conn, d, [], self.owner, node_key=key)
        self.env.ids[d] = topic
        for b in self.brokers.values():
            b.add_login(BACKEND_LOGIN, BACKEND_CREDENTIAL, "backend", list(self.env.ids.values()))
        for link in self.links.values():
            link.stop()
            link.start()
        self.devices[d] = FakeDevice(d, topic, self.brokers)
        self.transport.refresh()
        return d

    def on(self, link: str) -> "GW":
        self.link = link
        if link == "hold":
            self.held = self.agent(self.gw)
        else:
            self.devices[self.gw].connect("cloud")
        return self

    def asked(self, gw: str | None = None) -> list[dict]:
        """The rf.requests the gateway was sent, opened."""
        gw = gw or self.gw
        if self.link == "hold" and gw == self.gw:
            raw = [r["wire"] for r in self.held.requests()]
        else:
            raw = [r["payload"] for r in self.reqs() if r["topic"] == f"mecon/{self.env.ids[gw]}/req"]
        return [json.loads(r) for r in raw]

    def says(self, *, gw: str | None = None, ask: dict | None = None, **result) -> None:
        """The gateway's signed answer to its latest rf.request."""
        ask = ask or self.asked(gw)[-1]
        self.sent_by(gw or self.gw, {"request_id": ask["id"], "job_number": ask["job_number"], **result})

    def sent_by(self, d: str, result: dict) -> None:
        if self.link == "hold" and d == self.gw:
            self.held.answer(result)
        else:
            self.transport.message("cloud", f"mecon/{self.env.ids[d]}/resp", TestOnlyEnvelopes.answer(d, result), False)

    def round(self, s: int = 0) -> list[dict]:
        self.later(s)
        if self.link == "broker" and self.devices[self.gw].on:
            self.devices[self.gw].status()
        return self.worker.step()

    def att(self, job: str) -> dict:
        return self.view(job)["attempts"][-1]

    def deliveries(self, job: str) -> list[dict]:
        seq = int(self.att(job)["request_id"][3:])
        return [dict(zip(("kind", "via", "answer", "wait", "code", "settled"), r)) for r in self.conn.execute(
            "SELECT kind, via, relay_answer, relay_wait_s, relay_code, settled FROM jobs_deliveries "
            "WHERE request_seq = ? ORDER BY seq", (seq,))]

    def ignored(self) -> int:
        return self.store.ignored_results()


@pytest.fixture
def world(tmp_path):
    w = GW(str(tmp_path / "core.sqlite3"))
    yield w
    w.conn.close()


@pytest.fixture(params=["broker", "hold"])
def w(world, request):
    return world.on(request.param)


@pytest.fixture
def b(world):
    return world.on("broker")


# -- what goes out -----------------------------------------------------------------------------------------------------

def test_a_relayable_job_goes_out_wrapped_with_the_stored_bytes(w):
    job = w.job()
    w.round()
    a, asks = w.att(job), w.asked()
    assert len(asks) == 1 and asks[0]["device"] == w.gw
    assert asks[0]["command"] == {"op": "rf.request", "args": {"to": KEY["dev"], "message": a["bytes"]}}
    assert asks[0]["id"] != a["request_id"] and asks[0]["job_number"] == 1
    stored = w.conn.execute("SELECT bytes FROM jobs_attempts").fetchone()[0]
    assert asks[0]["command"]["args"]["message"] == stored and json.loads(stored)["device"] == w.dev
    assert w.view(job)["state"] == "dispatched"
    assert w.deliveries(job) == [{"kind": "lora_relay", "via": w.gw, "answer": None, "wait": None, "code": None,
                                  "settled": None}]


def test_what_the_gateways_link_took_is_not_transmitted_until_the_gateway_says_so(w):
    job = w.job()
    w.round()
    w.links["cloud"].accept()
    assert w.att(job)["dispositions"]["transport_accepted"] is None
    w.says(**OK)
    a = w.att(job)
    assert a["dispositions"]["transport_accepted"] is not None and a["dispositions"]["device_answered"] is None
    assert w.view(job)["state"] == "dispatched" and w.deliveries(job)[0]["answer"] == "relay_accepted"


def test_the_devices_own_link_comes_first_and_its_gateway_is_left_alone(b):
    b.devices[b.dev].connect("cloud")
    job = b.job()
    b.round()
    assert b.asked() == [] and b.deliveries(job)[0]["kind"] == "direct"


def test_a_device_whose_presence_is_unknown_is_waited_for(b):
    """Only a retained online was seen: its own link may well be up, so no airtime is spent yet."""
    b.transport.message("cloud", f"mecon/{b.env.ids[b.dev]}/status", b'{"online":true,"profile":1}', True)
    b.later(300)
    b.job()
    b.round()
    assert b.asked() == []
    b.round(301)
    assert len(b.asked()) == 1


def test_a_busy_hold_of_the_device_is_waited_for(world):
    w = world.on("broker")
    w.agent(w.dev)
    w.job()
    w.job()
    w.round()
    w.round()
    assert w.asked() == []


def test_an_operation_that_is_not_relayable_is_never_offered_a_gateway(w):
    job = w.job(CONFIG)
    for _ in range(5):
        w.round(60)
    assert w.asked() == [] and w.view(job)["attempts"] == [] and w.env.signed == []
    refused = w.store.create(w.owner, {"device": w.dev, "command": CONFIG, "via": w.gw})
    assert refused.reason == "not_relayable"


def test_the_core_alone_asks_for_an_rf_request(w):
    a = w.store.create(w.owner, {"device": w.gw, "command": {"op": "rf.request",
                                                             "args": {"to": KEY["dev"], "message": "x"}}})
    assert a.reason == "internal_op"


def test_the_devices_link_coming_back_before_the_delivery_stops_the_relay(b):
    job = b.job()
    b.worker.transport.refresh()
    real = b.worker.gateway_links

    def links(job_id):
        found = real(job_id)
        b.devices[b.dev].connect("cloud")
        return found
    b.worker.gateway_links = links
    b.round()
    assert b.reqs() == [] and b.view(job)["attempts"] == []
    b.worker.gateway_links = real
    b.round()
    assert b.asked() == [] and b.deliveries(job)[0]["kind"] == "direct"


# -- which gateway -----------------------------------------------------------------------------------------------------

def test_no_gateway_no_attempt(b):
    b.devices[b.gw].vanish()
    job = b.job()
    for _ in range(3):
        b.round(60)
    assert b.view(job)["attempts"] == [] and b.env.signed == [] and b.reqs() == []


@pytest.mark.parametrize("sql", [
    "UPDATE devices_devices SET fleet_id = :south WHERE device_id = :gw",
    "UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = :gw",
    "UPDATE devices_devices SET role = 'repeater' WHERE device_id = :gw"])
def test_only_an_active_gateway_of_the_same_fleet_and_a_relay_role(w, sql):
    w.conn.execute(sql, {"south": w.south, "gw": w.gw} if ":south" in sql else {"gw": w.gw})
    job = w.job()
    w.round()
    assert w.asked() == [] and w.view(job)["attempts"] == []


def test_a_gateway_said_to_be_online_that_no_link_reaches_is_not_chosen(b):
    """Its status came before the core's session on that broker: the core cannot tell that it still listens."""
    b.later(5)
    b.links["cloud"].stop()
    b.write(lambda c: c.execute("UPDATE devices_presence SET online = 1 WHERE device_id = ?", (b.gw,)))
    job = b.job()
    b.worker.step()
    assert b.reqs() == [] and b.view(job)["attempts"] == []


def test_of_two_gateways_the_one_that_can_be_reached_is_chosen(b):
    other = b.companion("other", "8b" * 32, "ee" * 16)
    b.devices[b.gw].connect("cloud")
    b.devices[other].connect("cloud")
    pick = b.worker.pick
    b.worker.pick = lambda d: (None, "hold_busy") if d == b.gw else pick(d)
    b.store.reach.shuffle = lambda order: order.sort(key=lambda d: d != b.gw)  # the busy one is tried first
    b.job()
    b.round()
    assert b.asked() == [] and len(b.asked(other)) == 1


def test_a_named_gateway_is_never_replaced(b):
    other = b.companion("other", "8b" * 32, "ee" * 16)
    b.devices[b.gw].connect("cloud")
    b.devices[other].connect("cloud")
    a = b.store.create(b.owner, {"device": b.dev, "command": REBOOT, "via": other})
    b.round()
    b.says(gw=other, status="unknown-op")
    for _ in range(3):
        b.devices[other].status()
        b.round(60)
    assert b.asked() == [] and len(b.asked(other)) == 1
    assert b.view(a.response["job_id"])["state"] == "dispatched"


def test_the_target_is_its_own_gateway_never(world):
    world.devices[world.gw].connect("cloud")
    job = world.job(dev=world.gw)
    world.devices[world.gw].vanish()
    world.worker.step()
    assert world.reqs() == [] and world.view(job)["attempts"] == []


# -- the gateway's answer ----------------------------------------------------------------------------------------------

def test_a_busy_gateway_is_asked_again_after_its_wait_with_the_same_bytes(w):
    job = w.job()
    w.round()
    w.says(status="busy", error="duty", wait_s=41)
    assert w.deliveries(job)[0] == {"kind": "lora_relay", "via": w.gw, "answer": "relay_busy", "wait": 41, "code": None,
                                    "settled": "relay_busy"}
    w.round(40)
    assert len(w.asked()) == 1
    w.round(1)
    first, second = w.asked()
    assert first["command"] == second["command"] and first["id"] != second["id"]
    assert (first["job_number"], second["job_number"]) == (1, 2)
    assert len(w.view(job)["attempts"]) == 1 and w.att(job)["dispositions"]["device_answered"] is None


@pytest.mark.parametrize("said, wait", [
    ({"error": "rf-busy"}, 30), ({"error": "replay"}, 30), ({"error": "duty", "wait_s": 0}, 30),
    ({"error": "duty", "wait_s": True}, 30), ({"error": "duty", "wait_s": 2 ** 70}, 30),
    ({"error": "duty", "wait_s": 90000}, 3600), ({"error": "duty", "wait_s": 1}, 1)])
def test_how_long_a_busy_gateway_is_waited_for(b, said, wait):
    job = b.job()
    b.round()
    b.says(status="busy", **said)
    assert b.deliveries(job)[0]["wait"] == wait


@pytest.mark.parametrize("said, code", [
    ({"status": "invalid", "error": "too-large"}, "too-large"), ({"status": "unknown-op"}, "unknown-op"),
    ({"status": "invalid"}, "not-eligible"), ({"status": "unsupported-version"}, "not-eligible"),
    ({"status": "refused", "error": "unauthenticated"}, "not-eligible"),
    ({"status": "refused", "error": "replay"}, "not-eligible")])
def test_a_gateway_that_refused_is_not_asked_again_and_another_is(b, said, code):
    other = b.companion("other", "8b" * 32, "ee" * 16)
    b.devices[b.gw].connect("cloud")
    job = b.job()
    b.round()
    b.says(**said)
    assert b.deliveries(job)[0]["code"] == code and b.view(job)["state"] == "dispatched"
    b.round(60)
    assert len(b.asked()) == 1
    b.devices[other].connect("cloud")
    b.round()
    assert b.asked(other)[0]["command"] == b.asked()[0]["command"] and len(b.asked()) == 1


def test_a_gateway_whose_mark_is_higher_is_asked_again_above_it(w):
    """After its reboot a device refuses the next numbers up to its reserved mark: nothing ran."""
    job = w.job()
    w.round()
    w.says(status="refused", error="replay", mark=256)
    assert w.deliveries(job)[0]["wait"] == 1
    w.round(1)
    assert [a["job_number"] for a in w.asked()] == [1, 257]


@pytest.mark.parametrize("said", [{"status": "failed", "error": "duplicate"}, {"status": "ok"},
                                  {"status": "ok", "state": "applied"}])
def test_an_answer_that_does_not_say_what_became_of_it_leaves_the_delivery_uncertain(w, said):
    job, before = w.job(), w.ignored()
    w.round()
    w.says(**said)
    assert w.ignored() == before + 1 and w.deliveries(job)[0]["settled"] is None
    assert w.view(job)["state"] == "dispatched" and w.att(job)["dispositions"]["device_answered"] is None
    for _ in range(10):
        w.round(60)
    assert w.deliveries(job)[0]["settled"] == "deadline_passed" and len(w.asked()) == 1


def test_only_the_gateway_answers_its_rf_request_and_a_repeat_changes_nothing(b):
    job = b.job()
    b.round()
    ask = b.asked()[0]
    for by, result in (
            (b.rpt, {"request_id": ask["id"], "job_number": 1, **OK}),
            (b.dev, {"request_id": ask["id"], "job_number": 1, "status": "ok", "state": "applied"}),
            (b.gw, {"request_id": ask["id"], "job_number": 2, **OK})):
        before = b.ignored()
        b.sent_by(by, result)
        assert b.ignored() == before + 1 and b.deliveries(job)[0]["answer"] is None
    b.says(status="busy", error="duty", wait_s=41)
    b.says(**OK)
    assert b.deliveries(job)[0]["answer"] == "relay_busy" and b.att(job)["dispositions"]["transport_accepted"] is None


def test_a_gateway_never_answers_for_the_device(w):
    job = w.job()
    w.round()
    w.says(**OK)
    a = w.att(job)
    w.sent_by(w.gw, {"request_id": a["request_id"], "job_number": a["job_number"], "status": "ok", "state": "applied"})
    assert w.view(job)["state"] == "dispatched" and w.att(job)["dispositions"]["device_answered"] is None


def test_an_event_is_never_a_relay_answer(b):
    job = b.job()
    b.round()
    b.worker.event({"signed_by": b.gw, "request_id": b.asked()[0]["id"], "job_number": 1, **OK})
    assert b.deliveries(job)[0]["answer"] is None


# -- never sent twice --------------------------------------------------------------------------------------------------

def test_what_a_gateway_took_is_never_sent_again_by_any_route(w):
    job = w.job()
    w.round()
    w.says(**OK)
    for _ in range(14):
        w.round(60)
    assert len(w.asked()) == 1 and w.deliveries(job)[0]["settled"] == "deadline_passed"
    w.devices[w.dev].connect("cloud")  # its own link is back: only a status read, never the job again
    ops = []
    for _ in range(46):
        w.round(60)
        w.devices[w.dev].status()
        ops += [json.loads(r)["command"]["op"] for r in w.devices[w.dev].requests]
    assert "device.reboot" not in ops and "job.get" in ops
    assert w.view(job)["state"] == "unknown"


def test_a_gateway_that_goes_away_before_it_answers_may_have_transmitted(w):
    job = w.job()
    w.round()
    if w.link == "hold":
        w.held.close()
    else:
        w.devices[w.gw].vanish()
    w.worker.step()
    assert w.deliveries(job)[0]["settled"] is None  # not "ineligible", which says that nothing was sent
    w.devices[w.dev].connect("cloud")
    w.later(60)
    w.devices[w.dev].status()
    w.worker.step()
    assert w.devices[w.dev].requests == []


def test_a_gateways_link_that_refused_sent_nothing_and_the_job_stays_deliverable(b):
    job, real = b.job(), b.links["cloud"].publish

    def down(*a, **kw):
        raise LinkDown("cloud")
    b.links["cloud"].publish = down
    assert b.round() == [{"outcome": "refused", "reason": "link_down"}]
    assert b.deliveries(job)[0]["settled"] == "ineligible"
    b.links["cloud"].publish = real
    b.round(1)
    assert len(b.asked()) == 1 and b.asked()[0]["job_number"] == 2


def test_a_held_gateway_carries_one_request_at_a_time(world):
    w = world.on("hold")
    w.job()
    second = w.job()
    w.round()
    assert len(w.asked()) == 1 and w.view(second)["attempts"] == []
    w.says(**OK)
    w.round()
    assert len(w.asked()) == 2


def test_a_job_cancelled_while_its_gateway_was_busy_is_cancelled_when_that_is_known(b):
    job = b.job()
    b.round()
    assert b.store.cancel(b.owner, job).response["outcome"] != "not_found"
    assert b.view(job)["state"] == "dispatched"
    b.says(status="busy", error="duty", wait_s=41)
    assert b.view(job)["state"] == "cancelled"
    b.round(60)
    assert len(b.asked()) == 1


def test_a_gateways_answer_after_the_job_ended_moves_nothing(b):
    job = b.job()
    b.round()
    ask = b.asked()[0]
    b.later(3600)
    b.worker.step()
    assert b.view(job)["state"] == "unknown"
    b.says(ask=ask, status="busy", error="duty", wait_s=41)
    assert b.view(job)["state"] == "unknown" and b.deliveries(job)[0]["answer"] is None


def test_a_status_read_goes_over_the_relay_too(w):
    job = w.job()
    w.round()
    w.says(**OK)
    for _ in range(16):
        w.round(60)
    first, read = w.asked()
    assert json.loads(read["command"]["args"]["message"])["command"] == {
        "op": "job.get", "args": {"target_job_number": w.att(job)["job_number"]}}
    assert read["job_number"] == 2 and read["command"]["args"]["to"] == KEY["dev"]


def test_the_hourly_budget_of_a_gateway_holds(b):
    for _ in range(8):
        b.job()
    b.round()
    assert len(b.asked()) == 6
    b.round(3599)
    assert len(b.asked()) == 6


def test_a_gateways_job_numbers_are_shared_with_its_own_jobs(b):
    own = b.job(dev=b.gw)
    b.job()
    b.round()
    assert b.att(own)["job_number"] == 1
    assert [a["job_number"] for a in b.asked() if a["command"]["op"] == "rf.request"] == [2]


def test_a_request_the_signer_refuses_numbers_and_stores_nothing(b):
    real = b.env.sign

    def refuse(device, *a):
        if device == b.gw:
            raise SignerRefused("too_large", device)
        return real(device, *a)
    b.env.sign = refuse
    job = b.job()
    b.round()
    assert b.reqs() == [] and b.view(job)["attempts"] == []
    for table in ("jobs_relays", "jobs_deliveries", "jobs_device_numbers"):
        assert b.conn.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 0


def test_a_signed_request_in_a_signed_request_fits_the_brokers_bound():
    s = DeviceSigner(ManagerKey(b"\1" * 32), deployment_id="a" * 32, authority_revision=4294967295,
                     node_key=lambda d: "b" * 64, clock=lambda: 1_800_000_000)
    big = 4294967294
    for op, args, n in (("device.reboot", {}, big), ("status.get", {}, big), ("link.reset", {}, big),
                        ("job.get", {"target_job_number": big}, None), ("job.cancel", {"target_job_number": big}, big)):
        inner = s.sign("dev", "rq-999999999999", n, {"op": op, "args": args})
        assert len(inner) <= 1024
        s.sign("gw", "rq-999999999999", big, {"op": "rf.request", "args": {"to": "b" * 64, "message": inner}})


# -- the schema --------------------------------------------------------------------------------------------------------

def test_the_schema_holds_the_relay_rules(b):
    b.job()
    b.round()
    b.devices[b.dev].connect("cloud")
    b.job()
    b.round()
    for sql, why in (
            ("UPDATE jobs_relays SET request_seq = 9", "jobs_relay_is_fixed"),
            ("INSERT INTO jobs_relays VALUES (1, :gw, 9, 9)", "UNIQUE|jobs_relay"),
            ("INSERT INTO jobs_relays VALUES (2, :gw, 9, 9)", "jobs_relay_is_of_its_delivery"),
            ("INSERT INTO jobs_handovers VALUES (1, 2, 'broker')", "jobs_handover_on_another_transport")):
        with pytest.raises(sqlite3.IntegrityError, match=why):
            b.write(lambda c, q=sql: c.execute(q, {"gw": b.gw} if ":gw" in q else {}))


def test_step_8_down_and_up_keeps_the_other_handovers(b):
    b.devices[b.dev].connect("cloud")
    b.job()
    b.round()
    b.devices[b.dev].vanish()
    b.job()
    b.round()
    rows = "SELECT transport FROM jobs_handovers ORDER BY attempt_seq"
    assert b.conn.execute(rows).fetchall() == [("broker",), ("relay",)]
    jobs = next(m for m in MODULES if m.name == "jobs")
    M.down(b.conn, jobs, 7)
    assert b.conn.execute(rows).fetchall() == [("broker",)]
    with pytest.raises(sqlite3.IntegrityError):
        b.write(lambda c: c.execute("INSERT INTO jobs_handovers VALUES (2, 1, 'relay')"))
    M.up(b.conn, jobs)
    b.write(lambda c: c.execute("INSERT INTO jobs_handovers VALUES (2, 1, 'relay')"))
    assert b.conn.execute(rows).fetchall() == [("broker",), ("relay",)]
