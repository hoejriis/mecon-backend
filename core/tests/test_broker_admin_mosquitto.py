"""The broker administration port (Issue #19) against a real mosquitto with the dynamic-security plugin on the loopback
interface: a device's client and role are created through ``$CONTROL/dynamic-security/v1``, the client may use its own
topics and no one else's, the role and client read back, delete removes them, a core without the writer setting writes
nothing, and the device's password is in no log and no read-back.

Skipped unless ``mosquitto``, ``mosquitto_ctrl`` and the plugin library are present (the core workflow installs them).
Made-up logins and passwords only; the default ACL access is set to deny at the start, as a deployment keeps it.
"""
from __future__ import annotations

import glob
import json
import logging
import os
import shutil
import socket
import subprocess
import threading
import time

import pytest

from mecon_core.config import BrokerUrl
from mecon_core.devices import broker_admin as BA

PLUGIN_GLOBS = ("/usr/lib/*/mosquitto_dynamic_security.so", "/usr/lib/mosquitto_dynamic_security.so",
                "/usr/local/lib/mosquitto_dynamic_security.so", "/opt/homebrew/lib/mosquitto_dynamic_security.so",
                "/usr/lib64/mosquitto_dynamic_security.so")


def plugin_path() -> str | None:
    for g in PLUGIN_GLOBS:
        found = sorted(glob.glob(g))
        if found:
            return found[0]
    return None


pytestmark = pytest.mark.skipif(
    shutil.which("mosquitto") is None or shutil.which("mosquitto_ctrl") is None or plugin_path() is None,
    reason="mosquitto, mosquitto_ctrl or the dynamic-security plugin is not installed")

ID_A = "00112233445566778899aabbccddeeff"
ID_B = "ffeeddccbbaa99887766554433221100"
LOGIN_A, LOGIN_B = "mecon-00112233", "mecon-ffeeddcc"
PW_A, PW_B = "made-up-device-pw-a-5d2c", "made-up-device-pw-b-77e0"
ADMIN, ADMIN_PW = "core-admin", "made-up-admin-pw-31f9"
WATCHER_PW, BACKEND_PW = "made-up-watcher-pw-1c04", "made-up-backend-pw-8a13"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def until(pred, timeout: float = 15.0) -> bool:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(0.05)
    return False


def client_command(login: str, secret: str, role: str) -> dict:
    return {"command": "createClient", "username": login, "clientid": login, "roles": [{"rolename": role, "priority": 0}],
            **{"pass" + "word": secret}}


class Broker:
    def __init__(self, port: int, url: BrokerUrl, transport: BA.PahoTransport) -> None:
        self.port, self.url, self.transport = port, url, transport

    def admin(self, writer: bool = True) -> BA.DynsecAdmin:
        return BA.DynsecAdmin(self.transport, writer=writer)

    def raw(self, commands: list[dict]) -> list[dict]:
        token = "raw-" + str(time.monotonic_ns())
        out = json.loads(self.transport.request(
            json.dumps({"commands": [{**c, "correlationData": token} for c in commands]}).encode(), token))
        errors = [(r["command"], r["error"]) for r in out["responses"] if "error" in r]
        assert errors == [], errors
        return out["responses"]


@pytest.fixture
def broker(tmp_path):
    port = free_port()
    dyn = tmp_path / "dynamic-security.json"
    subprocess.run(["mosquitto_ctrl", "dynsec", "init", str(dyn), ADMIN, ADMIN_PW], check=True,
                   capture_output=True)
    conf = tmp_path / "mosquitto.conf"
    conf.write_text(f"listener {port} 127.0.0.1\npersistence false\nallow_anonymous false\n"
                    f"plugin {plugin_path()}\nplugin_opt_config_file {dyn}\nlog_dest file {tmp_path}/mosquitto.log\n"
                    + ("user root\n" if os.geteuid() == 0 else ""))
    proc = subprocess.Popen(["mosquitto", "-c", str(conf)], stderr=subprocess.PIPE)
    cred = tmp_path / "admin-credential"
    cred.write_text(ADMIN_PW + "\n")
    cred.chmod(0o600)
    try:
        def up() -> bool:
            if proc.poll() is not None:
                raise RuntimeError("mosquitto exited: " + proc.stderr.read().decode()[:400])
            try:
                socket.create_connection(("127.0.0.1", port), 0.2).close()
                return True
            except OSError:
                return False
        assert until(up, 10)
        url = BrokerUrl(f"127.0.0.1:{port}", "127.0.0.1", port, False, False)
        b = Broker(port, url, BA.PahoTransport(url, ADMIN, str(cred)))
        b.raw([{"command": "setDefaultACLAccess", "acls": [
            {"acltype": t, "allow": False} for t in ("publishClientSend", "publishClientReceive", "subscribe",
                                                      "unsubscribe")]}])
        yield b
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except subprocess.TimeoutExpired:
            proc.kill()


