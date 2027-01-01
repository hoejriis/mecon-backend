"""The reads an operator's tool makes with an agent token (Issue #446): ``getJob``, ``listJobs``, ``getEnrolment`` and
``listEnrolments`` in the ``fleet`` area and ``getBrokerStatus`` in the ``admin`` area, on a core as ``serve`` builds it:
no ``DeviceJobs`` is handed to the app, so only the job reads are served.

Each route belongs to one area: a token without it is ``forbidden``, whatever else it holds. A token sees what its
account sees, and one that names a fleet nothing outside it. Every account, key and id is made up."""
from __future__ import annotations

import json

import pytest
from starlette.testclient import TestClient

from broker_world import BACKEND_CREDENTIAL, FakeBroker, FakeLink, TestOnlyEnvelopes
from devices_helpers import T0, account, device, enrolled, fleet, member, tx
from helpers import make_cfg
from identity_helpers import BASE_URL, ORIGIN, Clock, Recorder, Rig, key_file, token_file
from mecon_core import access
from mecon_core.app import build_broker, create_app
from mecon_core.config import BrokerConfig, BrokerUrl, IdentityConfig
from mecon_core.db import connect, transaction
from mecon_core.devices import api as devices_api
from mecon_core.identity import api as identity_api
from mecon_core.identity import store as istore
from mecon_core.jobs import api as jobs_api
from mecon_core.jobs import broker_status
from mecon_core.service import Core
from test_devices_enrolment import DEPLOYMENT

DM = "/device-management"
BROKERS = "/jobs/brokers/status"
FORBIDDEN = (403, {"code": "forbidden", "retryable": False})
NOT_FOUND = (404, {"code": "not_found", "retryable": False})
UID = "00112233445566778899aabbccddeeff"
FLEET_READS = ((f"{DM}/jobs/read", {"job_id": "job-1"}), (f"{DM}/jobs/list", {}),
               (f"{DM}/enrolments/read", {"enrolment_id": "enr-1"}), (f"{DM}/enrolments/list", {}))


class World:
    """``root``, an Instance Admin who owns the fleets ``north`` and ``south``; ``sam``, an owner of ``west``; ``mia``, a
    member of ``north``. Each owner has opened an enrolment in each fleet they own, and root has made a reboot of
    ``north``'s device."""

    def __init__(self, rig: Rig, svc) -> None:
        self.rig, self.svc = rig, svc
        self.c = c = connect(rig.core.path("core"))
        with transaction(c):
            self.root, self.sam = account(c, "root", admin=True), account(c, "sam")
            self.mia = account(c, "mia")
        self.north, self.south = fleet(c, self.root, "north", T0), fleet(c, self.root, "south", T0)
        self.west = fleet(c, self.sam, "west", T0)
        member(c, self.north, self.mia)
        self.dev = device(c, self.north, "companion", "one")
        with transaction(c):
            enrolled(c, self.dev, ["reboot"], self.root, uid=UID)
        self.sessions = {}
        self.enr = {name: self.open(who, f, to) for name, who, f, to in (
            ("north", self.root, self.north, self.mia), ("south", self.root, self.south, None),
            ("west", self.sam, self.west, None))}
        jobs = jobs_api.DeviceJobs("peer-a", clock=rig.clock)
        ref = access.CallerRef(**self.caller(self.root))
        p = tx(c, jobs.preview, ref, self.root, self.dev, {"operation": "device.reboot"})[1]
        self.job = tx(c, jobs.apply, ref, self.root, p["preview_id"], "k", p["confirm_token"])[1]["job"]["id"]

    def caller(self, who: str) -> dict:
        if who not in self.sessions:
            s = tx(self.c, istore.create_session, who, int(self.rig.clock()))
            self.sessions[who] = {"user_id": who, "session_ref": s.session_ref}
        return self.sessions[who]

    def open(self, who: str, fleet_id: str, to: str | None) -> dict:
        body = {"role": "companion", **({"assign_to": to} if to else {})}
        r = self.rig.post(f"{DM}/enrolments/create", {"caller": self.caller(who), "fleet_id": fleet_id,
                                                      "idempotency_key": fleet_id, "request": body})
        assert r.status_code == 201, r.text
        return r.json()

    def token(self, *areas: str, access: str = "read", fleet_id: str | None = None) -> dict:
        body = {"class": "agent", "label": "t", "binding": {"areas": list(areas), "access": access}}
        if fleet_id is not None:
            body["fleet_id"] = fleet_id
        r = self.rig.post("/tokens/mint", {"caller": self.caller(self.root), "token": body})
        assert r.status_code == 201, r.text
        return {"user_id": self.root, "session_ref": r.json()["token"]["id"]}

    def ask(self, caller: dict, path: str, **body) -> tuple[int, dict]:
        r = self.rig.post(path, {"caller": caller, **body})
        return r.status_code, r.json()

    def listed(self, caller: dict) -> tuple[list, list]:
        """The enrolments and the jobs the caller lists, by id."""
        e, j = self.ask(caller, f"{DM}/enrolments/list"), self.ask(caller, f"{DM}/jobs/list")
        assert e[0] == j[0] == 200
        return [x["enrolment_id"] for x in e[1]["enrolments"]], [x["id"] for x in j[1]["jobs"]]


