"""What starts the delivery of the Deployment's authority set (``jobs.authority_delivery``; contracts/device-dispatch/v1,
section 1.1), through the broker worker on the fake brokers of ``broker_world``: which device is read, which is updated
and which is left alone; an update that ended ``unknown`` settled by a read; the waits; and the switch in the config.
Every key is the firmware's public test key (valid nowhere) or generated here."""
from __future__ import annotations

import json
import logging
from dataclasses import replace

import pytest

from broker_world import TestOnlyEnvelopes, World
from devices_helpers import T0, device
from hold_world import NODE_KEY, FakeAgent
from mecon_core.config import ConfigError, parse
from mecon_core.db import transaction
from mecon_core.devices import api as devices_api
from mecon_core.federation import api as F
from mecon_core.jobs import api as jobs_api
from mecon_core.jobs import authority_delivery as AD
from mecon_core.jobs.hold import HoldTransport
from mecon_core.jobs.worker import BrokerWorker
from mecon_core.keyfile import write_seed_file
from test_federation_rotation import DEP, FW_ID, INSTANCE_A, INSTANCE_B, seed_of

GET, UPD = "deployment.get", "deployment.authority_update"


def holds(revision: int, epoch: int = 1, dep: str = FW_ID) -> dict:
    return {"state": "provisioned", "deployment_id": dep, "authority_epoch": epoch, "authority_revision": revision}


class Rig(World):
    """``World`` with the Deployment of the firmware's vectors in its database, its two devices enrolled, and the
    starter on. ``dev`` is online on ``cloud``; ``rpt`` is offline."""

    def __init__(self, tmp_path) -> None:
        super().__init__(str(tmp_path / "core.sqlite3"))
        keys = tmp_path / "keys"
        keys.mkdir(mode=0o700)
        self.root_file = str(keys / "root_key")
        write_seed_file(self.root_file, seed_of("dak epoch 1"))
        with transaction(self.conn):
            F.record_deployment(self.conn, DEP, "11" * 32, self.root().public_key, T0)
            F.ensure_first_set(self.conn, self.root(), DEP, INSTANCE_A, 1, T0)
            for i, (d, uid) in enumerate(self.env.ids.items()):
                self.conn.execute(IDENTITY, identity_values(d, uid, i))
        self.restart(1)
        self.attach("cloud", "proxy")
        self.devices[self.dev].connect("cloud")

    def root(self) -> F.RootKey:
        return F.load_root_key(self.root_file)

    def restart(self, revision: int) -> None:
        """The core started with ``signer.authority_revision`` = ``revision``."""
        self.authority = jobs_api.AuthorityDelivery(revision)
        self.worker = BrokerWorker(self.write, self.transport, signer=self.env, clock=self.clock,
                                   authority=self.authority)
        self.store = self.worker.store

    def add_member(self) -> F.HeldSet:
        """The operator's command issues the next set, revision 2, at the next root (epoch 2)."""
        return F.rotate_root(self.conn, self.root(), self.root_file, T0 + 1, members=[INSTANCE_A, INSTANCE_B])

    def says(self, record: dict, dev: str | None = None, at: int | None = None) -> None:
        self.write(lambda c: devices_api.record_authority(c, dev or self.dev, record,
                                                          self.clock.t if at is None else at))

    def record(self, dev: str | None = None) -> dict | None:
        return devices_api.authority_record(self.conn, dev or self.dev)

    def step(self, later: int = AD.EVERY_S) -> list[tuple[str, str]]:
        """``later`` seconds on, one round; the (op, device) of the jobs it made."""
        self.later(later)
        if self.devices[self.dev].on:
            self.devices[self.dev].status()
        before = len(self.store.views())
        self.worker.step()
        for link in self.links.values():
            link.accept()
        return [(v["command"]["op"], v["device"]) for v in self.store.views()[before:]]

    def last(self) -> dict:
        return self.store.views()[-1]

    def reply(self, **r) -> None:
        """The device's answer to the latest job's request."""
        v = self.last()
        body = {"request_id": v["attempts"][-1]["request_id"], "op": v["command"]["op"], "status": "ok", **r}
        self.devices[self.dev].send("resp", TestOnlyEnvelopes.answer(self.dev, body))