class Session:
    """A paho client with the messages it received and the reason codes of its subscriptions."""

    def __init__(self, port: int, login: str, secret: str) -> None:
        import paho.mqtt.client as mqtt

        self.got: list[tuple[str, bytes]] = []
        self.refused: bool | None = None
        connected, self._sub = threading.Event(), threading.Event()
        self._reason = None

        def on_connect(_c, _u, _f, rc, _p):
            self.refused = bool(rc.is_failure)
            connected.set()

        def on_subscribe(_c, _u, _mid, reasons, _p):
            self._reason = reasons[0]
            self._sub.set()
        self.c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=login, protocol=mqtt.MQTTv311,
                             clean_session=True)
        self.c.username_pw_set(login, secret)
        self.c.on_connect, self.c.on_subscribe = on_connect, on_subscribe
        self.c.on_message = lambda _c, _u, m: self.got.append((m.topic, bytes(m.payload)))
        self.c.connect("127.0.0.1", port, 20)
        self.c.loop_start()
        assert connected.wait(10)

    def subscribe(self, topic: str) -> bool:
        """True when the broker granted the subscription."""
        self._sub.clear()
        self.c.subscribe(topic, 0)
        assert self._sub.wait(10)
        return not self._reason.is_failure

    def publish(self, topic: str, payload: bytes = b"x") -> None:
        self.c.publish(topic, payload, 0)

    def topics(self) -> list[str]:
        return [t for t, _ in self.got]

    def close(self) -> None:
        self.c.disconnect()
        self.c.loop_stop()


@pytest.fixture
def sessions():
    opened: list[Session] = []
    yield opened
    for s in opened:
        s.close()


def watcher(broker: Broker, ids: list[str], sessions) -> Session:
    """A test-only client that may read everything under the given devices' topics, to see what the broker delivers."""
    acls = [{"command": "addRoleACL", "rolename": "watch", "acltype": t, "topic": f"mecon/{i}/#", "priority": 0,
             "allow": True} for i in ids for t in ("subscribeLiteral", "publishClientReceive")]
    broker.raw([{"command": "createRole", "rolename": "watch"}, *acls, client_command("watcher", WATCHER_PW, "watch")])
    w = Session(broker.port, "watcher", WATCHER_PW)
    sessions.append(w)
    for i in ids:
        assert w.subscribe(f"mecon/{i}/#")
    return w


def test_a_created_device_may_use_its_own_topics_and_no_one_elses(broker, sessions):
    adm = broker.admin()
    adm.create_device(ID_A, LOGIN_A, PW_A)
    adm.create_device(ID_B, LOGIN_B, PW_B)
    w = watcher(broker, [ID_A, ID_B], sessions)
    a = Session(broker.port, LOGIN_A, PW_A)
    sessions.append(a)
    assert a.refused is False
    # subscriptions: its own req and probe; nothing else, no wildcard above its own level
    assert a.subscribe(f"mecon/{ID_A}/req") and a.subscribe(f"mecon/{ID_A}/probe")
    assert not a.subscribe(f"mecon/{ID_B}/req")
    assert not a.subscribe("mecon/+/req") and not a.subscribe("#") and not a.subscribe(f"mecon/{ID_A}/#")
    assert not a.subscribe(f"mecon/{ID_A}/resp")
    # publishing: its own resp, status, probe and ev/<name>; not another device's, not its own req
    a.publish(f"mecon/{ID_B}/resp")
    a.publish(f"mecon/{ID_B}/ev/boot")
    a.publish(f"mecon/{ID_B}/status")
    a.publish(f"mecon/{ID_A}/req")
    for t in ("resp", "status", "probe", "ev/boot"):
        a.publish(f"mecon/{ID_A}/{t}")
    assert until(lambda: len(w.got) >= 4)
    time.sleep(0.5)  # the denied publishes, sent first on the same connection, had their chance to arrive
    assert sorted(w.topics()) == sorted(f"mecon/{ID_A}/{t}" for t in ("resp", "status", "probe", "ev/boot"))
    # a Backend-like client sends a request to A: A receives it, B does not
    broker.raw([{"command": "createRole", "rolename": "backend-test"},
                {"command": "addRoleACL", "rolename": "backend-test", "acltype": "publishClientSend",
                 "topic": f"mecon/{ID_A}/req", "priority": 0, "allow": True},
                client_command("backend-test", BACKEND_PW, "backend-test")])
    b = Session(broker.port, LOGIN_B, PW_B)
    sessions.append(b)
    assert b.subscribe(f"mecon/{ID_B}/req")
    x = Session(broker.port, "backend-test", BACKEND_PW)
    sessions.append(x)
    x.publish(f"mecon/{ID_A}/req", b"for-a")
    x.publish(f"mecon/{ID_B}/req", b"for-b")  # not in the Backend-like client's role
    assert until(lambda: (f"mecon/{ID_A}/req", b"for-a") in a.got)
    time.sleep(0.5)
    assert b.got == []


