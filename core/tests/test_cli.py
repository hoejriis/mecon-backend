"""The operator commands: migrate (backup first, one process per directory), check, usage."""
import os

import pytest

from helpers import raw, schema, write_toml
from mecon_core import migrations as M
from mecon_core.cli import main
from mecon_core.service import Core
from mecon_core.config import load


@pytest.fixture
def cfg(tmp_path):
    return write_toml(tmp_path / "c.toml", str(tmp_path / "data"), extra="migrate_on_start = false")


def test_migrate_up_down_up_from_the_command_line(cfg, tmp_path, capsys):
    data = tmp_path / "data"
    assert main(["--config", cfg, "migrate", "up"]) == 0
    assert "operations: up 1 2" in capsys.readouterr().out
    assert not (data / "backups").exists()  # a fresh database has nothing to back up
    first = schema(str(data / "core.sqlite3"))
    assert main(["--config", cfg, "migrate", "down", "--module", "operations"]) == 0
    out = capsys.readouterr().out
    assert "operations: down 4" in out and "backup: " in out
    bk = out.split("backup: ")[1].split()[0]
    assert M.applied(raw(os.path.join(bk, "core.sqlite3")))["operations"]  # taken before the step was undone
    assert main(["--config", cfg, "migrate", "up", "--module", "operations", "--to", "4"]) == 0
    assert schema(str(data / "core.sqlite3")) == first
    assert main(["--config", cfg, "migrate", "up"]) == 0
    assert "nothing to do" in capsys.readouterr().out


def test_migrate_needs_a_module_for_down_and_for_to(cfg):
    assert main(["--config", cfg, "migrate", "down"]) == 2
    assert main(["--config", cfg, "migrate", "up", "--to", "1"]) == 2
    with pytest.raises(SystemExit):
        main(["--config", cfg, "migrate", "up", "--module", "weather"])


def test_migrate_is_refused_while_the_service_holds_the_directory(cfg, capsys):
    core = Core(load(cfg)).open()
    try:
        assert main(["--config", cfg, "migrate", "up"]) == 1
        assert "stop the service first" in capsys.readouterr().err
    finally:
        core.close()


def test_migrate_is_refused_on_a_changed_step(cfg, tmp_path, capsys):
    assert main(["--config", cfg, "migrate", "up"]) == 0
    c = raw(str(tmp_path / "data" / "core.sqlite3"))
    c.execute("UPDATE schema_migrations SET checksum = 'x'")
    c.close()
    assert main(["--config", cfg, "migrate", "down", "--module", "operations"]) == 1
    assert "has changed" in capsys.readouterr().err
    assert M.applied(raw(str(tmp_path / "data" / "core.sqlite3")))["operations"]  # nothing undone


def test_check_reports_a_broken_file(cfg, tmp_path, capsys):
    assert main(["--config", cfg, "migrate", "up"]) == 0
    c = raw(str(tmp_path / "data" / "core.sqlite3"))
    c.execute("PRAGMA foreign_keys=OFF")
    c.execute("CREATE TABLE p (id INTEGER PRIMARY KEY)")
    c.execute("CREATE TABLE ch (pid INTEGER REFERENCES p (id))")
    c.execute("INSERT INTO ch VALUES (1)")
    c.close()
    capsys.readouterr()
    assert main(["--config", cfg, "check"]) == 1
    assert "foreign_key_check" in capsys.readouterr().out


def test_serve_refuses_a_bad_start_with_status_1(cfg, tmp_path, capsys, monkeypatch):
    monkeypatch.setattr("mecon_core.jsonlog.configure", lambda *a, **kw: None)  # in this process: pytest's logging stays
    assert main(["--config", cfg, "migrate", "up"]) == 0
    c = raw(str(tmp_path / "data" / "core.sqlite3"))
    c.execute("INSERT INTO schema_migrations VALUES ('operations', 9, 'x', 0)")
    c.close()
    assert main(["--config", cfg, "serve"]) == 1
    err = capsys.readouterr().err
    assert "start refused" in err and "newer than this code" in err


def test_no_command_is_usage(cfg):
    assert main(["--config", cfg]) == 2


def test_a_bad_config_refuses_every_command(tmp_path, capsys):
    bad = tmp_path / "bad.toml"
    bad.write_text("config_version = 1\n")
    for cmd in (["serve"], ["check"], ["migrate", "up"], ["backup", str(tmp_path / "b")]):
        assert main(["--config", str(bad), *cmd]) == 1
    assert not (tmp_path / "b").exists()


def test_status_prints_the_detail_the_health_routes_leave_out(cfg, tmp_path, capsys):
    assert main(["--config", cfg, "status"]) == 1  # nothing has started here yet
    assert "nothing has started" in capsys.readouterr().err
    assert main(["--config", cfg, "migrate", "up"]) == 0
    capsys.readouterr()
    core = Core(load(cfg)).open()
    try:
        assert main(["--config", cfg, "status"]) == 0  # beside a serving process
    finally:
        core.close()
    import json
    s = json.loads(capsys.readouterr().out)
    assert s["instance_id"] == core.instance["instance_id"] and s["behind_head"] == []
    from mecon_core import __version__
    assert s["app"] == __version__ and s["config_version"] == 1 and s["schema"]["operations"] == 4
    assert set(s["schema"]) == {"messaging", "identity", "devices", "observations", "federation", "operations",
                                "tokens", "jobs", "coverage_sources", "custody", "leases", "diagnostics"}