IDENTITY = ("INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, enrolment_id, "
            "usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)")


def identity_values(d: str, uid: str, i: int) -> tuple:
    return (d, uid, f"{i + 1:064x}", f"{i:032x}", "A" * 86 + "==", f"enr_{i:032x}", T0)


@pytest.fixture
def w(tmp_path):
    rig = Rig(tmp_path)
    yield rig
    rig.conn.close()


# ---- who is read, who is updated ----------------------------------------------------------------------------------------

def test_a_device_never_read_is_read_once_as_a_plain_request_and_its_record_is_kept(w):
    assert w.step() == [(GET, w.dev)]  # only the device a broker reaches
    sent = json.loads(w.reqs()[0]["payload"])
    assert sent == {"v": 1, "id": "rq-1", "op": GET, "args": {}} and w.env.signed == []
    assert w.step() == []  # one open job at a time
    w.reply(deployment=holds(1))
    assert w.last()["state"] == "succeeded"
    assert w.record() == {**holds(1), "seen_at": w.clock.t} and w.record(w.rpt) is None
    for _ in range(3):
        assert w.step(100_000) == []  # it holds the set: nothing more, however long


def test_a_device_that_only_its_armed_hold_reaches_is_read_over_the_hold(w):
    hold = HoldTransport(w.env, w.clock, lambda d: NODE_KEY, seen=w.transport.seen, lock=w.transport.lock)
    w.worker = BrokerWorker(w.write, w.transport, signer=w.env, clock=w.clock, authority=w.authority, hold=hold)
    w.store = w.worker.store
    a = FakeAgent(hold, w.rpt)  # offline on every broker
    a.hold_id = hold.attach(a.device, a.socket, None)
    w.says(holds(1))  # the device on the broker needs nothing
    assert w.step() == []  # attached is not armed
    hold.arm(a.hold_id)
    assert w.step() == [(GET, w.rpt)]
    assert [json.loads(r["wire"])["op"] for r in a.requests()] == [GET] and w.reqs() == []
    a.answer({"request_id": w.last()["attempts"][-1]["request_id"], "op": GET, "status": "ok", "deployment": holds(1)})
    assert w.last()["state"] == "succeeded" and w.record(w.rpt) == {**holds(1), "seen_at": w.clock.t}


def test_a_device_behind_gets_the_held_set_with_its_statements_and_is_then_left_alone(w):
    held = w.add_member()
    w.restart(2)
    w.says(holds(1))
    assert w.step() == [(UPD, w.dev)]
    args = json.loads(w.reqs()[0]["payload"])["args"]
    assert args["authority_set"] == held.authority_set and args["authority_set_sig"] == held.authority_set_sig
    assert [json.loads(r["rotation"])["from_epoch"] for r in args["rotations"]] == [1]
    w.reply(deployment=holds(2, 2))
    assert w.record() == {**holds(2, 2), "seen_at": w.clock.t}
    assert w.step(100_000) == []


def test_a_device_at_the_held_epoch_gets_no_statement(w):
    w.add_member()
    F.revoke_manager(w.conn, w.root(), F.instance_id_of(INSTANCE_B), T0 + 2)
    w.restart(3)
    w.says(holds(2, 2))
    assert w.step() == [(UPD, w.dev)] and "rotations" not in json.loads(w.reqs()[0]["payload"])["args"]


@pytest.mark.parametrize("revision", [2, 3])
def test_a_device_at_the_held_revision_or_above_gets_nothing(w, revision):
    w.add_member()
    w.restart(2)
    w.says(holds(revision, 2))
    assert w.step() == [] and w.step(200_000) == []


