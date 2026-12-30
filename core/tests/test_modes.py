"""File modes (Issue #421): the process umask, the data and backup directories tightened to 0700 or the start
refused, the database files and the backup sidecar 0600."""
import os

import pytest

from helpers import make_cfg, write_toml
from mecon_core import backup as B
from mecon_core import service
from mecon_core.cli import main
from mecon_core.errors import StartRefused
from mecon_core.service import Core


def mode(path) -> int:
    return os.stat(path).st_mode & 0o777


@pytest.fixture
def permissive_umask():
    old = os.umask(0o022)
    yield
    os.umask(old)


def test_the_cli_sets_the_umask_so_sqlite_files_are_0600(tmp_path, permissive_umask, capsys):
    cfg = write_toml(tmp_path / "c.toml", str(tmp_path / "data"))
    assert main(["--config", cfg, "migrate", "up"]) == 0
    data = tmp_path / "data"
    assert os.umask(0o077) == 0o077
    assert mode(data / "core.sqlite3") == 0o600
    # the first write through the core's own writer, with the -wal and -shm files present while it is open
    core = Core(make_cfg(tmp_path), clock=lambda: 1_800_000_000).open()
    try:
        core.writers["core"].call(lambda c: c.execute("INSERT INTO write_probe (id, at) VALUES (1, 1)"))
        names = sorted(n for n in os.listdir(data) if n.startswith("core.sqlite3"))
        assert names == ["core.sqlite3", "core.sqlite3-shm", "core.sqlite3-wal"]
        assert {n: mode(data / n) for n in names} == {n: 0o600 for n in names}
    finally:
        core.close()


def test_a_data_dir_created_0755_is_tightened_to_0700(tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    os.chmod(data, 0o755)
    Core(make_cfg(tmp_path)).open().close()
    assert mode(data) == 0o700


def test_an_existing_backup_dir_is_tightened_to_0700(tmp_path):
    bk = tmp_path / "bk"
    bk.mkdir()
    os.chmod(bk, 0o755)
    Core(make_cfg(tmp_path, backup_dir=str(bk))).open().close()
    assert mode(bk) == 0o700


@pytest.mark.parametrize("which", ["data", "backup"])
def test_a_dir_that_stays_accessible_refuses_the_start_with_the_reason(tmp_path, monkeypatch, which):
    data, bk = tmp_path / "data", tmp_path / "bk"
    data.mkdir()
    bk.mkdir()
    target = data if which == "data" else bk
    os.chmod(data, 0o700)
    os.chmod(bk, 0o700)
    os.chmod(target, 0o750)
    real = os.chmod

    def chmod(path, m, *a, **k):  # as when the directory belongs to another user
        if str(path) == str(target):
            raise PermissionError(1, "Operation not permitted")
        return real(path, m, *a, **k)
    monkeypatch.setattr(service.os, "chmod", chmod)
    core = Core(make_cfg(tmp_path, backup_dir=str(bk)))
    with pytest.raises(StartRefused) as e:
        core.open()
    assert f"{'data_dir' if which == 'data' else 'backup_dir'} {target}" in str(e.value) and "0750" in str(e.value)
    assert core.writers == {}  # nothing started, nothing written
    assert not (data / "core.sqlite3").exists()


def test_serve_and_migrate_report_the_refusal(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr("mecon_core.jsonlog.configure", lambda *a, **kw: None)  # in this process: pytest's logging stays
    data = tmp_path / "data"
    data.mkdir()
    os.chmod(data, 0o755)
    monkeypatch.setattr(service.os, "chmod", lambda *a, **k: (_ for _ in ()).throw(PermissionError(1, "no")))
    cfg = write_toml(tmp_path / "c.toml", str(data))
    assert main(["--config", cfg, "serve"]) == 1
    assert "start refused: data_dir" in capsys.readouterr().err
    assert main(["--config", cfg, "migrate", "up"]) == 1
    assert "migrate refused: data_dir" in capsys.readouterr().err
    assert not (data / "core.sqlite3").exists()


def test_the_backup_sidecar_is_0600_whatever_the_umask(tmp_path, permissive_umask):
    core = Core(make_cfg(tmp_path)).open()
    try:
        out = core.backup(str(tmp_path / "out"))
    finally:
        core.close()
    sidecar = os.path.join(out, "core.sqlite3.sha256")
    assert mode(sidecar) == 0o600 and mode(out) == 0o700
    assert B.restore_check(os.path.join(out, "core.sqlite3"), Core(make_cfg(tmp_path)).modules)["file"]
