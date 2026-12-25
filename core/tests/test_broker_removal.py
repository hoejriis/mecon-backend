"""Removing a revoked or removed device's broker login: marked pending in the caller's transaction, removed outside
it, kept pending and retried when the broker is down, never blocking the revocation. Made-up ids and passwords only."""
import json
import logging

import pytest

from devices_helpers import T0
from mecon_core.devices import broker_admin as BA
from mecon_core.devices import broker_ops as OPS
from mecon_core.devices import store
from mecon_core.devices.store import DevicesRefused
from test_broker_ops import ACTOR, KEY_A, KEY_B, UID_A, UID_B, enrol, ensure, ops, rows, world  # noqa: F401

LOGIN_A, LOGIN_B = "mecon-0a1b2c3d", "mecon-1a1b2c3d"


def removal_audits(conn):
    return conn.execute("SELECT actor, action, device_id FROM devices_audit "
                        "WHERE action = 'broker_login_removed' ORDER BY seq").fetchall()


def deletes(t):
    return [c["command"] for c in t.commands() if c["command"].startswith("delete")]


def with_login(world, **kw):
    """An enrolled device whose login was created through the port and recorded."""
    conn, flt = world
    dev = enrol(conn, flt, **kw)
    t, hook, read, write = ops(conn)
    ensure(conn, hook, read, write, dev)
    return conn, flt, dev, t, hook, read, write


def revoke(conn, dev):
    """What the revoke operation does to the record before the login is retired."""
    conn.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (dev,))


def retire(conn, hook, read, write, dev, now=T0 + 20):
    return OPS.retire_login(read, write, hook, dev, now, ACTOR)


def test_an_active_devices_login_is_never_retired(world):
    """The operator path refuses an active device by name: deleting its login would lock a live device out. Nothing
    is sent to the broker and the row stays ``created``."""
    conn, flt, dev, t, hook, read, write = with_login(world)
    sent = len(t.payloads)
    with pytest.raises(DevicesRefused) as e:
        retire(conn, hook, read, write, dev)
    assert e.value.code == "device_active" and dev in str(e.value)
    assert len(t.payloads) == sent and rows(conn)[0][2] == "created" and removal_audits(conn) == []
    assert LOGIN_A in t.clients
    revoke(conn, dev)
    assert retire(conn, hook, read, write, dev) == "removed"


def test_a_created_login_is_marked_pending_and_removed(world):
    conn, flt, dev, t, hook, read, write = with_login(world)
    revoke(conn, dev)
    assert retire(conn, hook, read, write, dev) == "removed"
    assert deletes(t) == ["deleteClient", "deleteRole"] and t.clients == {} and t.roles == {}
    assert rows(conn) == [(dev, LOGIN_A, "removed", T0 + 20)]  # the login stays on the row
    assert removal_audits(conn) == [(ACTOR, "broker_login_removed", dev)]
    assert store.device_facts(conn, dev, T0 + 20)["broker_login"] == "removed"


def test_a_broker_that_is_down_leaves_the_login_pending_and_the_retry_removes_it(world, caplog):
    conn, flt, dev, t, hook, read, write = with_login(world)
    revoke(conn, dev)
    up = t.request

    def down(payload, correlation):
        raise BA.BrokerAdminError("timeout", "the broker did not answer")
    t.request = down
    caplog.set_level(logging.WARNING)
    assert retire(conn, hook, read, write, dev) == "removal_pending"  # no exception
    assert rows(conn) == [(dev, LOGIN_A, "removal_pending", T0 + 20)] and removal_audits(conn) == []
    assert store.device_facts(conn, dev, T0 + 21)["broker_login"] == "removal_pending"
    assert caplog.text.count("stays removal_pending") == 1
    assert OPS.remove_pending_logins(read, write, hook, T0 + 30, ACTOR) == {"removed": 0, "pending": 1}
    assert caplog.text.count("stays removal_pending") == 2  # once per row per run
    t.request = up
    assert OPS.remove_pending_logins(read, write, hook, T0 + 40, ACTOR) == {"removed": 1, "pending": 0}
    assert rows(conn) == [(dev, LOGIN_A, "removed", T0 + 40)] and len(removal_audits(conn)) == 1
    assert t.clients == {} and t.roles == {}


def test_a_hook_that_raises_is_a_pending_login_not_an_error(world):
    conn, flt, dev, t, hook, read, write = with_login(world)
    revoke(conn, dev)

    class Raising:
        def removed(self, uid, key):
            raise RuntimeError("boom")
    assert retire(conn, Raising(), read, write, dev) == "removal_pending"
    assert rows(conn)[0][2] == "removal_pending"