def test_a_wrong_password_is_refused(broker, sessions):
    broker.admin().create_device(ID_A, LOGIN_A, PW_A)
    s = Session(broker.port, LOGIN_A, "not-the-made-up-secret")
    sessions.append(s)
    assert s.refused is True


def test_the_client_and_its_role_read_back(broker):
    adm = broker.admin()
    adm.create_device(ID_A, LOGIN_A, PW_A)
    got = adm.get_device(ID_A, LOGIN_A)
    assert got["login"] == LOGIN_A and got["client_id"] == LOGIN_A and got["roles"] == ["mecon-device-" + ID_A]
    assert [(a["acltype"], a["topic"]) for a in got["role"]["acls"]] == sorted(
        (a["acltype"], a["topic"]) for a in BA.device_acls(ID_A))
    assert all(a["allow"] is True for a in got["role"]["acls"])
    assert adm.get_device(ID_B, LOGIN_B) is None


def test_a_second_create_for_the_same_device_is_refused(broker):
    adm = broker.admin()
    adm.create_device(ID_A, LOGIN_A, PW_A)
    with pytest.raises(BA.BrokerAdminError) as e:
        adm.create_device(ID_A, LOGIN_A, PW_B)
    assert e.value.code == "already_exists"


def test_delete_removes_the_client_and_the_role_and_the_login_stops_working(broker, sessions):
    adm = broker.admin()
    adm.create_device(ID_A, LOGIN_A, PW_A)
    adm.create_device(ID_B, LOGIN_B, PW_B)
    adm.delete_device(ID_A, LOGIN_A)
    assert adm.get_device(ID_A, LOGIN_A) is None
    s = Session(broker.port, LOGIN_A, PW_A)
    sessions.append(s)
    assert s.refused is True
    assert adm.get_device(ID_B, LOGIN_B) is not None  # the other device is untouched
    with pytest.raises(BA.BrokerAdminError) as e:
        adm.delete_device(ID_A, LOGIN_A)
    assert e.value.code == "not_found"


def test_a_core_without_the_writer_setting_changes_nothing_on_the_broker(broker):
    reader = broker.admin(writer=False)
    with pytest.raises(BA.AdminWriterRefused) as e:
        reader.create_device(ID_A, LOGIN_A, PW_A)
    assert e.value.code == "not_admin_writer"
    assert broker.admin().get_device(ID_A, LOGIN_A) is None  # nothing was created
    broker.admin().create_device(ID_A, LOGIN_A, PW_A)
    with pytest.raises(BA.AdminWriterRefused):
        reader.delete_device(ID_A, LOGIN_A)
    assert broker.admin().get_device(ID_A, LOGIN_A) is not None  # nothing was deleted
    assert reader.get_device(ID_A, LOGIN_A) is not None  # a read is not a write


def test_the_password_is_in_no_log_and_no_read_back(broker, caplog):
    caplog.set_level(logging.DEBUG)
    adm = broker.admin()
    adm.create_device(ID_A, LOGIN_A, PW_A)
    read_back = json.dumps(adm.get_device(ID_A, LOGIN_A))
    with pytest.raises(BA.BrokerAdminError):
        adm.create_device(ID_A, LOGIN_A, PW_A)
    adm.delete_device(ID_A, LOGIN_A)
    assert PW_A not in read_back
    assert PW_A not in caplog.text and ADMIN_PW not in caplog.text
    assert "<redacted>" in caplog.text


def test_a_retired_login_is_gone_from_the_real_broker(broker, tmp_path):
    """The device's login is created through the port, then removed by ``retire_login`` with a real ``DynsecAdmin``."""
    from devices_helpers import T0, account, fleet, migrated, tx
    from mecon_core.devices import broker_ops as OPS
    from mecon_core.devices import store
    from test_broker_ops import enrol

    conn = migrated(str(tmp_path / "core.sqlite3"))
    # revoked: retire_login refuses an active device (deleting its login would lock a live device out)
    dev = enrol(conn, fleet(conn, account(conn, "olga")), ID_A, "00112233" + "ab" * 28, lifecycle="revoked")
    hook = BA.DeviceEnrolment(broker.admin(), lambda *_: PW_A)

    def read(fn):
        return fn(conn)

    def write(fn):
        return tx(conn, fn)
    assert hook.ensure(ID_A, "00112233" + "ab" * 28) == "created"
    write(lambda c: store.record_broker_login(c, dev, LOGIN_A, "created", T0))
    assert broker.admin().get_device(ID_A, LOGIN_A) is not None
    assert OPS.retire_login(read, write, hook, dev, T0 + 5, "local operator") == "removed"
    assert broker.admin().get_device(ID_A, LOGIN_A) is None
    assert store.device_facts(conn, dev, T0 + 6)["broker_login"] == "removed"
    assert OPS.retire_login(read, write, hook, dev, T0 + 7, "local operator") == "none"
