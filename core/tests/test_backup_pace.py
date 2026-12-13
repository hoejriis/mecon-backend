"""The paced backup (Issue #453): bounded steps with a pause, one snapshot however much is written meanwhile, a report of
duration and pace, no set left by an interrupted copy, and /healthz kept fast while a large file is copied."""
import itertools
import math
import os
import pathlib
import subprocess
import sys
import time

import pytest
from starlette.testclient import TestClient

from helpers import make_cfg, raw, write_toml
from mecon_core import backup as B
from mecon_core.app import create_app
from mecon_core.registry import MODULES
from mecon_core.service import Core

HERE = pathlib.Path(__file__).resolve().parent
# The command runs from this tree's own source, as tests/test_process.py runs it: the package is not installed in CI.
ENV = dict(os.environ, PYTHONPATH=f"{HERE.parent / 'src'}{os.pathsep}{HERE}", PYTHONDONTWRITEBYTECODE="1")
HEALTH_BOUND_S = 1.0  # the stated bound: every /healthz during a backup answers 200 within this


def fill(core, mib: int) -> None:
    """``mib`` MiB of made-up rows in the core file."""
    def write(conn):
        conn.execute("CREATE TABLE IF NOT EXISTS t_fill (i INTEGER PRIMARY KEY, b BLOB)")
        conn.executemany("INSERT INTO t_fill (b) VALUES (randomblob(65536))", [()] * (mib * 16))
    core.writers["core"].call(write)


def pages(path: str) -> int:
    c = raw(path)
    try:
        return c.execute("PRAGMA page_count").fetchone()[0]
    finally:
        c.close()


@pytest.fixture
def core(tmp_path):
    c = Core(make_cfg(tmp_path)).open()
    yield c
    c.close()


def test_a_paced_backup_copies_in_bounded_steps_and_still_passes_its_checks(core, tmp_path):
    fill(core, 4)
    n = pages(core.path("core"))
    pauses, lines = [], []
    out = B.backup({"core": core.path("core")}, str(tmp_path / "bk"), busy_timeout_ms=1000,
                   pace=B.Pace(pages_per_step=64, pause_ms=7), pause=pauses.append, report=lines.append)
    steps = math.ceil(n / 64)
    assert pauses == [0.007] * (steps - 1)  # a pause between every two steps, none after the last
    copy = os.path.join(out, "core.sqlite3")
    digest, name = open(copy + ".sha256").read().split()
    assert name == "core.sqlite3" and digest == B.sha256_file(copy)
    assert B.restore_check(copy, MODULES)["integrity"] == "ok"
    file_line, total = lines
    assert file_line["file"] == "core.sqlite3" and file_line["steps"] == steps
    assert file_line["bytes"] == os.path.getsize(copy) and file_line["bytes"] > 4 << 20
    assert total["file"] is None and total["bytes"] == file_line["bytes"] and total["steps"] == steps
    assert total["seconds"] >= file_line["seconds"] >= 0 and file_line["mib_per_s"] >= 0


def test_the_pace_holds_the_copy_back(core, tmp_path):
    fill(core, 2)
    steps = math.ceil(pages(core.path("core")) / 32)
    t0 = time.monotonic()
    B.backup({"core": core.path("core")}, str(tmp_path / "bk"), busy_timeout_ms=1000,
             pace=B.Pace(pages_per_step=32, pause_ms=20))
    assert time.monotonic() - t0 >= (steps - 1) * 0.020


