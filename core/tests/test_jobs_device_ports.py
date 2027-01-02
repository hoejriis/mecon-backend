"""The job store's ``Authority`` and ``Reach`` ports read from the devices module (``jobs.device_ports``), against a real
SQLite core with every module at its head and real fleets, roles, devices and assignments.

Who may run a job (the fleet owner, the assigned user, the Backend itself; not a member, another fleet's owner, an
Instance Admin who owns nothing, a stranger or a disabled account), a revoked or lost device, a device the Backend
does not know, a device or a gateway moved to another fleet between two deliveries, a gateway of another fleet, a
blocked device halting re-delivery, the presence rule, and one job end to end through ``jobs.api.open_store``.

The core has no command that moves a device to another fleet or revokes it yet (device management is not built), so
those changes are written to the devices table by hand here, as the future commands will.
"""
from __future__ import annotations

import pytest

from devices_helpers import T0, account, assign, device, fleet, member, migrated, tx, unassign
from mecon_core.db import transaction
from mecon_core.devices import api as devices_api
from mecon_core.devices import store as devices_store
from mecon_core.jobs import api as jobs_api
from mecon_core.jobs import routes
from mecon_core.jobs.device_ports import DeviceAuthority, DeviceReach

REBOOT = {"op": "device.reboot", "args": {}}
STATUS = {"op": "status.get", "args": {}}


class Clock:
    def __init__(self, t: int) -> None:
        self.t = t

    def __call__(self) -> int:
        return self.t


class Signer:
    def __init__(self) -> None:
        self.signed: list[str] = []

    def sign(self, device: str, request_id: str, job_number: int | None, command: dict) -> str:
        assert request_id not in self.signed, "a request was signed twice"
        self.signed.append(request_id)
        return f"signed:{request_id}"


class World:
    """Two fleets: north (owner, co-owner, member, assignee) and south (its own owner), an Instance Admin who owns
    nothing, a stranger and a disabled assignee; a north Companion target, a north Companion gateway, a north
    Repeater, and a south Companion gateway."""

    def __init__(self, path: str) -> None:
        self.conn = migrated(path)
        c = self.conn
        with transaction(c):
            self.owner, self.coowner = account(c, "owner"), account(c, "coowner")
            self.member, self.user = account(c, "member"), account(c, "user")
            self.south_owner, self.admin = account(c, "southowner"), account(c, "admin", admin=True)
            self.stranger = account(c, "stranger")
        self.north = fleet(c, self.owner, "north")
        self.south = fleet(c, self.south_owner, "south")
        member(c, self.north, self.member)
        member(c, self.north, self.user)
        self.target = device(c, self.north, "companion", "target")
        self.gw = device(c, self.north, "companion", "gateway")
        self.rpt = device(c, self.north, "repeater", "repeater")
        self.south_gw = device(c, self.south, "companion", "south gateway")
        assign(c, self.target, self.user)
        self.clock = Clock(T0)
        self.signer = Signer()
        self.order: list[str] | None = None
        self.store = jobs_api.open_store(c, signer=self.signer, clock=self.clock, shuffle=self._shuffle)

    def _shuffle(self, ids: list) -> None:
        if self.order is not None:
            ids[:] = [d for d in self.order if d in ids] + [d for d in ids if d not in self.order]

    # -- the world changing between deliveries ----------------------------------------------------------------------

    def online(self, dev: str, up: bool = True, source: str = "device", broker: str = "b1") -> str:
        return tx(self.conn, devices_api.record_presence, dev, up, source, broker, self.clock.t)

    def move(self, dev: str, fleet_id: str) -> None:
        with transaction(self.conn):
            self.conn.execute("UPDATE devices_devices SET fleet_id = ? WHERE device_id = ?", (fleet_id, dev))

    def lifecycle(self, dev: str, value: str) -> None:
        with transaction(self.conn):
            self.conn.execute("UPDATE devices_devices SET lifecycle = ? WHERE device_id = ?", (value, dev))

    def later(self, s: int) -> None:
        self.clock.t += s

    def deliver(self, job: str = "job_1"):
        assert self.store.claim("w1", job).response["outcome"] == "claimed"
        return self.store.deliver("w1", job)

    def create(self, caller: str, command: dict = STATUS, dev: str | None = None, **extra):
        return self.store.create(caller, {"device": dev or self.target, "command": command, **extra})


@pytest.fixture
def w(tmp_path):
    world = World(str(tmp_path / "core.sqlite3"))
    yield world
    world.conn.close()


# -- Authority: the caller's right, the fleet, the blocked flag -------------------------------------------------------

