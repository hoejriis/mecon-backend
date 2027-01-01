"""Which build answers: GET /version, and reader-core's getHealth (GET /reader/health) with the build's commit."""
import pytest
from starlette.testclient import TestClient

from helpers import make_cfg
from identity_helpers import BASE_URL, ORIGIN, key_file, token_file
from mecon_core.app import create_app
from mecon_core.config import IdentityConfig
from mecon_core.identity import api as identity_api
from mecon_core.service import Core
from mecon_core.version import build_info

COMMIT = "0123456789abcdef0123456789abcdef01234567"
BUILD = {"VERSION": "1.2.3", "REVISION": COMMIT, "BUILT_AT": "2026-12-29T13:30:00Z"}


@pytest.fixture
def built(monkeypatch):
    for k, v in BUILD.items():
        monkeypatch.setenv(k, v)


@pytest.fixture
def client(built, tmp_path):
    """A core of a known build with [identity]; ``client.token_header`` is the service token's header."""
    core = Core(make_cfg(tmp_path, writer_queue=2)).open()
    path, token = token_file(tmp_path)
    ident = identity_api.Identity(core, IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                                                       hmac_key_file=key_file(tmp_path)), sweep_s=3600)
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident)) as c:
        c.core, c.token_header = core, {"Authorization": f"Bearer {token}"}
        yield c
    core.close()


def test_version_names_the_build_without_a_credential_and_nothing_else(client):
    r = client.get("/version")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    assert r.json() == {"service": "mecon-core", "version": "1.2.3", "commit": COMMIT, "built_at": BUILD["BUILT_AT"]}
    assert client.post("/version").status_code == 405


def test_version_is_served_without_identity_and_reader_health_is_not(built, tmp_path):
    core = Core(make_cfg(tmp_path)).open()
    with TestClient(create_app(core, close_on_shutdown=False)) as c:
        assert c.get("/version").json()["commit"] == COMMIT
        assert c.get("/reader/health").status_code == 404
    core.close()


@pytest.mark.parametrize("env", [{}, {"VERSION": "dev", "REVISION": "unknown", "BUILT_AT": "unknown"},
                                 {"VERSION": "", "REVISION": " ", "BUILT_AT": ""}])
def test_a_build_nobody_stamped_says_null(env):
    assert build_info(env) == {"service": "mecon-core", "version": None, "commit": None, "built_at": None}


def test_reader_health_is_ok_with_the_commit(client):
    r = client.get("/reader/health", headers=client.token_header)
    assert r.status_code == 200 and r.json() == {"status": "ok", "commit": COMMIT}
    assert r.headers["cache-control"] == "no-store"


@pytest.mark.parametrize("headers", [{}, {"Authorization": "Bearer wrong"}])
def test_reader_health_needs_the_service_token(client, headers):
    r = client.get("/reader/health", headers=headers)
    assert r.status_code == 401 and r.json() == {"code": "service_unauthorized"} and COMMIT not in r.text


def test_reader_health_is_degraded_when_a_check_of_readyz_fails(client):
    client.core.integrity_ok = False
    assert client.get("/readyz").status_code == 503
    r = client.get("/reader/health", headers=client.token_header)
    assert r.status_code == 200 and r.json() == {"status": "degraded", "commit": COMMIT}


def test_reader_health_is_503_when_the_core_cannot_write(client):
    client.core.writers["core"].stop()
    r = client.get("/reader/health", headers=client.token_header)
    assert r.status_code == 503 and r.json() == {"code": "core_unavailable", "retryable": True}
