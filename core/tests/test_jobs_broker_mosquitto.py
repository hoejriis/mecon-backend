"""The broker transport against a real mosquitto on the loopback interface: the Backend login and the device login
with the ACLs of contracts/broker/v1, one job end to end (a live status recorded as presence, the stored bytes
published once and received as they are, the broker's acceptance recorded, the device's signed answer ending the job).

Skipped unless a ``mosquitto`` binary is on PATH (the core workflow installs it, as the Connector's does). Made-up
logins and passwords only; nothing leaves the loopback interface.
"""
from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from broker_world import BACKEND_CREDENTIAL, BACKEND_LOGIN, REBOOT, TestOnlyEnvelopes
from devices_helpers import account, device, fleet, migrated
from helpers import write_toml
from mecon_core.config import BrokerConfig, BrokerUrl
from mecon_core.db import transaction
from mecon_core.devices import api as devices_api
from mecon_core.jobs.broker import BrokerTransport
from mecon_core.jobs.mqtt import PahoLink
from mecon_core.jobs.ports import wall_clock
from mecon_core.jobs.worker import BrokerWorker

pytestmark = pytest.mark.skipif(shutil.which("mosquitto") is None or shutil.which("mosquitto_passwd") is None,
                                reason="mosquitto not installed")

TOPIC_ID = "00112233445566778899aabbccddeeff"
DEVICE_LOGIN = f"mecon-{TOPIC_ID[:8]}"
DEVICE_PASSWORD = "made-up-device-password-41c2"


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


@pytest.fixture
def mosquitto(tmp_path):
    port = free_port()
    pw = tmp_path / "passwords"
    subprocess.run(["mosquitto_passwd", "-b", "-c", str(pw), BACKEND_LOGIN, BACKEND_CREDENTIAL], check=True,
                   capture_output=True)
    subprocess.run(["mosquitto_passwd", "-b", str(pw), DEVICE_LOGIN, DEVICE_PASSWORD], check=True,
                   capture_output=True)
    root = f"mecon/{TOPIC_ID}"
    acl = tmp_path / "acl"
    acl.write_text(f"user {BACKEND_LOGIN}\ntopic write {root}/req\ntopic read {root}/resp\ntopic read {root}/status\n"
                   f"topic read {root}/ev/+\n\nuser {DEVICE_LOGIN}\ntopic write {root}/resp\n"
                   f"topic write {root}/status\ntopic readwrite {root}/probe\ntopic write {root}/ev/+\n"
                   f"topic read {root}/req\n")
    conf = tmp_path / "mosquitto.conf"
    conf.write_text(f"listener {port} 127.0.0.1\npersistence false\nallow_anonymous false\npassword_file {pw}\n"
                    f"acl_file {acl}\nlog_dest file {tmp_path}/mosquitto.log\n"
                    # Started as root (a container runner), mosquitto drops to its own user, which cannot open
                    # files in root's private pytest directory; stay root for the test broker.
                    + ("user root\n" if os.geteuid() == 0 else ""))
    proc = subprocess.Popen(["mosquitto", "-c", str(conf)], stderr=subprocess.PIPE)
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
        yield port
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except subprocess.TimeoutExpired:
            proc.kill()


def test_a_served_core_logs_the_attached_broker_as_a_json_line(tmp_path, mosquitto):
    """The line docs/RUNBOOK_PUBLIC_CORE_TEST.md checks a deployment by. It is an info line, so it needs the service's own
    logging configuration."""
    cred, manager = tmp_path / "broker-credential", tmp_path / "manager-key"
    cred.write_text(BACKEND_CREDENTIAL + "\n")
    cred.chmod(0o600)
    env = dict(os.environ, PYTHONPATH=str(Path(__file__).resolve().parent.parent / "src"), PYTHONDONTWRITEBYTECODE="1")
    core = [sys.executable, "-m", "mecon_core"]
    cfg = write_toml(tmp_path / "c.toml", str(tmp_path / "data"), port=free_port(), extra=(
        f'[broker]\nurls = ["mqtt://127.0.0.1:{mosquitto}"]\nlogin = "{BACKEND_LOGIN}"\ncredential_file = "{cred}"\n'
        f'[signer]\nmanager_key_file = "{manager}"\ndeployment_id = "{"0" * 32}"\nauthority_revision = 1\n'))
    subprocess.run([*core, "--config", cfg, "signer", "keygen", str(manager)], env=env, check=True, capture_output=True)
    log = tmp_path / "core.log"
    with log.open("w") as out:
        proc = subprocess.Popen([*core, "--config", cfg, "serve"], env=env, stderr=out)
        try:
            attached = until(lambda: ' attached"' in log.read_text() or proc.poll() is not None)
        finally:
            proc.terminate()
            proc.wait(30)
    assert attached, log.read_text()
    [line] = [x for x in map(json.loads, log.read_text().splitlines()) if x["msg"].endswith(" attached")]
    line.pop("ts")
    name = f"127.0.0.1:{mosquitto}"
    assert line == {"level": "info", "logger": "mecon_core.jobs.broker", "msg": f"broker {name} attached", "broker": name}
    assert BACKEND_CREDENTIAL not in log.read_text()