def test_the_owner_a_co_owner_the_assigned_user_and_the_backend_have_a_right(w):
    a = DeviceAuthority(w.conn, w.clock)
    assert a.allowed(w.owner, w.target) and a.allowed(w.user, w.target) and a.allowed(jobs_api.BACKEND, w.target)
    assert not a.allowed(w.coowner, w.target)  # not an owner yet
    tx(w.conn, devices_store.grant_role, w.north, w.coowner, "owner", T0)
    assert a.allowed(w.coowner, w.target)
    assert a.role(w.target) == "companion" and a.role(w.rpt) == "repeater"


@pytest.mark.parametrize("who", ["member", "south_owner", "admin", "stranger"])
def test_no_one_else_has_a_right(w, who):
    a = DeviceAuthority(w.conn, w.clock)
    caller = getattr(w, who)
    assert not a.allowed(caller, w.target)
    r = w.create(caller)
    assert r.response == {"outcome": "error", "error": r.response["error"]} and r.response["error"]["code"] == \
        "not_found"
    assert w.store.views() == [] and w.signer.signed == []


def test_an_unknown_caller_string_and_an_unknown_device_are_refused(w):
    a = DeviceAuthority(w.conn, w.clock)
    assert not a.allowed("acc_nobody", w.target) and not a.allowed("", w.target)
    assert a.role("dev_nothere") is None and not a.allowed(w.owner, "dev_nothere")
    assert not a.allowed(jobs_api.BACKEND, "dev_nothere")
    assert w.create(w.owner, dev="dev_nothere").response["error"]["code"] == "not_found"


def test_a_disabled_assigned_user_and_an_unassigned_one_have_no_right(w):
    a = DeviceAuthority(w.conn, w.clock)
    unassign(w.conn, w.target)
    assert not a.allowed(w.user, w.target)
    assign(w.conn, w.target, w.user)
    with transaction(w.conn):
        w.conn.execute("UPDATE identity_accounts SET state = 'disabled', updated_at = ? WHERE account_id = ?",
                       (T0, w.user))
    assert not a.allowed(w.user, w.target)


@pytest.mark.parametrize("lifecycle", ["revoked", "lost"])
def test_a_revoked_or_lost_device_is_blocked_for_everyone(w, lifecycle):
    w.lifecycle(w.target, lifecycle)
    a = DeviceAuthority(w.conn, w.clock)
    for caller in (w.owner, w.user, jobs_api.BACKEND):
        assert not a.allowed(caller, w.target)
    assert a.role(w.target) == "companion"  # known, and blocked: the same not_found to the caller
    for caller in (w.owner, jobs_api.BACKEND):
        assert w.create(caller).response["error"]["code"] == "not_found"
    assert w.store.views() == []


def test_the_backend_runs_its_own_job_on_an_active_device(w):
    assert w.create(jobs_api.BACKEND).response == {"outcome": "created", "job_id": "job_1"}


# -- the authority before every delivery ------------------------------------------------------------------------------

def test_a_device_moved_to_another_fleet_between_two_deliveries_halts_re_delivery(w):
    w.online(w.target)
    w.create(w.owner, REBOOT)
    assert w.deliver().response["outcome"] == "delivered"
    w.move(w.target, w.south)  # the north owner's right goes with the fleet
    w.later(60)
    w.online(w.target)
    assert w.deliver().response == {"outcome": "halted"}
    assert w.store.views()[0]["redelivery_halted"] is True
    w.move(w.target, w.north)  # and it stays halted when the right returns
    w.later(60)
    assert w.deliver().response == {"outcome": "halted"}


def test_a_device_moved_away_before_its_first_delivery_refuses_the_job(w):
    w.online(w.target)
    w.create(w.owner, REBOOT)
    w.move(w.target, w.south)
    assert w.deliver().response == {"outcome": "refused"}
    v = w.store.views()[0]
    assert v["state"] == "refused" and v["outcome"]["reason"] == "authority" and w.signer.signed == []


def test_the_new_fleets_owner_may_create_once_the_device_moved(w):
    w.move(w.target, w.south)
    assert w.create(w.south_owner).response["outcome"] == "created"
    assert w.create(w.owner).response["error"]["code"] == "not_found"


def test_a_blocked_device_halts_re_delivery_and_stays_halted(w):
    w.online(w.target)
    w.create(w.user, REBOOT)
    assert w.deliver().response["outcome"] == "delivered"
    w.lifecycle(w.target, "revoked")
    w.later(60)
    w.online(w.target)
    assert w.deliver().response == {"outcome": "halted"}
    w.lifecycle(w.target, "active")
    w.later(60)
    assert w.deliver().response == {"outcome": "halted"}
    assert w.signer.signed == ["rq-1"]


def test_an_assignment_that_ends_halts_the_users_re_delivery(w):
    w.online(w.target)
    w.create(w.user, REBOOT)
    w.deliver()
    unassign(w.conn, w.target)
    w.later(60)
    w.online(w.target)
    assert w.deliver().response == {"outcome": "halted"}


