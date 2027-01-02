"""The throwaway stack's own scripts (deploy/throwaway) against a real core and a real mosquitto, with no Docker: its
set-up makes files the core, the broker and the device accept, the seed leaves an online device that has answered a
job, and the simulated device takes only what a manager of its Deployment signed for it, once."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import pytest

from helpers import free_port
from mecon_core import cli, config
from mecon_core.jobs import api as jobs_api

ROOT = Path(__file__).resolve().parents[2]
STACK = ROOT / "deploy/throwaway"
ORIGIN = "https://localhost:8443"
MESSAGE = {"kind": "direct", "target": "a" * 32, "text": "x"}


@pytest.fixture
def made(tmp_path, monkeypatch):
    """The set-up's files for a core and a broker on this host."""
    monkeypatch.syspath_prepend(str(STACK / "scripts"))
    monkeypatch.setattr(cli, "read_passphrase", cli.read_passphrase)  # the set-up replaces it: put it back after
    import init
    ports = {"broker_port": free_port(), "core_port": free_port()}
    old = os.umask(0o077)
    try:
        init.make(str(tmp_path / "stack"), str(tmp_path / "data"), ORIGIN, broker_host="localhost",
                  core_host="127.0.0.1", **ports)
    finally:
        os.umask(old)
    return tmp_path, ports


def test_every_file_is_private_and_each_service_holds_its_own_secrets(made):
    tmp, _ = made
    stack = tmp / "stack"
    assert not [p for p in stack.rglob("*") if p.is_file() and p.stat().st_mode & 0o077]
    assert {p.name for p in (stack / "facade").iterdir()} == {"service-token"}
    assert {p.name for p in (stack / "reader").iterdir()} == {"ca.pem", "cert.pem", "key.pem"}
    assert {p.name for p in (stack / "device").iterdir()} == {"identity.json"}
    cfg = config.load(str(stack / "core/config.toml"))
    assert cfg.broker is not None and cfg.enrolment is not None and cfg.broker_admin is None
    root = (stack / "core/root-key").read_bytes()
    assert not [p for p in stack.rglob("*") if p.is_file() and p.name != "root-key" and root.strip() in p.read_bytes()]


def test_a_second_set_up_changes_nothing_and_another_origin_is_refused(made, monkeypatch, capsys):
    import init
    tmp, _ = made
    before = {p: p.read_bytes() for p in (tmp / "stack").rglob("*") if p.is_file()}

    def run(origin):
        monkeypatch.setattr(sys, "argv", ["init", "--root", str(tmp / "stack"), "--data", str(tmp / "data"),
                                          "--origin", origin])
        return init.main()
    assert run(ORIGIN) == 0 and run("https://localhost:9443") == 1
    assert before == {p: p.read_bytes() for p in (tmp / "stack").rglob("*") if p.is_file()}
    (tmp / "stack/core/config.toml").unlink()
    assert run(ORIGIN) == 1 and "half-way" in capsys.readouterr().err


def test_the_device_takes_only_its_own_managers_requests_and_each_once(made, tmp_path):
    import device
    tmp, _ = made
    cfg = config.load(str(tmp / "stack/core/config.toml"))
    dev = device.load(str(tmp / "stack/device"))
    manager = jobs_api.load_manager_key(cfg.signer.manager_key_file)
    member = {"instance_id": manager.instance_id, "public_key": manager.public_key}
    dev.provisioning = {"deployment_text": json.dumps({
        "deployment_id": cfg.signer.deployment_id, "node_public_key": dev.node_key,
        "authority_set": json.dumps({"members": [member]}), "provision_revision": 1})}

    def request(number, key=manager, deployment=cfg.signer.deployment_id, target=dev.node_key, op="status.get",
                args=None):
        signer = jobs_api.DeviceSigner(key, deployment_id=deployment, authority_revision=1,
                                       node_key=lambda _d: target, clock=lambda: 1_800_000_000)
        return signer.sign("dev", f"rq-{number}", number, {"op": op, "args": args or {}}).encode()

    jobs_api.generate_key_file(str(tmp_path / "other-key"))
    other = jobs_api.load_manager_key(str(tmp_path / "other-key"))
    good = request(5)
    for refused in (request(5, key=other), request(5, deployment="0" * 32), request(5, target="0" * 64),
                    good.replace(b"status.get", b"link.reset"), b"{}", b"\xff", b"[]"):
        assert dev.answer(refused) is None
    assert dev.mark == 0
    assert json.loads(dev.answer(good))["result"] == {"state": "applied"}
    again = json.loads(dev.answer(good))
    assert (again["status"], again["error"], again["result"]) == ("refused", "replay", {"mark": 5})
    sent = json.loads(dev.answer(request(6, op="message.send", args=MESSAGE)))
    assert sent["status"] == "refused" and "result" not in sent  # no radio: never reported as sent


