"""Broker administration operations on enrolled devices (Issue #196): ``ensure_client`` repairs a device's missing
broker login through the same step enrolment runs, refuses what it must, and records the login; ``sweep`` counts the
gap. Made-up ids and passwords only."""
import pytest

from devices_helpers import T0, account, device, fleet, migrated, tx
from mecon_core.devices import broker_admin as BA
from mecon_core.devices import broker_ops as OPS
from mecon_core.devices import store
from mecon_core.devices.store import DevicesRefused
from test_broker_admin import FakeDynsec

PASSWORD = "made-up-device-password-9e51"
KEY_A = "0a1b2c3d" + "ab" * 28
KEY_B = "1a1b2c3d" + "cd" * 28
UID_A = "00112233445566778899aabbccddeeff"
UID_B = "ffeeddccbbaa99887766554433221100"
ACTOR = "local operator"


@pytest.fixture
def world(tmp_path):
    conn = migrated(str(tmp_path / "core.sqlite3"))
    owner = account(conn, "olga")
    flt = fleet(conn, owner)
    return conn, flt


def enrol(conn, flt, uid=UID_A, key=KEY_A, *, lifecycle="active", n=[0]):
    """An enrolled device written below the store, as an enrolment that stopped before the broker step leaves it."""
    n[0] += 1
    dev = device(conn, flt)
    conn.execute("INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, "
                 "enrolment_id, usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)",
                 (dev, uid, key, "0" * 32, "A" * 86 + "==", f"e-{n[0]}", T0))
    if lifecycle != "active":
        conn.execute("UPDATE devices_devices SET lifecycle = ? WHERE device_id = ?", (lifecycle, dev))
    return dev


def ops(conn, writer=True, password_for=lambda *_: PASSWORD):
    t = FakeDynsec()
    hook = BA.DeviceEnrolment(BA.DynsecAdmin(t, writer=writer), password_for)

    def read(fn):
        return fn(conn)

    def write(fn):
        return tx(conn, fn)
    return t, hook, read, write


def ensure(conn, hook, read, write, dev, now=T0 + 5):
    return OPS.ensure_client(read, write, hook, dev, now, ACTOR)


def rows(conn):
    return conn.execute("SELECT device_id, login, state, updated_at FROM devices_broker_logins").fetchall()


def audits(conn):
    return conn.execute("SELECT actor, action, device_id FROM devices_audit "
                        "WHERE action = 'broker_client_created'").fetchall()


def creates(t):
    return [c for c in t.commands() if c["command"] == "createClient"]


def refused(conn, hook, read, write, dev, code):
    with pytest.raises(DevicesRefused) as e:
        ensure(conn, hook, read, write, dev)
    assert e.value.code == code
    return e.value


def nothing_written(conn, t):
    assert rows(conn) == [] and audits(conn) == [] and t.clients == {}


# -- the repair ------------------------------------------------------------------------------------------------------

def test_repair_after_a_crash_creates_the_client_records_it_and_a_second_run_is_a_no_op(world):
    conn, flt = world
    dev = enrol(conn, flt)
    t, hook, read, write = ops(conn)
    assert OPS.sweep(read) == 1
    out = ensure(conn, hook, read, write, dev)
    assert out == {"result": "created", "login": "mecon-0a1b2c3d", "device_id": dev}
    assert t.clients["mecon-0a1b2c3d"]["roles"] == [{"rolename": BA.role_name(UID_A), "priority": 0}]
    assert rows(conn) == [(dev, "mecon-0a1b2c3d", "created", T0 + 5)]
    assert audits(conn) == [(ACTOR, "broker_client_created", dev)]
    assert OPS.sweep(read) == 0
    assert len(creates(t)) == 1
    again = ensure(conn, hook, read, write, dev, now=T0 + 9)
    assert again["result"] == "present" and len(creates(t)) == 1
    assert len(audits(conn)) == 1  # a no-op writes no audit entry
    assert rows(conn) == [(dev, "mecon-0a1b2c3d", "created", T0 + 9)]


def test_an_orphan_role_left_by_a_crashed_create_is_deleted_and_the_client_created(world):
    conn, flt = world
    dev = enrol(conn, flt)
    t, hook, read, write = ops(conn)
    t.roles[BA.role_name(UID_A)] = {"rolename": BA.role_name(UID_A), "acls": []}
    assert ensure(conn, hook, read, write, dev)["result"] == "created"
    cmds = [c["command"] for c in t.commands()]
    assert "deleteRole" in cmds and len(creates(t)) == 1
    assert "mecon-0a1b2c3d" in t.clients and len(audits(conn)) == 1