def test_a_blocked_device_is_refused_at_signing(w):
    w.create(w.owner, REBOOT)
    w.store.claim("w1", "job_1")
    w.lifecycle(w.target, "lost")
    assert w.store.sign("w1", "job_1").response == {"outcome": "refused"} and w.signer.signed == []


# -- Reach: the device's facts ----------------------------------------------------------------------------------------

def test_the_reach_reports_a_devices_facts_from_its_records(w):
    r = DeviceReach(w.conn, w.clock)
    assert r.device(w.target) == {"fleet": w.north, "role": "companion", "node_key": None, "state": "active",
                                  "online": False, "owners": [w.owner], "owner": w.owner, "assigned": w.user}
    tx(w.conn, devices_store.grant_role, w.north, w.coowner, "owner", T0)
    d = r.device(w.rpt)
    assert d["owners"] == sorted([w.owner, w.coowner]) and d["owner"] is None and d["assigned"] is None
    assert d["role"] == "repeater"
    assert r.device("dev_nothere") is None  # this core has no contested or removed record: unknown is None
    assert r.sessions() == []
    unassign(w.conn, w.target)
    assert r.device(w.target)["assigned"] is None


@pytest.mark.parametrize("lifecycle", ["revoked", "lost"])
def test_a_revoked_or_lost_device_is_not_active(w, lifecycle):
    w.lifecycle(w.gw, lifecycle)
    assert DeviceReach(w.conn, w.clock).device(w.gw)["state"] == "revoked"


def test_the_gateway_order_is_the_targets_fleet_without_the_target(w):
    seen = []
    r = DeviceReach(w.conn, w.clock, shuffle=lambda ids: seen.append(list(ids)))
    assert sorted(r.gateways(w.target)) == sorted([w.gw, w.rpt])
    assert seen == [sorted([w.gw, w.rpt])]
    assert r.gateways("dev_nothere") == []
    assert sorted(DeviceReach(w.conn, w.clock).gateways(w.target)) == sorted([w.gw, w.rpt])  # the random order


# -- presence -------------------------------------------------------------------------------------------------------

def test_a_device_with_no_status_is_offline_and_nothing_is_sent(w):
    w.create(w.owner, STATUS)
    assert w.deliver().response == {"outcome": "waiting", "reason": "no_route"}
    assert w.store.views()[0]["attempts"][0]["deliveries"] == 0


def test_a_live_status_puts_the_device_online_until_it_is_stale(w):
    r = DeviceReach(w.conn, w.clock)
    assert w.online(w.target) == "recorded" and r.device(w.target)["online"] is True
    w.later(devices_api.PRESENCE_STALE_S)
    assert r.device(w.target)["online"] is True
    w.later(1)
    assert r.device(w.target)["online"] is False
    w.online(w.target)
    assert r.device(w.target)["online"] is True
    w.online(w.target, False)
    assert r.device(w.target)["online"] is False


def test_a_connectors_status_does_not_go_stale_and_its_offline_counts_at_once(w):
    r = DeviceReach(w.conn, w.clock)
    w.online(w.target, source="connector")
    w.later(10 * devices_api.PRESENCE_STALE_S)
    assert r.device(w.target)["online"] is True
    w.online(w.target, False, source="connector")
    assert r.device(w.target)["online"] is False


def test_a_late_offline_from_the_old_broker_never_overrides_the_new_online(w):
    r = DeviceReach(w.conn, w.clock)
    w.online(w.target, broker="b1")
    w.later(5)
    w.online(w.target, broker="b2")
    w.later(5)
    assert w.online(w.target, False, broker="b1") == "ignored"
    assert r.device(w.target)["online"] is True
    assert w.online(w.target, False, broker="b2") == "recorded"
    assert r.device(w.target)["online"] is False


def test_an_older_status_is_ignored(w):
    w.later(100)
    w.online(w.target)
    w.clock.t -= 50
    assert w.online(w.target, False) == "ignored"
    assert DeviceReach(w.conn, w.clock).device(w.target)["online"] is True


def test_a_status_for_an_unknown_device_or_a_bad_source_is_refused(w):
    with pytest.raises(devices_api.DevicesRefused):
        w.online("dev_nothere")
    with pytest.raises(ValueError):
        w.online(w.target, source="retained")
    with pytest.raises(ValueError):
        w.online(w.target, broker="")


# -- gateways: eligibility per delivery -------------------------------------------------------------------------------

def test_a_gateway_of_another_fleet_is_never_a_relay(w):
    w.online(w.south_gw)
    w.create(w.owner, REBOOT, via=w.south_gw)
    assert w.deliver().response == {"outcome": "route_refused", "reason": "ineligible"}
    w.online(w.gw)
    w.create(w.owner, REBOOT, via=w.gw)
    a = w.deliver("job_2")
    assert a.response["outcome"] == "delivered" and a.deliveries[0]["route"] == {"kind": "lora_relay", "via": w.gw}