@pytest.mark.skipif(shutil.which("mosquitto") is None, reason="mosquitto is not installed")
def test_the_seed_leaves_an_online_device_that_answered_a_job(made):
    tmp, ports = made
    stack, scripts = tmp / "stack", STACK / "scripts"
    with open(stack / "broker/mosquitto.conf", "a", encoding="utf-8") as f:
        f.write("user root\n")  # as root (some runners) it would drop to a user that cannot read this directory
    env = {**os.environ, "MECON_CORE_CONFIG": str(stack / "core/config.toml"), "MECON_TEST_STACK": "1",
           "PYTHONPATH": str(ROOT / "core/src")}
    url = f"http://127.0.0.1:{ports['core_port']}"
    log = open(tmp / "log", "w+", encoding="utf-8")
    running = [subprocess.Popen(a, env=env, stdout=log, stderr=log) for a in (
        [shutil.which("mosquitto"), "-c", str(stack / "broker/mosquitto.conf")],
        [sys.executable, "-m", "mecon_core", "serve"],
        [sys.executable, str(scripts / "device.py"), str(stack / "device")])]
    try:
        for _ in range(100):
            try:
                urllib.request.urlopen(url + "/healthz", timeout=1).close()
                break
            except OSError:
                time.sleep(0.2)
        seed = [sys.executable, str(scripts / "seed.py"), "--core-url", url, "--device-dir", str(stack / "device")]
        first, second = (subprocess.run(seed, env=env, capture_output=True, text=True, timeout=120) for _ in range(2))
        log.seek(0)
        assert first.returncode == 0, first.stderr + log.read()
        lines = dict(x.split("=", 1) for x in first.stdout.splitlines())
        assert lines["THROWAWAY_ORIGIN"] == ORIGIN and lines["THROWAWAY_AGENT_TOKEN"].startswith("mtk_")
        assert lines["THROWAWAY_SESSION_COOKIE"].startswith("__Host-mecon_session=")
        assert "enrolled and online" in first.stderr and "(status.get) succeeded" in first.stderr
        assert (second.returncode, second.stdout) == (0, first.stdout)
        job = subprocess.run([sys.executable, str(scripts / "job.py"), lines["THROWAWAY_DEVICE_ID"], "message.send",
                              json.dumps(MESSAGE)], env=env, capture_output=True,
                             text=True, timeout=60)
        assert job.returncode == 1 and json.loads(job.stdout)["state"] == "refused"
    finally:
        for p in reversed(running):
            p.terminate()
        for p in running:
            p.wait(15)
        log.close()


def test_make_builds_every_image_with_the_checkouts_commit(tmp_path):
    """``make throwaway-up`` hands the build this checkout's commit, a version and the time, and each built service of the
    compose file passes them on (Issue #604). A stand-in ``docker`` records what it is given and stops the target."""
    seen = tmp_path / "seen"
    docker = tmp_path / "docker"
    docker.write_text(f'#!/bin/sh\necho "$*" > {seen}\nenv | grep ^THROWAWAY_ >> {seen}\nexit 1\n')
    docker.chmod(0o755)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("THROWAWAY_", "MAKE"))}
    assert subprocess.run(["make", "throwaway-up"], cwd=ROOT, capture_output=True,
                          env={**env, "PATH": f"{tmp_path}:{env['PATH']}"}).returncode != 0
    command, *given = seen.read_text().splitlines()
    given = dict(line.split("=", 1) for line in given)
    head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()
    assert command.endswith(" build") and given["THROWAWAY_COMMIT"] == head
    assert given["THROWAWAY_VERSION"] and not given["THROWAWAY_VERSION"].startswith("v")
    time.strptime(given["THROWAWAY_BUILT_AT"], "%Y-%m-%dT%H:%M:%SZ")
    compose = (STACK / "compose.yml").read_text()
    for name, value in (("VERSION", "VERSION:-dev"), ("REVISION", "COMMIT:-unknown"), ("BUILT_AT", "BUILT_AT:-unknown")):
        assert f'  {name}: "${{THROWAWAY_{value}}}"\n' in compose
    assert compose.count("dockerfile: ") == 4 and compose.count("args: *build-args}") == 3
    assert 'args: {RENDER_GIT_COMMIT: "${THROWAWAY_COMMIT:-}"}' in compose
