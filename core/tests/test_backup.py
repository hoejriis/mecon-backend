"""Online backup (a checked copy with a sha256 file) and the restore check."""
import os
import threading

import pytest

from helpers import make_cfg, raw
from mecon_core import backup as B
from mecon_core.cli import main
from mecon_core.registry import MODULES
from mecon_core.service import Core


@pytest.fixture
def core(tmp_path):
    c = Core(make_cfg(tmp_path)).open()
    c.writers["core"].call(lambda conn: conn.execute("CREATE TABLE IF NOT EXISTS t_rows (i INTEGER PRIMARY KEY)"))
    yield c
    c.close()


def test_a_backup_is_a_checked_single_file_with_its_sha256(core, tmp_path):
    out = core.backup(str(tmp_path / "bk"))
    assert os.path.basename(out).startswith("mecon-core-") and not out.endswith(".partial")
    assert sorted(os.listdir(out)) == ["SHA256SUMS", "core.sqlite3", "core.sqlite3.sha256"]
    digest, name = open(os.path.join(out, "core.sqlite3.sha256")).read().split()
    assert name == "core.sqlite3" and digest == B.sha256_file(os.path.join(out, "core.sqlite3"))
    copy = raw(os.path.join(out, "core.sqlite3"))
    assert copy.execute("PRAGMA journal_mode").fetchone()[0] == "delete"
    assert copy.execute("SELECT instance_id FROM operations_instance").fetchone()[0] == core.instance["instance_id"]
    report = B.restore_check(os.path.join(out, "core.sqlite3"), MODULES)
    assert report["sha256"] == "matches" and report["integrity"] == "ok" and report["schema"]["operations"] == 4


def test_two_backups_in_one_second_do_not_collide(core, tmp_path):
    core.clock = lambda: 1_800_000_000
    a, b = core.backup(str(tmp_path / "bk")), core.backup(str(tmp_path / "bk"))
    assert a != b and b.endswith("-2")


def test_a_backup_taken_while_writes_run_is_consistent(core, tmp_path):
    stop = threading.Event()

    def writes():
        i = 0
        while not stop.is_set():
            i += 1
            core.writers["core"].call(lambda c, i=i: c.execute("INSERT INTO t_rows VALUES (?)", (i,)))
    t = threading.Thread(target=writes)
    t.start()
    try:
        outs = [core.backup(str(tmp_path / "bk")) for _ in range(3)]
    finally:
        stop.set()
        t.join()
    for out in outs:
        c = raw(os.path.join(out, "core.sqlite3"))
        n, mx = c.execute("SELECT count(*), coalesce(max(i), 0) FROM t_rows").fetchone()
        assert n == mx  # rows 1..n with no gap: one snapshot
        B.restore_check(os.path.join(out, "core.sqlite3"), MODULES)


def test_a_copy_that_does_not_match_its_sha256_is_refused(core, tmp_path):
    out = core.backup(str(tmp_path / "bk"))
    path = os.path.join(out, "core.sqlite3")
    with open(path, "r+b") as f:
        f.seek(63)
        f.write(b"\x01")  # PRAGMA user_version: a valid database, only not the one that was copied
    with pytest.raises(B.CheckFailed, match="sha256 does not match"):
        B.restore_check(path, MODULES)


def test_a_corrupt_copy_is_refused(core, tmp_path):
    out = core.backup(str(tmp_path / "bk"))
    path = os.path.join(out, "core.sqlite3")
    os.unlink(path + ".sha256")
    with open(path, "r+b") as f:
        f.seek(4096 + 8)
        f.write(os.urandom(2048))
    with pytest.raises(B.CheckFailed):
        B.restore_check(path, MODULES)


def test_a_copy_from_newer_code_is_refused(core, tmp_path):
    out = core.backup(str(tmp_path / "bk"))
    path = os.path.join(out, "core.sqlite3")
    os.unlink(path + ".sha256")
    c = raw(path)
    c.execute("INSERT INTO schema_migrations VALUES ('operations', 5, 'x', 0)")
    c.close()
    with pytest.raises(B.CheckFailed, match="newer than this code"):
        B.restore_check(path, MODULES)


def test_restore_check_does_not_change_the_copy(core, tmp_path):
    out = core.backup(str(tmp_path / "bk"))
    path = os.path.join(out, "core.sqlite3")
    before = B.sha256_file(path)
    B.restore_check(path, MODULES)
    assert B.sha256_file(path) == before and sorted(os.listdir(out)) == ["SHA256SUMS", "core.sqlite3", "core.sqlite3.sha256"]


def test_the_commands(core, tmp_path, capsys):
    cfg = tmp_path / "c.toml"
    cfg.write_text(f'config_version = 1\n[storage]\ndata_dir = "{core.cfg.data_dir}"\n')
    assert main(["--config", str(cfg), "backup", str(tmp_path / "cli")]) == 0
    out = capsys.readouterr().out.strip()
    assert main(["restore-check", os.path.join(out, "core.sqlite3")]) == 0
    assert '"integrity": "ok"' in capsys.readouterr().out
    assert main(["restore-check", str(tmp_path / "missing.sqlite3")]) == 1
    assert main(["--config", str(cfg), "check"]) == 0  # online, beside the running core
    assert capsys.readouterr().out.strip() == "core: ok"


def test_a_whole_backup_is_checked_against_its_sums(core, tmp_path):
    out = core.backup(str(tmp_path / "bk"))
    sums = os.path.join(out, "SHA256SUMS")
    assert os.stat(sums).st_mode & 0o777 == 0o600
    good = open(sums).read()
    assert good == f"{B.sha256_file(os.path.join(out, 'core.sqlite3'))}  core.sqlite3\n"
    report = B.restore_check_set(out + "/", MODULES)
    assert report["backup"] == os.path.basename(out) and report["sealed_root"] is False
    assert [f["integrity"] for f in report["files"]] == ["ok"]

    def refused(match):
        with pytest.raises(B.CheckFailed, match=match):
            B.restore_check_set(out, MODULES)
    for text, match in (("", "names no file"), (good * 2, "not a digest"), (good + "x\n", "not a digest"),
                        (good.replace("core.sqlite3", "../core.sqlite3"), "not a digest"),
                        ("0" * 64 + good[64:], "core.sqlite3: sha256 does not match")):
        with open(sums, "w") as f:
            f.write(text)
        refused(match)
    with open(sums, "w") as f:
        f.write(good)
    with open(os.path.join(out, "root-seal.json"), "w") as f:
        f.write("{}")
    refused("not named .'root-seal.json'.")
    os.unlink(os.path.join(out, "root-seal.json"))
    os.unlink(sums)
    refused("no readable SHA256SUMS")