def test_one_job_end_to_end_through_mosquitto(tmp_path, mosquitto):
    import paho.mqtt.client as mqtt

    conn = migrated(str(tmp_path / "core.sqlite3"))
    with transaction(conn):
        owner = account(conn, "owner")
    dev = device(conn, fleet(conn, owner, "north"), "companion", "handheld")
    lock = threading.Lock()

    def write(fn):
        with lock, transaction(conn):
            return fn(conn)

    env = TestOnlyEnvelopes()
    env.ids = {dev: TOPIC_ID}
    cred = tmp_path / "broker-credential"
    cred.write_text(BACKEND_CREDENTIAL + "\n")
    cred.chmod(0o600)
    url = BrokerUrl(f"127.0.0.1:{mosquitto}", "127.0.0.1", mosquitto, False, False)
    cfg = BrokerConfig(brokers=(url,), login=BACKEND_LOGIN, credential_file=str(cred))
    transport = BrokerTransport({}, env, env, wall_clock)
    link = PahoLink(url, cfg, transport, retry_s=1)
    transport.links = {url.name: link}
    worker = BrokerWorker(write, transport, signer=env, clock=wall_clock)
    transport.refresh()
    link.start()
    got: list[bytes] = []
    d = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=DEVICE_LOGIN, protocol=mqtt.MQTTv311,
                    clean_session=True)
    try:
        assert until(lambda: url.name in transport.attached and transport.subscribed.get(url.name) == {dev})
        root = f"mecon/{TOPIC_ID}"
        d.username_pw_set(DEVICE_LOGIN, DEVICE_PASSWORD)
        d.will_set(f"{root}/status", b'{"online":false}', 1, True)
        subscribed = threading.Event()
        d.on_message = lambda _c, _u, m: got.append(bytes(m.payload))
        d.on_subscribe = lambda *_a: subscribed.set()
        d.connect("127.0.0.1", mosquitto, 20)
        d.loop_start()
        d.subscribe(f"{root}/req", 0)
        assert subscribed.wait(10)  # the subscription is in place before anything is published to it
        d.publish(f"{root}/status", json.dumps({"online": True, "profile": 1, "tls": "plain"}), 1, True)
        assert until(lambda: (write(lambda c: devices_api.presence(c, dev, wall_clock())) or {}).get("online"))
        job = write(lambda c: worker.store.create(owner, {"device": dev, "command": REBOOT})).response["job_id"]
        assert worker.step() == [{"outcome": "published", "broker": url.name}]
        att = write(lambda c: worker.store.read(owner, job)).job["attempts"][0]
        assert until(lambda: got == [att["bytes"].encode("utf-8")])
        assert until(lambda: write(lambda c: worker.store.read(owner, job)).job["attempts"][0]["dispositions"]
                     ["transport_accepted"] is not None)
        answer = {"request_id": att["request_id"], "job_number": att["job_number"], "status": "ok",
                  "state": "applied"}
        d.publish(f"{root}/resp", TestOnlyEnvelopes.answer(dev, answer), 1)
        assert until(lambda: write(lambda c: worker.store.read(owner, job)).job["state"] == "succeeded")
        assert got == [att["bytes"].encode("utf-8")]  # published once
    finally:
        d.loop_stop()
        d.disconnect()
        link.stop()
        conn.close()