def test_a_client_that_exists_needs_no_password_source(world):
    conn, flt = world
    dev = enrol(conn, flt)
    t, hook, read, write = ops(conn)
    hook.enrolled(UID_A, KEY_A)
    t2, hook2, read2, write2 = ops(conn, password_for=None)
    t2.clients, t2.roles = t.clients, t.roles
    assert ensure(conn, hook2, read2, write2, dev)["result"] == "present"
    assert t2.commands() and not creates(t2) and rows(conn)[0][2] == "created"


# -- the refusals: nothing created, nothing recorded -------------------------------------------------------------------

def test_an_unknown_device_is_refused(world):
    conn, _ = world
    t, hook, read, write = ops(conn)
    refused(conn, hook, read, write, "dev_" + "0" * 32, "not_found")
    nothing_written(conn, t)
    assert t.payloads == []


def test_a_device_that_was_never_enrolled_is_refused(world):
    conn, flt = world
    dev = device(conn, flt)
    t, hook, read, write = ops(conn)
    refused(conn, hook, read, write, dev, "not_enrolled")
    nothing_written(conn, t)
    assert t.payloads == []


@pytest.mark.parametrize("lifecycle", ["revoked", "lost"])
def test_a_device_that_is_not_active_is_refused(world, lifecycle):
    conn, flt = world
    dev = enrol(conn, flt, lifecycle=lifecycle)
    t, hook, read, write = ops(conn)
    refused(conn, hook, read, write, dev, "device_revoked")
    nothing_written(conn, t)
    assert t.payloads == []


def test_another_devices_node_key_prefix_is_a_collision_that_names_the_other_device(world):
    conn, flt = world
    first = enrol(conn, flt)
    second = enrol(conn, flt, UID_B, "0a1b2c3d" + "ef" * 28)  # the same first 8 hex digits: the same login
    t, hook, read, write = ops(conn)
    e = refused(conn, hook, read, write, second, "client_id_collision")
    assert first in str(e) and second not in str(e)
    e = refused(conn, hook, read, write, first, "client_id_collision")
    assert second in str(e)
    nothing_written(conn, t)
    assert t.payloads == []


def test_a_login_the_broker_holds_for_another_role_is_a_collision(world):
    conn, flt = world
    dev = enrol(conn, flt)
    t, hook, read, write = ops(conn)
    t.clients["mecon-0a1b2c3d"] = {"username": "mecon-0a1b2c3d", "clientid": "mecon-0a1b2c3d",
                                   "roles": [{"rolename": BA.role_name(UID_B), "priority": 0}], "groups": []}
    e = refused(conn, hook, read, write, dev, "client_id_collision")
    assert "mecon-0a1b2c3d" in str(e) and BA.role_name(UID_B) in str(e)
    assert rows(conn) == [] and audits(conn) == [] and not creates(t)
    assert t.clients["mecon-0a1b2c3d"]["roles"][0]["rolename"] == BA.role_name(UID_B)  # untouched


def test_a_broker_login_with_no_role_is_a_collision_too(world):
    conn, flt = world
    dev = enrol(conn, flt)
    t, hook, read, write = ops(conn)
    t.clients["mecon-0a1b2c3d"] = {"username": "mecon-0a1b2c3d", "clientid": "x", "roles": [], "groups": []}
    e = refused(conn, hook, read, write, dev, "client_id_collision")
    assert "no role" in str(e) and rows(conn) == []


def test_a_core_without_the_writer_setting_is_refused_naming_it(world):
    conn, flt = world
    dev = enrol(conn, flt)
    t, hook, read, write = ops(conn, writer=False)
    e = refused(conn, hook, read, write, dev, "broker_refused")
    assert "not_admin_writer" in str(e)
    nothing_written(conn, t)
    assert not creates(t)


def test_a_missing_client_with_no_password_source_is_refused_before_any_create(world):
    conn, flt = world
    dev = enrol(conn, flt)
    t, hook, read, write = ops(conn, password_for=None)
    refused(conn, hook, read, write, dev, "no_password_source")
    nothing_written(conn, t)
    assert not [c for c in t.commands() if c["command"] not in ("getClient", "getRole")]