def test_a_set_this_core_does_not_sign_under_yet_is_not_delivered(w, caplog):
    caplog.set_level(logging.WARNING)
    w.says(holds(1))
    w.add_member()  # by the operator's command, while the core runs at revision 1
    assert w.step() == [] and w.step() == []
    assert sum("after a restart" in r.message for r in caplog.records) == 1
    w.restart(2)
    assert w.step() == [(UPD, w.dev)]


def test_without_a_held_set_nothing_starts(w):
    w.conn.execute("PRAGMA foreign_keys = OFF")
    for (t,) in w.conn.execute("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = "
                               "'federation_authority_sets'").fetchall():
        w.conn.execute(f"DROP TRIGGER {t}")
    w.conn.execute("DELETE FROM federation_authority_sets")
    assert w.step() == []


@pytest.mark.parametrize("record,why", [
    ({"state": "none"}, "record is none"), ({"state": "corrupt"}, "record is corrupt"),
    (holds(1, dep="ab" * 16), "foreign_deployment"), (holds(1, 5), "device_needs_cable")])
def test_a_device_the_backend_cannot_help_is_held_back_named_once_and_read_again_a_day_later(w, caplog, record, why):
    caplog.set_level(logging.WARNING)
    w.add_member()
    w.restart(2)
    w.says(record)
    assert w.step() == [] and w.step() == []
    assert [why in r.message for r in caplog.records if "no authority update" in r.message] == [True]
    assert w.step(AD.REREAD_S - 3 * AD.EVERY_S) == []
    assert w.step() == [(GET, w.dev)]
    w.reply(deployment=holds(1))  # a cable helped it in between
    assert w.step() == [(UPD, w.dev)]


def test_a_foreign_device_at_a_high_revision_is_held_back_too(w, caplog):
    caplog.set_level(logging.WARNING)
    w.says(holds(9, dep="ab" * 16))
    assert w.step() == [] and any("foreign_deployment" in r.message for r in caplog.records)


def test_a_revoked_device_is_neither_read_nor_updated(w):
    with transaction(w.conn):
        w.conn.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (w.dev,))
    assert w.step() == []
    with transaction(w.conn):
        assert w.authority.start(w.store, w.dev) is None  # nor when it was revoked after the look


def test_a_round_makes_at_most_five_jobs_and_looks_every_thirty_seconds(w):
    more = []
    for i in range(2, 9):
        d = device(w.conn, w.fleet, "repeater", f"r{i}")
        w.conn.execute(IDENTITY, identity_values(d, f"{i:032x}", i))
        more.append(d)
    reach = lambda d: d != w.rpt  # noqa: E731
    made = w.authority.round(w.worker._store, reach, w.clock.t)
    assert len(made) == AD.PER_ROUND == 5
    assert w.authority.round(w.worker._store, reach, w.clock.t + AD.EVERY_S - 1) == []
    assert len(w.authority.round(w.worker._store, reach, w.clock.t + AD.EVERY_S)) == 3
    assert {v["device"] for v in w.store.views()} == {w.dev, *more}


# ---- an uncertain update, and the waits -----------------------------------------------------------------------------------

def behind(w) -> None:
    w.add_member()
    w.restart(2)
    w.says(holds(1))


def test_an_update_that_ended_unknown_is_settled_by_a_read_and_not_by_a_second_update(w):
    behind(w)
    assert w.step() == [(UPD, w.dev)]
    w.reply(status="failed", error="storage")
    unknown = w.last()
    assert unknown["state"] == "unknown"
    assert w.step() == [(GET, w.dev)]
    w.reply(deployment=holds(2, 2))  # it had been applied
    assert w.record()["authority_revision"] == 2
    assert w.step(200_000) == []
    assert next(v for v in w.store.views() if v["id"] == unknown["id"])["state"] == "unknown"  # the job stays so


