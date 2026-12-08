"""Capture retention: a capture is deleted only when it is older than the window AND the processor has committed it."""
import base64
import io
import json
import sqlite3
from datetime import datetime, timezone

import pytest

from mecon_capture.__main__ import main, run_prune
from mecon_capture.archive import PRUNE_BATCH, Archive, cutoff_of, read_processed_mark
from mecon_capture.config import ConfigError, parse
from mecon_capture.logutil import Log

NOW = 1_800_000_000.0
DAY = 86400


def at(offset_s, ms=0):
    t = NOW + offset_s
    return datetime.fromtimestamp(int(t), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"


def cap(received_at, payload=b"x"):
    return {"source": "src", "topic": "t/a", "payload_b64": base64.b64encode(payload).decode(), "retained": False,
            "received_at": received_at}


def add(arch, times):
    """One capture per received_at, in order; capture_ids 1 to n on a fresh archive."""
    for i in range(0, len(times), 400):
        assert arch.append(f"b{i}", [cap(t) for t in times[i:i + 400]])["committed"] == len(times[i:i + 400])


def ids(arch):
    return [c["capture_id"] for c in arch.read_committed()]


@pytest.fixture
def arch(tmp_path):
    a = Archive(str(tmp_path / "a.sqlite3"))
    yield a
    a.close()


CUT = cutoff_of(NOW, 90)


def test_the_cutoff_is_the_window_before_now_and_a_window_under_a_day_is_refused():
    assert cutoff_of(NOW, 90) == at(-90 * DAY)
    assert cutoff_of(NOW + 0.25, 90) == at(-90 * DAY, 250)
    for bad in (0, -1, True, 1.5, None):
        with pytest.raises(ValueError):
            cutoff_of(NOW, bad)


def test_exactly_the_window_old_is_kept_one_second_over_goes_one_second_inside_stays(arch):
    add(arch, [at(-90 * DAY - 1), at(-90 * DAY), at(-90 * DAY + 1), at(-90 * DAY - 1, 999), at(-DAY)])
    assert arch.prune(CUT, 5) == {"captures": 2, "complete": True}
    assert ids(arch) == [2, 3, 5]


def test_an_empty_archive_is_a_clean_pass(arch):
    assert arch.prune(CUT, 10) == {"captures": 0, "complete": True}
    assert arch.prune(CUT, 10, dry_run=True) == {"captures": 0, "complete": True}
    assert arch.incremental_vacuum() == 0


def test_an_unprocessed_capture_is_kept_however_old(arch):
    add(arch, [at(-200 * DAY + i) for i in range(6)])  # ids 1 to 6, all far past the window
    assert arch.prune(CUT, 3) == {"captures": 3, "complete": True}
    assert ids(arch) == [4, 5, 6]
    assert arch.prune(CUT, 3) == {"captures": 0, "complete": True}  # nothing new processed: nothing more goes
    assert arch.prune(CUT, 4) == {"captures": 1, "complete": True} and ids(arch) == [5, 6]


def test_no_processor_mark_deletes_nothing(arch):
    add(arch, [at(-200 * DAY)])
    for mark in (None, 0):
        assert arch.prune(CUT, mark) == {"captures": 0, "complete": True}
    assert ids(arch) == [1]


def test_the_bound_is_a_bound(arch):
    for bad in (PRUNE_BATCH + 1, 0, -1):
        with pytest.raises(ValueError):
            arch.prune(CUT, 1, batch=bad)


def test_a_batch_never_deletes_more_than_the_bound_per_transaction(arch):
    add(arch, [at(-100 * DAY + i) for i in range(5)] + [at(-DAY)])
    seen = []
    arch.prune(CUT, 6, batch=2, fault=lambda: seen.append(arch._conn.execute("SELECT COUNT(*) FROM captures").fetchone()[0]))
    assert seen == [4, 2, 1]  # inside each transaction: 2, 2 and 1 gone (the last batch is short, so the pass ends)
    assert ids(arch) == [6]


def test_an_interrupted_pass_rolls_back_its_batch_and_a_rerun_gives_the_uninterrupted_result(tmp_path):
    a, b = Archive(str(tmp_path / "a.sqlite3")), Archive(str(tmp_path / "b.sqlite3"))
    for x in (a, b):
        add(x, [at(-100 * DAY + i) for i in range(7)] + [at(-DAY)])
    b.prune(CUT, 8, batch=3)
    calls = []

    def boom():
        calls.append(1)
        if len(calls) == 2:
            raise RuntimeError("injected")

    with pytest.raises(RuntimeError):
        a.prune(CUT, 8, batch=3, fault=boom)
    assert ids(a) == [4, 5, 6, 7, 8]  # the first batch committed, the second rolled back
    assert a.append("after", [cap(at(-1))])["storage"] == "available"  # the lock was released
    a.prune(CUT, 8, batch=3)
    assert ids(a)[:-1] == ids(b)
    for x in (a, b):
        x.close()


def test_a_stop_between_batches_leaves_a_rerun_to_finish(arch):
    add(arch, [at(-100 * DAY + i) for i in range(7)])
    n = []
    got = arch.prune(CUT, 7, batch=2, stop=lambda: n.append(1) or len(n) > 2)
    assert got == {"captures": 4, "complete": False} and len(ids(arch)) == 3
    assert arch.prune(CUT, 7, batch=2) == {"captures": 3, "complete": True} and ids(arch) == []


def test_a_dry_run_deletes_nothing_and_counts_what_a_pass_would_delete(arch):
    add(arch, [at(-100 * DAY + i) for i in range(4)] + [at(-DAY)])
    assert arch.prune(CUT, 5, dry_run=True) == {"captures": 4, "complete": True}
    assert len(ids(arch)) == 5
    assert arch.prune(CUT, 2, dry_run=True)["captures"] == 2  # only what the processor has committed
    assert arch.prune(CUT, 5) == {"captures": 4, "complete": True}


def test_capture_ids_are_never_reused_after_a_prune(arch):
    add(arch, [at(-100 * DAY), at(-100 * DAY)])
    arch.prune(CUT, 2)
    add(arch, [at(-DAY)])
    assert ids(arch) == [3]


def test_a_new_archive_is_incremental_and_gives_freed_pages_back(tmp_path):
    a = Archive(str(tmp_path / "v.sqlite3"))
    assert a.auto_vacuum() == 2
    a.append("big", [cap(at(-100 * DAY), b"y" * 3000) for _ in range(400)])
    a._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    pages = a._conn.execute("PRAGMA page_count").fetchone()[0]
    a.prune(CUT, 400)
    assert a._conn.execute("PRAGMA freelist_count").fetchone()[0] > 0
    assert a.incremental_vacuum(pages=20) > 0
    a._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    assert a._conn.execute("PRAGMA freelist_count").fetchone()[0] == 0
    assert a._conn.execute("PRAGMA page_count").fetchone()[0] < pages // 2
    a.close()


def test_an_existing_archive_keeps_its_mode_and_the_pass_still_works(tmp_path):
    p = str(tmp_path / "old.sqlite3")
    c = sqlite3.connect(p)
    c.execute("PRAGMA auto_vacuum=NONE")
    c.execute("CREATE TABLE legacy (x)")
    c.commit()
    c.close()
    a = Archive(p)
    assert a.auto_vacuum() == 0
    add(a, [at(-100 * DAY)])
    assert a.prune(CUT, 1)["captures"] == 1 and a.incremental_vacuum() == 0
    a.close()


# ---- the processor's mark, the command line, configuration ---------------------------------------------------------


def store_with_mark(path, mark):
    c = sqlite3.connect(path)
    c.execute("CREATE TABLE progress (id INTEGER PRIMARY KEY CHECK (id = 1), last_capture_id INTEGER NOT NULL)")
    if mark is not None:
        c.execute("INSERT INTO progress VALUES (1, ?)", (mark,))
    c.commit()
    c.close()


def test_the_mark_is_read_read_only_and_a_store_that_cannot_be_read_gives_none(tmp_path):
    p = str(tmp_path / "proc.sqlite3")
    store_with_mark(p, 7)
    assert read_processed_mark(p) == 7
    assert read_processed_mark(str(tmp_path / "missing.sqlite3")) is None
    assert not (tmp_path / "missing.sqlite3").exists()  # never created
    (tmp_path / "junk").write_bytes(b"not a database" * 100)
    assert read_processed_mark(str(tmp_path / "junk")) is None
    store_with_mark(str(tmp_path / "empty.sqlite3"), None)
    assert read_processed_mark(str(tmp_path / "empty.sqlite3")) is None


def test_a_pass_with_an_unreadable_mark_deletes_nothing_and_says_so(arch, tmp_path):
    add(arch, [at(-100 * DAY)])
    out = io.StringIO()
    got = run_prune(arch, 90, str(tmp_path / "missing.sqlite3"), log=Log(stream=out), now=lambda: NOW)
    assert got["captures"] == 0 and ids(arch) == [1] and "prune_skipped" in out.getvalue()


def test_a_pass_logs_counts_and_never_row_contents(arch, tmp_path):
    p = str(tmp_path / "proc.sqlite3")
    store_with_mark(p, 2)
    arch.append("x", [cap(at(-100 * DAY), b"SECRET-PAYLOAD"), cap(at(-DAY))])
    out = io.StringIO()
    run_prune(arch, 90, p, log=Log(stream=out), now=lambda: NOW)
    done = [json.loads(x) for x in out.getvalue().splitlines() if "prune_done" in x][0]
    assert (done["captures"], done["window_days"]) == (1, 90)
    assert "SECRET" not in out.getvalue() and "t/a" not in out.getvalue()


CFG = ('[archive]\npath = "{a}"\n[ingester]\ninstance_tag = "t1"\n{ret}'
       '[[profile]]\nname = "own"\nhost = "h.example.test"\nport = 8883\ntransport = "tcp"\ntopics = ["m/#"]\n'
       'adapter = "observer_envelope"\ntls = {{ enabled = true, verify = true }}\n')


def test_the_command_line_dry_run_prints_counts_and_changes_nothing_then_prune_deletes(tmp_path, capsys):
    proc = str(tmp_path / "proc.sqlite3")
    store_with_mark(proc, 2)
    a = Archive(str(tmp_path / "arch.sqlite3"))
    now = datetime.now(timezone.utc).timestamp()
    old = datetime.fromtimestamp(now - 100 * DAY, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    new = datetime.fromtimestamp(now - DAY, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    a.append("x", [cap(old), cap(new), cap(old)])  # the third is old but unprocessed (mark 2)
    a.close()
    cfgp = tmp_path / "c.toml"
    cfgp.write_text(CFG.format(a=tmp_path / "arch.sqlite3", ret=f'[retention]\nprocessor_store = "{proc}"\n'))
    assert main(["--config", str(cfgp), "--prune", "--dry-run"]) == 0
    assert "would delete: captures 1" in capsys.readouterr().out
    a = Archive(str(tmp_path / "arch.sqlite3"))
    assert ids(a) == [1, 2, 3]
    a.close()
    assert main(["--config", str(cfgp), "--prune"]) == 0
    assert "deleted: captures 1" in capsys.readouterr().out
    a = Archive(str(tmp_path / "arch.sqlite3"))
    assert ids(a) == [2, 3]
    a.close()


def test_prune_needs_the_processor_store_and_dry_run_needs_prune(tmp_path, capsys):
    cfgp = tmp_path / "c.toml"
    cfgp.write_text(CFG.format(a=tmp_path / "arch.sqlite3", ret=""))
    assert main(["--config", str(cfgp), "--prune"]) == 2
    assert "processor_store" in capsys.readouterr().err
    with pytest.raises(SystemExit):
        main(["--config", str(cfgp), "--dry-run"])


def test_retention_configuration():
    base = {"archive": {"path": "/a"}, "ingester": {"instance_tag": "t"},
            "profile": [{"name": "own", "host": "h", "port": 1, "transport": "tcp", "topics": ["m/#"],
                         "adapter": "observer_envelope", "tls": {"enabled": True, "verify": True}}]}
    cfg = parse(base)
    assert (cfg.retention_days, cfg.prune_interval_s, cfg.processor_store) == (90, 3600.0, None)
    assert parse({**base, "retention": {"days": 1, "processor_store": "/p"}}).processor_store == "/p"
    for bad in ({"days": 0}, {"days": True}, {"days": 1.5}, {"interval_s": 10}, {"processor_store": ""}, {"keep": 1}):
        with pytest.raises(ConfigError):
            parse({**base, "retention": bad})


def test_a_pass_gives_freed_pages_back(tmp_path):
    proc = str(tmp_path / "proc.sqlite3")
    store_with_mark(proc, 400)
    a = Archive(str(tmp_path / "v.sqlite3"))
    a.append("big", [cap(at(-100 * DAY), b"y" * 3000) for _ in range(400)])
    out = run_prune(a, 90, proc, now=lambda: NOW)
    assert out["captures"] == 400 and out["vacuumed_pages"] > 0
    assert a._conn.execute("PRAGMA freelist_count").fetchone()[0] == 0
    a.close()


def test_the_service_runs_a_pass_on_its_schedule(tmp_path):
    import os
    import signal
    import subprocess
    import sys
    import time
    import pathlib
    proc = str(tmp_path / "proc.sqlite3")
    store_with_mark(proc, 2)
    a = Archive(str(tmp_path / "arch.sqlite3"))
    now = time.time()
    old = datetime.fromtimestamp(now - 100 * DAY, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    a.append("x", [cap(old), cap(old)])
    a.close()
    cfgp = tmp_path / "c.toml"
    cfgp.write_text(CFG.format(a=tmp_path / "arch.sqlite3", ret=f'[retention]\nprocessor_store = "{proc}"\n')
                    .replace("[ingester]", "[health]\nenabled = false\n[ingester]"))
    env = dict(os.environ, PYTHONPATH=str(pathlib.Path(__file__).resolve().parents[1] / "src"), PYTHONDONTWRITEBYTECODE="1")
    p = subprocess.Popen([sys.executable, "-m", "mecon_capture", "--config", str(cfgp)], env=env,
                         stderr=subprocess.PIPE, text=True)
    try:
        got = None
        deadline = time.time() + 15
        while time.time() < deadline:
            c = sqlite3.connect(str(tmp_path / "arch.sqlite3"), timeout=5)
            try:
                got = [r[0] for r in c.execute("SELECT capture_id FROM captures")]
            finally:
                c.close()
            if got == []:
                break
            time.sleep(0.1)
        assert got == []
        p.send_signal(signal.SIGTERM)
        err = p.communicate(timeout=20)[1]
        assert p.returncode == 0 and '"event":"prune_done"' in err
    finally:
        if p.poll() is None:
            p.kill()