def test_a_refusal_of_the_port_names_its_code(world):
    conn, flt = world
    dev = enrol(conn, flt)
    t = FakeDynsec(fail_on="createClient")
    hook = BA.DeviceEnrolment(BA.DynsecAdmin(t, writer=True), lambda *_: PASSWORD)
    e = refused(conn, hook, lambda f: f(conn), lambda f: tx(conn, f), dev, "broker_refused")
    assert "create_failed" in str(e) and PASSWORD not in str(e) and rows(conn) == []


# -- the sweep --------------------------------------------------------------------------------------------------------

def test_the_sweep_counts_active_enrolled_devices_without_a_login_on_record(world):
    conn, flt = world
    t, hook, read, write = ops(conn)
    assert OPS.sweep(read) == 0
    a = enrol(conn, flt)
    b = enrol(conn, flt, UID_B, KEY_B)
    device(conn, flt)  # not enrolled: not counted
    assert OPS.sweep(read) == 2
    ensure(conn, hook, read, write, a)
    assert OPS.sweep(read) == 1 and store.devices_without_broker_login(conn) == [b]
    ensure(conn, hook, read, write, b)
    assert OPS.sweep(read) == 0


def test_the_sweep_does_not_count_a_revoked_device_or_one_in_another_state(world):
    conn, flt = world
    enrol(conn, flt, lifecycle="revoked")
    b = enrol(conn, flt, UID_B, KEY_B)
    t, hook, read, write = ops(conn)
    assert OPS.sweep(read) == 1
    store.record_broker_login(conn, b, "mecon-1a1b2c3d", "removal_pending", T0)
    assert OPS.sweep(read) == 1  # only ``created`` counts as a login
    store.record_broker_login(conn, b, "mecon-1a1b2c3d", "created", T0)
    assert OPS.sweep(read) == 0
    assert t.payloads == []  # the sweep never talks to the broker


def test_record_broker_login_is_an_upsert_and_refuses_an_unknown_state(world):
    conn, flt = world
    dev = enrol(conn, flt)
    store.record_broker_login(conn, dev, "mecon-0a1b2c3d", "created", 1)
    store.record_broker_login(conn, dev, "mecon-0a1b2c3d", "removed", 2)
    assert rows(conn) == [(dev, "mecon-0a1b2c3d", "removed", 2)]
    import sqlite3
    with pytest.raises(sqlite3.IntegrityError):
        store.record_broker_login(conn, dev, "mecon-0a1b2c3d", "bogus", 3)


# -- enrolment runs the same step ---------------------------------------------------------------------------------------

def test_a_confirmed_enrolment_creates_the_client_and_records_the_login(world):
    import asyncio
    from mecon_core.devices import api as devices_api
    from mecon_core.devices.http import administer_broker

    conn, flt = world
    dev = enrol(conn, flt)

    class Identity:
        def now(self):
            return T0 + 7

        async def read(self, fn):
            return fn(conn)

        async def write(self, fn):
            return tx(conn, fn)

    t, hook, _, _ = ops(conn)
    en = devices_api.Enrolments("peer-test", {})
    en.broker_enrolment = hook
    done = {"state": "completed", "device_id": dev}
    asyncio.run(administer_broker(Identity(), en, 200, done))
    assert "mecon-0a1b2c3d" in t.clients and rows(conn) == [(dev, "mecon-0a1b2c3d", "created", T0 + 7)]
    assert audits(conn) == []  # enrolment's own audit entry is the record; the repair command writes its own
    asyncio.run(administer_broker(Identity(), en, 409, done))  # not completed: nothing more happens
    assert len(creates(t)) == 1

    t2, hook2, _, _ = ops(conn, writer=False)  # a refusal leaves no row and does not raise
    other = enrol(conn, flt, UID_B, KEY_B)
    en.broker_enrolment = hook2
    asyncio.run(administer_broker(Identity(), en, 200, {"state": "completed", "device_id": other}))
    assert [r[0] for r in rows(conn)] == [dev]


# -- the startup sweep ----------------------------------------------------------------------------------------------