def test_an_unanswered_update_is_read_after_its_deadline(w):
    behind(w)
    w.step()
    assert w.step() == []  # nothing beside an open job
    assert w.step(3600) == [(GET, w.dev)] and w.store.views()[0]["state"] == "unknown"


def test_a_successful_update_that_gives_no_record_is_read(w):
    behind(w)
    w.step()
    w.reply()
    assert w.last()["state"] == "succeeded" and w.record()["authority_revision"] == 1
    assert w.step() == [(GET, w.dev)]


def test_an_update_that_did_not_help_waits_an_hour_and_then_twice_as_long(w):
    behind(w)
    for wait in (3600, 7200, 14400, 28800, 57600, 86400, 86400):
        assert w.step() == [(UPD, w.dev)]
        w.reply(status="refused", error="untrusted_authority_key")
        ended = w.clock.t
        assert w.step() == [(GET, w.dev)]
        w.reply(deployment=holds(1))
        assert w.step(ended + wait - AD.EVERY_S - w.clock.t) == []
    assert [AD.wait_s(n) for n in (0, 1, 2, 5, 6, 40)] == [0, 3600, 7200, 57600, 86400, 86400]


def test_a_new_set_does_not_wait_for_the_old_ones_failures(w):
    behind(w)
    w.step()
    w.reply(status="refused", error="bad_authority_set")
    w.step()
    w.reply(deployment=holds(1))
    assert w.step() == []
    F.revoke_manager(w.conn, w.root(), F.instance_id_of(INSTANCE_B), T0 + 2)
    w.restart(3)
    assert w.step() == [(UPD, w.dev)]


def test_a_read_the_device_refuses_waits_and_a_successful_one_clears_the_wait(w):
    assert w.step() == [(GET, w.dev)]
    w.reply(status="unknown-op")
    assert w.last()["state"] == "refused" and w.record() is None
    assert w.step(3599) == [] and w.step() == [(GET, w.dev)]
    w.reply(status="unknown-op")
    assert w.step(7199) == [] and w.step() == [(GET, w.dev)]
    w.reply(deployment=holds(1))
    assert w.record()["authority_revision"] == 1
    w.add_member()
    w.restart(2)
    w.step()
    w.reply(status="failed")
    assert w.step() == [(GET, w.dev)]
    w.reply(status="failed")
    assert w.step(3600) == [(GET, w.dev)]  # the first failure since a read that worked


def test_a_job_that_expired_unsent_does_not_count(w):
    with transaction(w.conn):
        assert w.authority.start(w.store, w.dev) == "job_1"
    w.devices[w.dev].vanish()
    w.later(700)
    w.worker.step()
    assert w.last()["state"] == "expired"
    w.devices[w.dev].connect("cloud")
    assert w.step() == [(GET, w.dev)]


def test_a_busy_device_is_asked_again_with_the_same_bytes(w):
    w.step()
    w.reply(status="busy", error="rate-limited")
    assert w.step(61) == [] and len(w.reqs()) == 2 and w.reqs()[0]["payload"] == w.reqs()[1]["payload"]
    w.reply(deployment=holds(1))
    assert w.record()["authority_revision"] == 1


def test_a_second_or_late_answer_does_not_change_the_record(w):
    w.step()
    w.reply(deployment=holds(1))
    w.reply(deployment=holds(7))
    assert w.record()["authority_revision"] == 1


def test_an_update_too_large_for_a_broker_makes_no_job_and_is_named_once(w, caplog, monkeypatch):
    caplog.set_level(logging.WARNING)
    behind(w)

    def too_large(*_a, **_k):
        raise F.AuthorityRefused("too_large")
    monkeypatch.setattr(F, "authority_update_request", too_large)
    assert w.step() == [] and w.step() == []
    assert sum("too_large" in r.message for r in caplog.records) == 1 and w.store.views() == []


