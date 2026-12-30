"""The real process: a fresh directory starts, answers health, stops on SIGTERM and starts again with the same instance;
a SIGKILL during writes leaves files that open clean, with every acknowledged write kept."""
import json
import os
import signal
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest

from helpers import free_port, raw, write_toml

HERE = Path(__file__).resolve().parent
SRC = HERE.parent / "src"
ENV = dict(os.environ, PYTHONPATH=f"{SRC}{os.pathsep}{HERE}", PYTHONDONTWRITEBYTECODE="1")


def cli(*args, timeout=60):
    return subprocess.run([sys.executable, "-m", "mecon_core", *args], env=ENV, capture_output=True, text=True,
                          timeout=timeout)


def spawn(cfg):
    return subprocess.Popen([sys.executable, "-m", "mecon_core", "--config", cfg, "serve"], env=ENV,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


def get(port, path):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=5) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def wait_up(proc, port, timeout=30):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if proc.poll() is not None:
            raise AssertionError(f"the process exited {proc.returncode}: {proc.stderr.read()}")
        try:
            return get(port, "/healthz")
        except (urllib.error.URLError, ConnectionError, OSError):
            time.sleep(0.1)
    proc.kill()
    raise AssertionError("the process did not answer in time")


def stop(proc, sig=signal.SIGTERM):
    proc.send_signal(sig)
    try:
        proc.wait(30)
    except subprocess.TimeoutExpired:
        proc.kill()
        raise
    return proc.stderr.read()


@pytest.fixture
def setup(tmp_path):
    port = free_port()
    data = tmp_path / "fresh" / "data"
    return write_toml(tmp_path / "c.toml", str(data), port=port), port, data


def test_a_fresh_directory_starts_stops_and_restarts_with_the_same_instance(setup):
    cfg, port, data = setup
    assert not data.exists()
    p = spawn(cfg)
    try:
        status, health = wait_up(p, port)
        assert (status, health) == (200, {"status": "ok"})
        assert get(port, "/readyz") == (200, {"status": "ready"})
    finally:
        err = stop(p)
    assert p.returncode in (0, -signal.SIGTERM), err
    assert "mecon-core stopped: writers drained, files closed" in err
    first = raw(str(data / "core.sqlite3")).execute("SELECT instance_id FROM operations_instance").fetchone()[0]
    assert json.loads(cli("--config", cfg, "status").stdout)["instance_id"] == first

    p = spawn(cfg)
    try:
        status, health = wait_up(p, port)
        assert (status, health) == (200, {"status": "ok"})
        assert get(port, "/readyz")[0] == 200
    finally:
        stop(p)
    assert cli("--config", cfg, "check").returncode == 0


def test_the_log_of_a_served_core_is_json_lines_at_the_configured_level(setup, tmp_path):
    cfg, port, data = setup
    for level, said in (("info", True), ("error", False)):
        cfg = write_toml(tmp_path / f"{level}.toml", str(data), port=port, extra=f'[log]\nlevel = "{level}"')
        p = spawn(cfg)
        try:
            wait_up(p, port)
        finally:
            lines = [json.loads(x) for x in stop(p).splitlines()]
        ready = [x for x in lines if x["msg"].startswith(f"mecon-core ready on 127.0.0.1:{port}, instance ")]
        assert [(x["level"], x["port"]) for x in ready] == ([("info", port)] if said else [])


def test_a_kill_during_health_probe_writes_leaves_a_clean_file(setup):
    cfg, port, data = setup
    p = spawn(cfg)
    wait_up(p, port)
    first = json.loads(cli("--config", cfg, "status").stdout)["instance_id"]
    stop_flag = threading.Event()
    answered = []

    def hammer():
        while not stop_flag.is_set():
            try:
                answered.append(get(port, "/healthz")[0])
            except Exception:
                return
    threads = [threading.Thread(target=hammer) for _ in range(4)]
    for t in threads:
        t.start()
    end = time.monotonic() + 30  # kill once the probes are really being answered, not after a fixed second
    while answered.count(200) <= 10 and time.monotonic() < end:
        time.sleep(0.02)
    stop(p, signal.SIGKILL)
    stop_flag.set()
    for t in threads:
        t.join(10)
    assert p.returncode == -signal.SIGKILL and answered.count(200) > 10
    r = cli("--config", cfg, "check")
    assert r.returncode == 0 and r.stdout.strip() == "core: ok", r.stdout + r.stderr
    p = spawn(cfg)
    try:
        assert wait_up(p, port)[0] == 200
        assert json.loads(cli("--config", cfg, "status").stdout)["instance_id"] == first
        assert get(port, "/readyz")[0] == 200
    finally:
        stop(p)


def test_a_kill_during_writes_keeps_every_acknowledged_write(tmp_path):
    data = tmp_path / "data"
    p = subprocess.Popen([sys.executable, str(HERE / "crash_writer.py"), str(data)], env=ENV,
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    acked = 0
    try:
        for line in p.stdout:
            acked = int(line)
            if acked >= 400:
                break
    finally:
        p.kill()
        rest, err = p.communicate(timeout=30)
    acked = max([acked] + [int(x) for x in rest.split()])
    assert acked >= 400, err
    from mecon_core.config import Config
    from mecon_core.service import Core
    core = Core(Config(data_dir=str(data), backup_dir=str(tmp_path / "bk"))).open()  # start checks pass
    try:
        assert core.full_check() == {"core": []}
        with core.read() as conn:
            n, mx = conn.execute("SELECT count(*), max(i) FROM crash_rows").fetchone()
        assert n == mx >= acked  # nothing acknowledged was lost and no row is half there
    finally:
        core.close()


def test_a_refused_start_exits_1_and_says_why(setup):
    cfg, port, data = setup
    assert cli("--config", cfg, "migrate", "up").returncode == 0
    c = sqlite3.connect(str(data / "core.sqlite3"), isolation_level=None)
    c.execute("UPDATE schema_migrations SET checksum = 'changed' WHERE module = 'operations'")
    c.close()
    p = spawn(cfg)
    assert p.wait(30) == 1
    err = p.stderr.read()
    assert "start refused" in err and "operations 1 has changed" in err
    assert cli("--config", cfg, "--check-config").returncode == 0


def test_the_served_files_are_private_under_a_permissive_parent_umask(setup):
    cfg, port, data = setup
    data.mkdir(parents=True, mode=0o755)
    os.chmod(data, 0o755)
    p = subprocess.Popen([sys.executable, "-m", "mecon_core", "--config", cfg, "serve"], env=ENV,
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                         preexec_fn=lambda: os.umask(0o022))
    try:
        assert wait_up(p, port)[0] == 200
        names = sorted(os.listdir(data))
        assert {"core.sqlite3", "core.sqlite3-wal", "core.sqlite3-shm", "core.lock"} <= set(names)
        assert {n: os.stat(data / n).st_mode & 0o777 for n in names} == {n: 0o600 for n in names}
        assert os.stat(data).st_mode & 0o777 == 0o700
    finally:
        stop(p)