def test_an_unnamed_relay_takes_only_an_eligible_gateway_of_the_fleet(w):
    for d in (w.gw, w.rpt, w.south_gw):
        w.online(d)
    w.order = [w.rpt, w.gw]  # a Repeater is not of a relay role; the Companion is next
    w.create(w.owner, REBOOT)
    assert w.deliver().deliveries[0]["route"] == {"kind": "lora_relay", "via": w.gw}


@pytest.mark.parametrize("lifecycle", ["revoked", "lost"])
def test_a_revoked_gateway_is_not_eligible(w, lifecycle):
    w.online(w.gw)
    w.lifecycle(w.gw, lifecycle)
    w.create(w.owner, REBOOT, via=w.gw)
    assert w.deliver().response == {"outcome": "route_refused", "reason": "ineligible"}


def test_an_offline_or_stale_gateway_is_not_eligible(w):
    w.create(w.owner, REBOOT, via=w.gw)
    assert w.deliver().response == {"outcome": "route_refused", "reason": "ineligible"}
    w.online(w.gw)
    w.later(devices_api.PRESENCE_STALE_S + 1)
    w.create(w.owner, REBOOT, via=w.gw)
    assert w.deliver("job_2").response == {"outcome": "route_refused", "reason": "ineligible"}


def test_a_gateway_moved_to_another_fleet_between_two_deliveries_is_not_used(w):
    w.online(w.gw)
    w.create(w.owner, REBOOT)
    first = w.deliver()
    assert first.deliveries[0]["route"] == {"kind": "lora_relay", "via": w.gw}
    w.store.relay_answer("dlv_1", "relay_refused", code="not-eligible")  # settled: another route may follow
    w.move(w.gw, w.south)
    w.later(60)
    w.online(w.gw)
    a = w.deliver()
    assert a.response == {"outcome": "waiting", "reason": "no_route"} and a.deliveries == []
    w.move(w.gw, w.north)
    w.online(w.target)
    a = w.deliver()
    # still the attempt's first: the gateway's refusal says nothing was transmitted
    assert a.response["outcome"] == "delivered" and a.deliveries[0]["route"] == {"kind": "direct", "via": None}
    assert a.deliveries[0]["bytes"] == first.deliveries[0]["bytes"] and w.signer.signed == ["rq-1"]


# -- end to end -------------------------------------------------------------------------------------------------------

def test_a_job_goes_through_sign_deliver_and_the_devices_answer(w):
    w.online(w.target)
    assert w.create(w.user, REBOOT).response == {"outcome": "created", "job_id": "job_1"}
    assert w.store.claim("w1", "job_1").response == {"outcome": "claimed"}
    assert w.store.sign("w1", "job_1").response == {"outcome": "signed", "attempt": "att_1"}
    a = w.store.deliver("w1", "job_1")
    assert a.response == {"outcome": "delivered", "attempt": "att_1", "delivery": 1}
    h = a.deliveries[0]
    assert (h["route"], h["request_id"], h["bytes"]) == ({"kind": "direct", "via": None}, "rq-1", "signed:rq-1")
    w.later(2)
    assert w.store.transport_ack("job_1", "att_1").response == {"outcome": "recorded"}
    w.later(1)
    r = w.store.device_answer({"signed_by": w.target, "request_id": "rq-1", "job_number": h["job_number"],
                               "status": "ok", "state": "applied"})
    assert r.response == {"outcome": "applied"}
    v = w.store.read(w.user, "job_1")
    assert v.job["state"] == "succeeded" and v.job["attempts"][0]["deliveries"] == 1
    assert w.store.read(w.owner, "job_1").response["error"]["code"] == "not_found"  # the creator's only
    assert w.signer.signed == ["rq-1"]


def test_the_dispatcher_built_by_the_core_asks_the_same_facts(w):
    d = jobs_api.open_dispatcher(w.conn, signer=w.signer, clock=w.clock)
    assert d.create(w.target, STATUS).response["outcome"] == "created"
    assert d.deliver("rq-1").response == {"outcome": "waiting", "reason": "no_route"}
    w.online(w.target)
    assert d.deliver("rq-1").response["outcome"] == "sent"


def test_any_owner_of_a_fleet_with_several_may_bridge_and_no_one_else():
    class OneDevice:
        def device(self, device):
            return {"fleet": "f", "role": "companion", "node_key": "nk", "state": "active", "online": False,
                    "owners": ["acc_a", "acc_b"], "owner": None, "assigned": None}

    s = {"session": "s1", "account": "acc_b", "link_node_key": "nk", "online": True}
    assert routes.bridge_ok(OneDevice(), s, "dev_1")
    assert not routes.bridge_ok(OneDevice(), {**s, "account": "acc_c"}, "dev_1")