@pytest.fixture
def w(tmp_path):
    clock = Clock(T0)
    cred = tmp_path / "broker-cred"
    cred.write_text(BACKEND_CREDENTIAL + "\n")
    cred.chmod(0o600)
    brokers = BrokerConfig(brokers=(BrokerUrl("cloud:8883", "cloud", 8883, True, False),
                                    BrokerUrl("spare:8883", "spare", 8883, True, False)),
                           login="backend-test", credential_file=str(cred), poll_s=3600)
    core = Core(make_cfg(tmp_path, broker=brokers), clock=clock).open()
    path, token = token_file(tmp_path)
    ident = identity_api.Identity(core, IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                                                       hmac_key_file=key_file(tmp_path)),
                                  mailer=Recorder(), clock=clock, sweep_s=3600)
    env = TestOnlyEnvelopes()
    env.ids = {}

    def link(url, cfg, transport):
        b = FakeBroker(url.name)
        b.add_login("backend-test", BACKEND_CREDENTIAL, "backend", [UID])
        made = FakeLink(b, transport)
        if url.name == "spare:8883":  # this one cannot be reached until a test starts it
            made.begin, made.start = made.start, lambda: transport.failed(url.name)
        return made

    svc = build_broker(core, jobs_api.Envelopes(env, env, env), link=link)
    svc.clock = svc.transport.clock = clock
    enrolments = devices_api.Enrolments("peer-test", DEPLOYMENT)
    app = create_app(core, close_on_shutdown=False, identity=ident, broker=svc, enrolments=enrolments)
    with TestClient(app) as client:
        world = World(Rig(core, ident, client, token, clock, Recorder()), svc)
        env.ids = {world.dev: UID}
        svc.transport.refresh()
        yield world
        world.c.close()
    core.close()


# -- the areas and the access -----------------------------------------------------------------------------------------

def test_each_route_opens_to_its_own_area_and_to_no_other(w):
    others = ("devices", "messaging", "send", "events", "observations")
    fleet_token, admin_token = w.token("fleet"), w.token("admin")
    without_fleet, without_admin = w.token("admin", *others), w.token("fleet", *others, access="write")
    for path, body in FLEET_READS:
        body = {"job_id": w.job} if "job_id" in body else body
        assert w.ask(fleet_token, path, **body)[0] == 200, path
        assert w.ask(admin_token, path, **body) == FORBIDDEN, path
        assert w.ask(without_fleet, path, **body) == FORBIDDEN, path
    assert w.ask(admin_token, BROKERS)[0] == 200
    assert w.ask(fleet_token, BROKERS) == FORBIDDEN
    assert w.ask(without_admin, BROKERS) == FORBIDDEN  # write access opens no area


def test_a_read_token_changes_nothing(w):
    before = w.c.execute("SELECT enrolment_id, state FROM devices_enrolments ORDER BY seq").fetchall()
    read = w.token("fleet", "admin")
    assert w.ask(read, f"{DM}/enrolments/create", fleet_id=w.north, idempotency_key="t",
                 request={"role": "repeater"}) == FORBIDDEN
    assert w.ask(read, f"{DM}/enrolments/cancel", job_id=w.enr["north"]["job_id"]) == FORBIDDEN
    assert w.c.execute("SELECT enrolment_id, state FROM devices_enrolments ORDER BY seq").fetchall() == before