def test_a_second_retire_on_a_removed_login_sends_nothing(world):
    conn, flt, dev, t, hook, read, write = with_login(world)
    revoke(conn, dev)
    assert retire(conn, hook, read, write, dev) == "removed"
    sent = len(t.payloads)
    assert retire(conn, hook, read, write, dev, now=T0 + 99) == "none"
    assert len(t.payloads) == sent and rows(conn) == [(dev, LOGIN_A, "removed", T0 + 20)]
    assert len(removal_audits(conn)) == 1


def test_a_core_that_does_not_write_to_the_broker_refuses_a_removal_by_name(world):
    """Without ``writer = true`` the port refuses every delete; the operation says so (``broker_refused``) instead of
    reporting a login "pending" that this core could never clear. Nothing is marked or sent."""
    conn, flt, dev, t, hook, read, write = with_login(world)
    revoke(conn, dev)
    reader = BA.DeviceEnrolment(BA.DynsecAdmin(t, writer=False), None)
    sent = len(t.payloads)
    for call in (lambda: OPS.retire_login(read, write, reader, dev, T0 + 20, ACTOR),
                 lambda: OPS.remove_pending_logins(read, write, reader, T0 + 20, ACTOR)):
        with pytest.raises(DevicesRefused) as e:
            call()
        assert e.value.code == "broker_refused" and "not_admin_writer" in str(e.value)
    assert len(t.payloads) == sent and rows(conn)[0][2] == "created" and LOGIN_A in t.clients
    assert retire(conn, hook, read, write, dev) == "removed"  # the writer removes it


def test_mark_login_removal_has_nothing_to_mark_without_a_login_or_after_removal(world):
    conn, flt = world
    dev = enrol(conn, flt)
    t, hook, read, write = ops(conn)
    assert write(lambda c: OPS.mark_login_removal(c, dev, T0 + 1)) is None and rows(conn) == []
    assert write(lambda c: OPS.mark_login_removal(c, "dev_" + "0" * 32, T0 + 1)) is None  # no such device: no raise
    write(lambda c: store.record_broker_login(c, dev, LOGIN_A, "removed", T0 + 2))
    assert write(lambda c: OPS.mark_login_removal(c, dev, T0 + 3)) is None
    assert rows(conn) == [(dev, LOGIN_A, "removed", T0 + 2)]
    write(lambda c: store.record_broker_login(c, dev, LOGIN_A, "created", T0 + 4))
    assert write(lambda c: OPS.mark_login_removal(c, dev, T0 + 5)) == LOGIN_A
    assert write(lambda c: OPS.mark_login_removal(c, dev, T0 + 6)) == LOGIN_A  # pending stays pending
    assert rows(conn) == [(dev, LOGIN_A, "removal_pending", T0 + 6)]
    assert t.payloads == []  # marking never calls the broker


def test_remove_pending_logins_touches_only_pending_rows_and_respects_the_limit(world):
    conn, flt = world
    a = enrol(conn, flt, UID_A, KEY_A)
    b = enrol(conn, flt, UID_B, KEY_B)
    c3 = enrol(conn, flt, "00" * 16, "2a1b2c3d" + "ee" * 28)
    t, hook, read, write = ops(conn)
    for dev, login, state, at in [(a, LOGIN_A, "removal_pending", T0 + 2), (b, LOGIN_B, "removal_pending", T0 + 1),
                                  (c3, "mecon-2a1b2c3d", "created", T0)]:
        write(lambda c, args=(dev, login, state, at): store.record_broker_login(c, *args))
    out = OPS.remove_pending_logins(read, write, hook, T0 + 9, ACTOR, limit=1)
    assert out == {"removed": 1, "pending": 1}
    assert dict((r[0], r[2]) for r in rows(conn)) == {a: "removal_pending", b: "removed", c3: "created"}  # oldest first
    out = OPS.remove_pending_logins(read, write, hook, T0 + 10, ACTOR)
    assert out == {"removed": 1, "pending": 0}
    assert dict((r[0], r[2]) for r in rows(conn)) == {a: "removed", b: "removed", c3: "created"}
    assert OPS.remove_pending_logins(read, write, hook, T0 + 11, ACTOR) == {"removed": 0, "pending": 0}
    assert len(removal_audits(conn)) == 2


def test_a_client_the_broker_no_longer_has_counts_as_removed(world):
    conn, flt, dev, t, hook, read, write = with_login(world)
    revoke(conn, dev)
    t.clients.clear()
    t.roles.clear()
    assert hook.removed(UID_A, KEY_A) is True
    assert retire(conn, hook, read, write, dev) == "removed"
    assert rows(conn)[0][2] == "removed" and len(removal_audits(conn)) == 1