def test_writes_between_steps_neither_restart_the_copy_nor_enter_it(core, tmp_path):
    fill(core, 2)
    with core.read() as conn:
        before = conn.execute("SELECT count(*) FROM t_fill").fetchone()[0]
    steps = math.ceil(pages(core.path("core")) / 16)

    def write_meanwhile(_s):
        core.writers["core"].call(lambda c: c.execute("INSERT INTO t_fill (b) VALUES (randomblob(4096))"))
    lines = []
    out = B.backup({"core": core.path("core")}, str(tmp_path / "bk"), busy_timeout_ms=1000,
                   pace=B.Pace(pages_per_step=16, pause_ms=1), pause=write_meanwhile, report=lines.append)
    assert lines[0]["steps"] == steps  # no restart: a restart would take more steps
    copy = raw(os.path.join(out, "core.sqlite3"))
    assert copy.execute("SELECT count(*) FROM t_fill").fetchone()[0] == before  # the snapshot at the start
    with core.read() as conn:
        assert conn.execute("SELECT count(*) FROM t_fill").fetchone()[0] == before + steps - 1


@pytest.mark.parametrize("stop", [KeyboardInterrupt, OSError])
def test_an_interrupted_backup_leaves_no_set(core, tmp_path, stop):
    fill(core, 1)
    calls = itertools.count()

    def pause(_s):
        if next(calls) == 3:
            raise stop("interrupted")
    bk = tmp_path / "bk"
    lines = []
    with pytest.raises(stop):
        B.backup({"core": core.path("core")}, str(bk), busy_timeout_ms=1000,
                 pace=B.Pace(pages_per_step=16, pause_ms=1), pause=pause, report=lines.append)
    assert os.listdir(bk) == [] and lines == []


def test_the_command_reports_duration_and_pace_on_stderr(core, tmp_path):
    fill(core, 1)
    steps = math.ceil(pages(core.path("core")) / 32)
    cfg = write_toml(tmp_path / "c.toml", core.cfg.data_dir, extra="backup_pages_per_step = 32\nbackup_pause_ms = 1")
    r = subprocess.run([sys.executable, "-m", "mecon_core", "--config", cfg, "backup", str(tmp_path / "cli")],
                       env=ENV, capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, r.stderr
    out = r.stdout.strip()
    assert os.path.isdir(out) and "\n" not in out  # stdout is the set's directory alone
    lines = [ln for ln in r.stderr.splitlines() if ln.startswith("backup: ")]
    assert lines[0].startswith("backup: core.sqlite3: ") and lines[-1].startswith("backup: total: ")
    assert all(" MiB in " in ln and " MiB/s, " in ln and ln.endswith(" steps)") for ln in lines)
    assert lines[0].endswith(f", {steps} steps)")  # the configured pace, not the default


def test_healthz_stays_under_its_bound_while_a_large_file_is_backed_up(core, tmp_path):
    """The measurement the Issue asks for: 64 MiB copied at the default pace by the real command in its own process,
    while /healthz commits its write probe on every call (the clock moves a whole interval per call)."""
    fill(core, 64)
    cfg = write_toml(tmp_path / "c.toml", core.cfg.data_dir)
    tick = itertools.count()
    interval = core.cfg.health_probe_interval_s
    proc = subprocess.Popen([sys.executable, "-m", "mecon_core", "--config", cfg, "backup", str(tmp_path / "bk")],
                            env=ENV, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    timings = []
    with TestClient(create_app(core, close_on_shutdown=False, monotonic=lambda: next(tick) * interval)) as client:
        while proc.poll() is None:
            t0 = time.monotonic()
            r = client.get("/healthz")
            timings.append((r.status_code, time.monotonic() - t0))
            time.sleep(0.01)
    out, err = proc.communicate(timeout=60)
    assert proc.returncode == 0, err
    total = [ln for ln in err.splitlines() if ln.startswith("backup: total: ")]
    worst = max(t for _, t in timings)
    print(f"{len(timings)} /healthz calls during the backup, worst {worst * 1000:.1f} ms; {total[0]}")
    assert len(timings) >= 10 and {s for s, _ in timings} == {200}
    assert worst < HEALTH_BOUND_S
    assert B.restore_check(os.path.join(out.strip(), "core.sqlite3"), MODULES)["integrity"] == "ok"