def start_with(tmp_path, broker_hook):
    from starlette.testclient import TestClient

    from helpers import make_cfg
    from identity_helpers import BASE_URL, ORIGIN, Clock, Recorder, key_file, token_file
    from mecon_core.app import create_app
    from mecon_core.config import IdentityConfig
    from mecon_core.devices import api as devices_api
    from mecon_core.identity import api as identity_api
    from mecon_core.service import Core

    clock = Clock(T0)
    core = Core(make_cfg(tmp_path), clock=clock).open()
    path, _ = token_file(tmp_path)
    cfg = IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                         hmac_key_file=key_file(tmp_path))
    ident = identity_api.Identity(core, cfg, mailer=Recorder(), clock=clock, sweep_s=3600)
    en = devices_api.Enrolments("peer-test", {})
    en.broker_enrolment = broker_hook
    return core, ident, en, create_app, TestClient


def in_core(core, fn):
    from mecon_core.devices import api as devices_api
    return core.writers[devices_api.MODULE.file].call(fn, timeout=60)


def test_the_start_logs_the_count_and_fixes_nothing(tmp_path, caplog):
    import logging

    core, ident, en, create_app, TestClient = start_with(tmp_path, SimpleHook())
    def seed(conn):  # inside the writer's own transaction
        flt = store.create_fleet(conn, "north", account(conn, "olga"), T0)
        dev = store.add_device(conn, flt, "companion", "handheld", T0)
        conn.execute("INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, "
                     "enrolment_id, usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, 'e-1', 0, 0, ?)",
                     (dev, UID_A, KEY_A, "0" * 32, "A" * 86 + "==", T0))
    in_core(core, seed)
    caplog.set_level(logging.INFO, logger="mecon_core.app")
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident, enrolments=en)):
        pass
    assert "broker sweep: 1 enrolled device(s) without a broker login" in caplog.text
    assert in_core(core, rows) == []
    core.close()


def test_a_failing_sweep_is_logged_and_does_not_stop_the_start(tmp_path, caplog, monkeypatch):
    import logging

    from mecon_core.devices import api as devices_api
    core, ident, en, create_app, TestClient = start_with(tmp_path, SimpleHook())

    def broken(conn):
        raise RuntimeError("boom")
    monkeypatch.setattr(devices_api, "devices_without_broker_login", broken)
    caplog.set_level(logging.INFO, logger="mecon_core.app")
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident, enrolments=en)) as client:
        assert client.get("/healthz").status_code == 200
    assert any(r.levelno == logging.ERROR and "broker sweep" in r.getMessage() for r in caplog.records)
    core.close()


def test_without_a_broker_hook_the_start_does_not_sweep(tmp_path, caplog):
    import logging
    core, ident, en, create_app, TestClient = start_with(tmp_path, None)
    caplog.set_level(logging.INFO, logger="mecon_core.app")
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident, enrolments=en)):
        pass
    assert "broker sweep" not in caplog.text
    core.close()


class SimpleHook:
    """Stands for a ``DeviceEnrolment``: the start only checks that one is set."""


def test_a_record_write_that_fails_after_the_broker_step_does_not_raise(world, caplog):
    """The enrolment is committed and answered; a login created but not recorded is the startup sweep's to count."""
    import asyncio
    import logging

    from mecon_core.devices import api as devices_api
    from mecon_core.devices.http import administer_broker

    conn, flt = world
    dev = enrol(conn, flt)
    t, hook, _, _ = ops(conn)
    en = devices_api.Enrolments("peer-test", {})
    en.broker_enrolment = hook

    class Identity:
        async def read(self, fn):
            return fn(conn)

        async def write(self, fn):
            raise RuntimeError("writer stopped")

        def now(self):
            return T0 + 7
    caplog.set_level(logging.ERROR)
    asyncio.run(administer_broker(Identity(), en, 200, {"state": "completed", "device_id": dev}))
    assert "mecon-0a1b2c3d" in t.clients and rows(conn) == [] and "not recorded" in caplog.text


def test_the_operator_commands_transport_has_its_own_client_id():
    from types import SimpleNamespace

    from mecon_core import app
    from mecon_core import config as C

    url = C.BrokerUrl("b.example.org:8883", "b.example.org", 8883, True, False)
    cfg = C.BrokerAdminConfig(url=url, login="core-admin", credential_file="/run/x", writer=True)
    core = SimpleNamespace(cfg=SimpleNamespace(broker_admin=cfg))
    assert app.build_broker_admin(core).transport.client_id == "core-admin"
    assert app.build_broker_admin(core, client_id="core-admin-cli").transport.client_id == "core-admin-cli"