def test_a_broker_that_refuses_both_deletes_leaves_the_login_pending(world):
    """Only the plugin's own not-found answers mean gone. Two other errors (an admin without the right, a plugin fault)
    are a failed delete: the login stays pending and live on the broker, never recorded removed."""
    conn, flt, dev, t, hook, read, write = with_login(world)
    revoke(conn, dev)
    up = t.request

    def refusing(payload, correlation):
        cs = json.loads(payload)["commands"]
        return json.dumps({"responses": [{"command": c["command"], "correlationData": correlation,
                                          "error": "Internal error"} for c in cs]}).encode()
    t.request = refusing
    assert hook.remove_login(UID_A, KEY_A) == "delete_failed"
    assert retire(conn, hook, read, write, dev) == "removal_pending"
    assert rows(conn)[0][2] == "removal_pending" and removal_audits(conn) == [] and LOGIN_A in t.clients
    t.request = up
    t.clients.clear()  # the client is already gone, the role is not: one call finishes the job
    assert hook.remove_login(UID_A, KEY_A) == "removed" and t.roles == {}


def test_a_failed_attempt_moves_the_login_behind_the_others(world):
    conn, flt = world
    a = store.add_device(conn, flt, "companion", "x", T0)  # no identity row: its removal fails every time
    b = enrol(conn, flt, UID_B, KEY_B)
    t, hook, read, write = ops(conn)
    write(lambda c: store.record_broker_login(c, a, LOGIN_A, "removal_pending", T0 + 1))
    write(lambda c: store.record_broker_login(c, b, LOGIN_B, "removal_pending", T0 + 2))
    assert OPS.remove_pending_logins(read, write, hook, T0 + 9, ACTOR, limit=1) == {"removed": 0, "pending": 2}
    assert dict((r[0], r[3]) for r in rows(conn)) == {a: T0 + 9, b: T0 + 2}  # the failed row goes to the back
    assert OPS.remove_pending_logins(read, write, hook, T0 + 10, ACTOR, limit=1) == {"removed": 1, "pending": 1}
    assert dict((r[0], r[2]) for r in rows(conn)) == {a: "removal_pending", b: "removed"}


def test_an_unreachable_broker_stops_the_round_after_one_request(world, caplog):
    conn, flt = world
    a = enrol(conn, flt, UID_A, KEY_A)
    b = enrol(conn, flt, UID_B, KEY_B)
    t, hook, read, write = ops(conn)
    for dev, login in ((a, LOGIN_A), (b, LOGIN_B)):
        write(lambda c, d=dev, lg=login: store.record_broker_login(c, d, lg, "removal_pending", T0))
    calls = []

    def down(payload, correlation):
        calls.append(1)
        raise BA.BrokerAdminError("transport", "the broker could not be reached")
    t.request = down
    caplog.set_level(logging.WARNING)
    assert OPS.remove_pending_logins(read, write, hook, T0 + 5, ACTOR) == {"removed": 0, "pending": 2}
    assert len(calls) == 1 and "the round stops" in caplog.text
    assert OPS.remove_pending_logins(read, write, hook, T0 + 6, ACTOR, stop=lambda: True) == {"removed": 0, "pending": 2}
    assert len(calls) == 1  # a stopping core sends nothing


def test_a_created_login_of_a_device_that_is_no_longer_active_is_removed_by_the_retry(world):
    conn, flt = world
    active = enrol(conn, flt, UID_A, KEY_A)
    revoked = enrol(conn, flt, UID_B, KEY_B)
    t, hook, read, write = ops(conn)
    ensure(conn, hook, read, write, active)
    ensure(conn, hook, read, write, revoked)
    conn.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (revoked,))  # the race
    assert OPS.remove_pending_logins(read, write, hook, T0 + 30, ACTOR) == {"removed": 1, "pending": 0}
    assert dict((r[0], r[2]) for r in rows(conn)) == {active: "created", revoked: "removed"}
    assert LOGIN_A in t.clients and LOGIN_B not in t.clients
    assert removal_audits(conn) == [(ACTOR, "broker_login_removed", revoked)]


def test_a_device_without_an_identity_stays_pending(world):
    conn, flt = world
    dev = store.add_device(conn, flt, "companion", "x", T0)
    t, hook, read, write = ops(conn)
    write(lambda c: store.record_broker_login(c, dev, LOGIN_A, "removal_pending", T0))
    assert OPS.remove_pending_logins(read, write, hook, T0 + 1, ACTOR) == {"removed": 0, "pending": 1}
    assert t.payloads == []


