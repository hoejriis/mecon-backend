"""The TOML config: config_version 1, unknown keys refused, bounds checked, secrets only by path."""
import pytest

from mecon_core import config as C
from mecon_core.cli import main


def parse(text, tmp_path):
    p = tmp_path / "c.toml"
    p.write_text(text)
    return C.load(str(p))


def test_a_minimal_config_takes_the_defaults(tmp_path):
    cfg = parse('config_version = 1\n[storage]\ndata_dir = "/srv/x"\n', tmp_path)
    assert cfg.data_dir == "/srv/x" and cfg.backup_dir == "/srv/x/backups"
    assert (cfg.writer_queue, cfg.busy_timeout_ms, cfg.migrate_on_start, cfg.host, cfg.port) == \
        (1000, 5000, True, "127.0.0.1", 8080)


def test_every_key_is_read(tmp_path):
    cfg = parse('config_version = 1\n[storage]\ndata_dir = "/d"\nbackup_dir = "/b"\nwriter_queue = 7\n'
                'busy_timeout_ms = 10\nmigrate_on_start = false\n[http]\nhost = "0.0.0.0"\nport = 9000\n', tmp_path)
    assert (cfg.backup_dir, cfg.writer_queue, cfg.busy_timeout_ms, cfg.migrate_on_start, cfg.host, cfg.port) == \
        ("/b", 7, 10, False, "0.0.0.0", 9000)


@pytest.mark.parametrize("text, reason", [
    ('[storage]\ndata_dir = "/d"\n', "config_version is missing"),
    ('config_version = 2\n[storage]\ndata_dir = "/d"\n', "not supported"),
    ('config_version = true\n[storage]\ndata_dir = "/d"\n', "not supported"),
    ('config_version = 1\n', "storage.data_dir is missing"),
    ('config_version = 1\nlisten = 1\n[storage]\ndata_dir = "/d"\n', "unknown config keys: ['listen']"),
    ('config_version = 1\n[storage]\ndata_dir = "/d"\ntoken = "x"\n', "unknown config keys in [storage]: ['token']"),
    ('config_version = 1\n[storage]\ndata_dir = "/d"\n[http]\nport = 0\n', "http.port is outside"),
    ('config_version = 1\n[storage]\ndata_dir = "/d"\n[http]\nhealth_probe_interval_s = 0\n', "health_probe_interval_s is outside"),
    ('config_version = 1\n[storage]\ndata_dir = "/d"\n[http]\nport = "80"\n', "http.port is not an integer"),
    ('config_version = 1\n[storage]\ndata_dir = "/d"\nwriter_queue = true\n', "storage.writer_queue is not an integer"),
    ('config_version = 1\n[storage]\ndata_dir = "/d"\nwriter_queue = 0\n', "storage.writer_queue is outside"),
    ('config_version = 1\n[storage]\ndata_dir = ""\n', "storage.data_dir is empty"),
    ('config_version = 1\n[storage]\ndata_dir = "/d"\nmigrate_on_start = 1\n', "not a bool"),
    ('config_version = 1\nstorage = 3\n', "[storage] is not a table"),
    ('config_version = 1\n[storage\n', "not valid TOML"),
])
def test_a_bad_config_is_refused_with_its_reason(tmp_path, text, reason):
    with pytest.raises(C.ConfigError) as e:
        parse(text, tmp_path)
    assert reason in str(e.value)


def test_a_missing_file_is_refused(tmp_path):
    with pytest.raises(C.ConfigError, match="no config file"):
        C.load(str(tmp_path / "nope.toml"))


def test_no_key_takes_a_secret_by_value():
    assert C.secret_keys_by_value() == []


def test_the_secret_rule_catches_a_key_that_would_take_a_value(monkeypatch):
    monkeypatch.setitem(C.SCHEMA, "auth", {"service_token": (str, False, None), "service_token_file": (str, False, None)})
    assert C.secret_keys_by_value() == ["auth.service_token"]


def test_check_config_answers_0_or_1_with_the_reason(tmp_path, capsys, monkeypatch):
    good = tmp_path / "good.toml"
    good.write_text('config_version = 1\n[storage]\ndata_dir = "/d"\n')
    assert main(["--config", str(good), "--check-config"]) == 0
    bad = tmp_path / "bad.toml"
    bad.write_text('config_version = 1\n[storage]\ndata_dir = "/d"\nsurprise = 1\n')
    assert main(["--config", str(bad), "--check-config"]) == 1
    assert "surprise" in capsys.readouterr().err
    monkeypatch.setenv(C.CONFIG_ENV, str(good))
    assert main(["--check-config"]) == 0