def test_a_revoked_token_and_a_minter_no_longer_an_admin_read_nothing(w):
    t = w.token("fleet", "admin")
    tx(w.c, lambda c: c.execute("UPDATE identity_accounts SET instance_admin = 0 WHERE account_id = ?", (w.root,)))
    for path, body in (*FLEET_READS, (BROKERS, {})):
        status, answer = w.ask(t, path, **body)
        assert status in (401, 403) and answer["code"] in ("unauthenticated", "session_ended"), path


def test_the_job_changes_are_not_served(w):
    for path in ("previews/create", "previews/apply", "jobs/cancel"):
        assert w.rig.post(f"{DM}/{path}", {"caller": w.caller(w.root)}).status_code == 404, path


# -- what a caller sees -----------------------------------------------------------------------------------------------

def test_a_token_reads_what_its_account_may_and_nothing_of_anothers(w):
    t = w.token("fleet")
    n, s, west = (w.enr[k] for k in ("north", "south", "west"))
    assert w.listed(t) == w.listed(w.caller(w.root)) == (
        ["enr-seed-0", n["enrolment_id"], s["enrolment_id"]], [w.job, "job-seed-0", n["job_id"], s["job_id"]])
    status, job = w.ask(t, f"{DM}/jobs/read", job_id=w.job)
    assert (status, job["operation"], job["device_id"], job["state"]) == (200, "device.reboot", w.dev, "accepted")
    assert w.ask(t, f"{DM}/jobs/read", job_id=west["job_id"]) == NOT_FOUND  # an Instance Admin of no relation to it
    assert w.ask(t, f"{DM}/enrolments/read", enrolment_id=west["enrolment_id"]) == NOT_FOUND
    assert w.listed(w.caller(w.sam)) == ([west["enrolment_id"]], [west["job_id"]])


def test_a_token_that_names_a_fleet_reads_nothing_outside_it(w):
    t, s, n = w.token("fleet", fleet_id=w.south), w.enr["south"], w.enr["north"]
    assert w.listed(t) == ([s["enrolment_id"]], [s["job_id"]])
    for job in (w.job, n["job_id"]):
        assert w.ask(t, f"{DM}/jobs/read", job_id=job) == NOT_FOUND
    assert w.ask(t, f"{DM}/enrolments/read", enrolment_id=n["enrolment_id"]) == NOT_FOUND
    assert w.ask(t, f"{DM}/jobs/read", job_id=s["job_id"])[0] == 200
    assert w.ask(w.token("admin", fleet_id=w.south), BROKERS) == FORBIDDEN  # the whole Deployment's


def test_listed_enrolments_are_those_a_read_shows_and_carry_no_nonce(w):
    nonces = [e["binding_nonce"] for e in w.enr.values()]
    for who in (w.root, w.sam, w.mia):
        caller = w.caller(who)
        shown = {e["enrolment_id"]: e for e in w.ask(caller, f"{DM}/enrolments/list")[1]["enrolments"]}
        for e in w.enr.values():
            status, one = w.ask(caller, f"{DM}/enrolments/read", enrolment_id=e["enrolment_id"])
            assert (status == 200) == (e["enrolment_id"] in shown), (who, e["enrolment_id"])
            if status == 200:
                one.pop("binding_nonce", None)  # the enrolee's single read carries it
                assert shown[e["enrolment_id"]] == one
        assert not any(n in json.dumps(shown) for n in nonces)
    assert list(shown) == [w.enr["north"]["enrolment_id"]]  # mia, whom it names
    tx(w.c, lambda c: c.execute("DELETE FROM devices_fleet_roles WHERE account_id = ?", (w.mia,)))
    assert w.ask(w.caller(w.mia), f"{DM}/enrolments/list") == (200, {"enrolments": []})  # no longer of the fleet


def test_the_reads_open_no_job_store(w):
    """Opening a store is a boot, which would end the broker worker's leases."""
    boot = "SELECT value FROM jobs_counters WHERE name = 'boot'"
    before = w.c.execute(boot).fetchone()
    w.listed(w.token("fleet"))
    assert w.c.execute(boot).fetchone() == before