def test_device_facts_reports_the_login_state(world):
    conn, flt = world
    dev = enrol(conn, flt)
    assert store.device_facts(conn, dev, T0)["broker_login"] is None
    for state in ("created", "removal_pending", "removed"):
        conn.execute("INSERT INTO devices_broker_logins (device_id, login, state, updated_at) VALUES (?, ?, ?, ?) "
                     "ON CONFLICT (device_id) DO UPDATE SET state = excluded.state", (dev, LOGIN_A, state, T0))
        assert store.device_facts(conn, dev, T0)["broker_login"] == state
    assert store.device_facts(conn, "dev_" + "0" * 32, T0) is None


# -- the periodic retry in the app ---------------------------------------------------------------------------------

def test_the_serving_core_retries_pending_removals_and_stops_cleanly(tmp_path, monkeypatch, caplog):
    import test_broker_ops as TBO

    monkeypatch.setenv("MECON_BROKER_RETRY_S", "0.05")
    core, ident, en, create_app, TestClient = TBO.start_with(tmp_path, None)
    t = TBO.FakeDynsec()
    en.broker_enrolment = BA.DeviceEnrolment(BA.DynsecAdmin(t, writer=True), None)

    def seed(conn):
        flt = store.create_fleet(conn, "north", TBO.account(conn, "olga"), T0)
        dev = store.add_device(conn, flt, "companion", "handheld", T0)
        conn.execute("INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, "
                     "enrolment_id, usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, 'e-1', 0, 0, ?)",
                     (dev, UID_A, KEY_A, "0" * 32, "A" * 86 + "==", T0))
        store.record_broker_login(conn, dev, LOGIN_A, "removal_pending", T0)
        return dev
    dev = TBO.in_core(core, seed)
    caplog.set_level(logging.INFO, logger="mecon_core.app")
    import time
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident, enrolments=en)):
        # The task commits the row, then logs its summary once the thread hands back: wait for both before the
        # client exits (which cancels the task), or a loaded runner shows the row without the line.
        summary = "broker login removal: 1 removed, 0 pending"
        end = time.monotonic() + 10
        while time.monotonic() < end and (TBO.in_core(core, rows)[0][2] != "removed" or summary not in caplog.text):
            time.sleep(0.05)
    assert TBO.in_core(core, rows)[0][:3] == (dev, LOGIN_A, "removed")  # removed by the task, not by a call
    assert summary in caplog.text
    assert [r for r in caplog.records if r.levelno >= logging.ERROR] == []
    core.close()


def test_a_core_without_the_writer_setting_starts_no_retry_task(tmp_path, monkeypatch, caplog):
    import test_broker_ops as TBO

    monkeypatch.setenv("MECON_BROKER_RETRY_S", "0.05")
    core, ident, en, create_app, TestClient = TBO.start_with(tmp_path, None)
    t = TBO.FakeDynsec()
    en.broker_enrolment = BA.DeviceEnrolment(BA.DynsecAdmin(t, writer=False), None)

    def seed(conn):
        flt = store.create_fleet(conn, "north", TBO.account(conn, "olga"), T0)
        dev = store.add_device(conn, flt, "companion", "handheld", T0)
        store.record_broker_login(conn, dev, LOGIN_A, "removal_pending", T0)
        return dev
    TBO.in_core(core, seed)
    caplog.set_level(logging.INFO)
    import time
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident, enrolments=en)) as client:
        time.sleep(0.3)
        assert client.get("/healthz").status_code == 200
    assert TBO.in_core(core, rows)[0][2] == "removal_pending" and t.payloads == []  # left to the writer
    assert "not_admin_writer" not in caplog.text and "broker login removal" not in caplog.text
    core.close()


def test_a_failing_retry_round_is_logged_and_the_start_goes_on(tmp_path, monkeypatch, caplog):
    import test_broker_ops as TBO
    from mecon_core.devices import api as devices_api

    monkeypatch.setenv("MECON_BROKER_RETRY_S", "0.05")
    monkeypatch.setattr(devices_api, "broker_remove_pending_logins", lambda *a, **k: 1 / 0)
    core, ident, en, create_app, TestClient = TBO.start_with(tmp_path, TBO.SimpleHook())
    import time
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident, enrolments=en)) as client:
        time.sleep(0.3)
        assert client.get("/healthz").status_code == 200
    assert sum("broker login removal failed" in r.getMessage() for r in caplog.records) >= 2  # it kept trying
    core.close()
