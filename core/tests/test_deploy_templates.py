"""The deploy templates the runbooks copy stay loadable by the core's own config parser."""

from pathlib import Path

from mecon_core import config

ROOT = Path(__file__).resolve().parents[2]


def test_public_core_test_template_loads():
    path = ROOT / "deploy/public-core-test/config.toml.example"
    cfg = config.load(str(path))
    assert cfg.broker is not None
    assert cfg.broker.login == "ext-public-core"
    assert cfg.broker.credential_file == "/run/secrets/broker_credential"
    assert cfg.signer is not None
    assert cfg.signer.manager_key_file == "/run/secrets/manager_key"
    # the existing Backend keeps broker administration; this core serves no sign-in route
    assert cfg.broker_admin is None
    assert cfg.identity is None
    # the health routes are unauthenticated: loopback only, read with docker exec
    assert cfg.host == "127.0.0.1"


def test_public_core_test_compose_mounts_secrets_read_only_and_publishes_no_port():
    text = (ROOT / "deploy/public-core-test/compose.yml").read_text(encoding="utf-8")
    assert ":/run/secrets:ro" in text
    assert ":/etc/mecon-core:ro" in text
    assert "read_only: true" in text
    assert "ports:" not in text