# -- the broker status ------------------------------------------------------------------------------------------------

def test_the_broker_status_is_what_the_sessions_say(w):
    t = w.token("admin")
    status, out = w.ask(t, BROKERS)
    cloud = {"id": "broker-1", "label": "cloud:8883", "role": "primary", "connectivity": "connected", "health": "ok",
             "last_report_at": T0, "devices": {"online": 0, "unknown": 0, "offline": 1}, "connected_since": T0,
             "subscriptions": 3}
    spare = {"id": "broker-2", "label": "spare:8883", "role": "secondary", "connectivity": "unreachable",
             "health": "down", "last_report_at": None, "devices": {"online": 0, "unknown": 1, "offline": 0},
             "connected_since": None, "subscriptions": 0}
    assert (status, out) == (200, {"brokers": [cloud, spare], "drops": dict.fromkeys(broker_status.DROPS, 0)})
    tx(w.c, devices_api.record_presence, w.dev, True, "device", "cloud:8883", T0)
    w.svc.transport.links["spare:8883"].begin()
    out = w.ask(t, BROKERS)[1]
    assert [b["devices"] for b in out["brokers"]] == [{"online": 1, "unknown": 0, "offline": 0},
                                                      {"online": 0, "unknown": 0, "offline": 1}]
    assert [b["connectivity"] for b in out["brokers"]] == ["connected", "connected"]
    w.rig.clock.advance(30)
    w.svc.transport.links["cloud:8883"].lose()
    w.rig.clock.advance(30)
    lost, kept = w.ask(t, BROKERS)[1]["brokers"]
    assert (lost["connectivity"], lost["health"], lost["last_report_at"], lost["connected_since"], lost["subscriptions"],
            lost["devices"]) == ("unreachable", "down", T0 + 30, None, 0, {"online": 0, "unknown": 1, "offline": 0})
    assert (kept["last_report_at"], kept["connected_since"]) == (T0 + 60, T0)


def test_a_status_from_before_the_session_and_a_retained_one_are_not_online(w):
    t, tr = w.token("admin"), w.svc.transport
    tx(w.c, devices_api.record_presence, w.dev, True, "connector", "cloud:8883", T0 - 1)
    assert w.ask(t, BROKERS)[1]["brokers"][0]["devices"] == {"online": 0, "unknown": 0, "offline": 1}
    tr.message("cloud:8883", f"mecon/{UID}/status", b'{"online":true}', True)
    assert w.ask(t, BROKERS)[1]["brokers"][0]["devices"] == {"online": 0, "unknown": 1, "offline": 0}
    w.rig.clock.advance(601)
    assert w.ask(t, BROKERS)[1]["brokers"][0]["devices"] == {"online": 0, "unknown": 0, "offline": 1}


def test_each_drop_is_counted_under_its_name_and_the_answer_names_no_device(w):
    tr = w.svc.transport
    tr.message("cloud:8883", "mecon/" + "f" * 32 + "/status", b"{}", False)
    tr.message("cloud:8883", f"mecon/{UID}/status", b"not json", False)
    tr.message("cloud:8883", f"mecon/{UID}/status", b"[]", False)
    out = w.ask(w.token("admin"), BROKERS)[1]
    assert {k: v for k, v in out["drops"].items() if v} == {"unknown_device": 1, "bad_status": 2}
    text = json.dumps(out)
    assert UID not in text and w.dev not in text and BACKEND_CREDENTIAL not in text and "backend-test" not in text


def test_every_counter_of_the_transport_is_in_the_answer():
    import inspect
    import re

    from mecon_core.jobs import broker
    src = inspect.getsource(broker)
    assert set(re.findall(r'self\.(?:count|drop)\("(\w+)"\)', src)) == set(broker_status.DROPS)


def test_only_an_instance_admin_reads_the_broker_status(w):
    for who in (w.sam, w.mia):
        assert w.ask(w.caller(who), BROKERS) == FORBIDDEN
    assert w.ask(w.caller(w.root), BROKERS)[0] == 200


def test_a_core_without_a_broker_lists_none(w):
    assert broker_status.status(w.c, None, T0) == {"brokers": [], "drops": dict.fromkeys(broker_status.DROPS, 0)}