def test_the_record_and_the_answer_commit_together(w, monkeypatch):
    w.step()

    def broken(*_a):
        raise RuntimeError("no write")
    monkeypatch.setattr(devices_api, "record_authority", broken)
    with pytest.raises(RuntimeError):
        w.worker.answer({"signed_by": w.dev, "request_id": "rq-1", "op": GET, "status": "ok", "deployment": holds(1)})
    assert w.last()["state"] == "dispatched"


# ---- the switch -----------------------------------------------------------------------------------------------------------

def test_a_worker_with_the_switch_off_starts_nothing(w):
    w.worker = BrokerWorker(w.write, w.transport, signer=w.env, clock=w.clock)
    w.store = w.worker.store
    assert w.step() == [] and w.reqs() == []


def config(deliver=None, broker=True) -> dict:
    d = {"config_version": 1, "storage": {"data_dir": "/x"},
         "signer": {"manager_key_file": "/k", "deployment_id": FW_ID, "authority_revision": 1},
         "deployment": {"root_key_file": "/r", "deployment_id": DEP}}
    if deliver is not None:
        d["deployment"]["deliver_updates"] = deliver
    if broker:
        d["broker"] = {"urls": ["mqtts://b.example.org:8883"], "login": "b", "credential_file": "/c"}
    return d


def test_the_switch_is_off_unless_set_and_needs_a_broker():
    assert parse(config()).deployment.deliver_updates is False
    assert parse(config(False, broker=False)).deployment.deliver_updates is False
    assert parse(config(True)).deployment.deliver_updates is True
    with pytest.raises(ConfigError, match="deliver_updates needs"):
        parse(config(True, broker=False))
    with pytest.raises(ConfigError):
        parse(config("yes"))


@pytest.mark.parametrize("on", [False, True])
def test_the_core_builds_the_starter_only_when_the_switch_is_on(tmp_path, on):
    from mecon_core.app import build_broker
    from mecon_core.config import DeploymentConfig, SignerConfig
    from mecon_core.service import Core
    from test_jobs_broker import broker_cfg, envelopes, make_cfg
    cfg = replace(make_cfg(tmp_path, broker=broker_cfg(tmp_path)), signer=SignerConfig("/k", FW_ID, 4),
                  deployment=DeploymentConfig("/r", DEP, deliver_updates=on))
    core = Core(cfg, clock=lambda: T0).open()
    try:
        svc = build_broker(core, envelopes(), link=lambda *_a: None)
        assert (svc.authority.revision == 4) if on else (svc.authority is None)
    finally:
        core.close()


# ---- what an answer to the read means ---------------------------------------------------------------------------------------

@pytest.mark.parametrize("r,kind", [
    ({"status": "ok", "deployment": holds(1)}, "final_success"),
    ({"status": "ok", "deployment": {"state": "none"}}, "final_success"),
    ({"status": "ok"}, None),
    ({"status": "ok", "deployment": {"state": "provisioned"}}, None),
    ({"status": "ok", "deployment": {**holds(1), "authority_epoch": 0}}, None),
    ({"status": "ok", "deployment": {**holds(1), "deployment_id": "x"}}, None),
    ({"status": "ok", "deployment": {"state": "none", "authority_epoch": 1}}, None),
    ({"status": "ok", "deployment": None}, None),
    ({"status": "refused", "deployment": holds(1)}, None),
    ({"status": "busy", "error": "marks"}, "busy"),
    ({"status": "failed"}, "nothing_ran"),
    ({"status": "refused", "error": "rate-limited"}, "nothing_ran"),
])
def test_an_answer_to_the_read_is_final_only_with_a_record_and_a_failed_read_changed_nothing(r, kind):
    from mecon_core.jobs.dispatch import classify
    assert classify(r, {"op": GET, "args": {}}, 2) == kind


def test_an_update_answer_with_an_ill_formed_record_is_ignored(w):
    behind(w)
    w.step()
    w.reply(deployment={**holds(2, 2), "authority_revision": 0})
    assert w.last()["state"] == "dispatched" and w.store.ignored_results() == 1
