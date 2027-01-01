"""``mecon-core token mint`` (``tokens.commands``): refused without ``MECON_TEST_STACK=1`` before anything is read or
made, and under it the same mint, with the same refusals and audit, as the route's."""
import json

import pytest

from helpers import raw, write_toml
from mecon_core import cli
from mecon_core.tokens import api as tokens_api

NOT_A_TEST_STACK = [None, "", "0", "2", "11", "true", "yes", " 1", "1 "]


@pytest.fixture
def world(tmp_path, monkeypatch, capsys):
    """A data directory with an Instance Admin and an ordinary user; returns (config path, run)."""
    monkeypatch.delenv("MECON_TEST_STACK", raising=False)
    extra = '[identity]\norigins = ["https://reader.test"]\npublic_base_url = "https://reader.test/api/reader/v1"\n'
    for name in ("token_file", "hmac_key_file"):
        p = tmp_path / name
        p.write_text(name[0] * 48)
        p.chmod(0o600)
        extra += f'{name} = "{p}"\n'
    path = write_toml(tmp_path / "core.toml", str(tmp_path / "data"), extra=extra)

    def run(*args):
        status = cli.main(["--config", path, *args])
        out = capsys.readouterr()
        return status, out.out, out.err

    assert run("bootstrap-admin", "admin@example.org", "--print-link-to-file", str(tmp_path / "l1"))[0] == 0
    assert run("invite", "user@example.org", "--print-link-to-file", str(tmp_path / "l2"))[0] == 0
    return tmp_path / "data" / "core.sqlite3", run


def mint(run, *extra, account="admin@example.org", area="devices"):
    return run("token", "mint", "--account", account, "--area", area, *extra)


@pytest.mark.parametrize("value", NOT_A_TEST_STACK)
def test_refused_unless_the_flag_is_exactly_1(world, monkeypatch, value):
    db, run = world
    if value is not None:
        monkeypatch.setenv("MECON_TEST_STACK", value)
    status, out, err = mint(run)
    assert (status, out) == (1, "") and "MECON_TEST_STACK=1" in err
    assert raw(str(db)).execute("SELECT count(*) FROM tokens_tokens").fetchone() == (0,)


def test_the_refusal_comes_before_the_config_and_the_data_directory(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv("MECON_TEST_STACK", raising=False)
    path = write_toml(tmp_path / "core.toml", str(tmp_path / "data"))
    for config in (path, str(tmp_path / "absent.toml")):
        assert cli.main(["--config", config, "token", "mint", "--account", "x", "--area", "devices"]) == 1
        assert "only on a throwaway test stack" in capsys.readouterr().err
    assert not (tmp_path / "data").exists()


def test_under_the_flag_the_secret_is_a_live_agent_token_with_an_audit_entry(world, monkeypatch):
    db, run = world
    monkeypatch.setenv("MECON_TEST_STACK", "1")
    status, out, err = mint(run, "--area", "events", "--label", "journey", "--expires-in-s", "600")
    secret = out.strip()
    assert status == 0 and out == secret + "\n" and secret.startswith("mtk_") and secret not in err
    c = raw(str(db))
    c.row_factory = None
    binding = {"areas": ["devices", "events"], "access": "read"}
    rows = c.execute("SELECT * FROM tokens_tokens").fetchall()
    assert len(rows) == 1 and secret not in json.dumps(rows, default=str) and json.dumps(rows, default=str).count("journey")
    now = int(c.execute("SELECT created_at FROM tokens_tokens").fetchone()[0])
    grant = tokens_api.agent_by_secret(c, secret, now)
    assert grant is not None and sorted(grant.areas) == binding["areas"] and grant.access == binding["access"]
    assert tokens_api.agent_by_secret(c, secret, now + 600) is None
    assert c.execute("SELECT count(*) FROM tokens_audit").fetchone() == (1,)


@pytest.mark.parametrize("account,extra", [("user@example.org", ()), ("nobody@example.org", ()),
                                           ("admin@example.org", ("--expires-in-s", "59")),
                                           ("admin@example.org", ("--fleet", "flt_" + "0" * 32))])
def test_the_routes_own_refusals_stand_under_the_flag(world, monkeypatch, account, extra):
    db, run = world
    monkeypatch.setenv("MECON_TEST_STACK", "1")
    status, out, err = mint(run, *extra, account=account)
    assert (status, out) == (1, "") and "token mint refused" in err
    assert raw(str(db)).execute("SELECT count(*) FROM tokens_tokens").fetchone() == (0,)
