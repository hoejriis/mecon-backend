"""reader-core ``getHealth`` (``GET /reader/health``) on the core (Issue #510): the facade's health reads it, so a core
that did not serve it read as degraded. The service token first; 503 as ``/healthz`` when the probe fails; ``degraded``
when ``/readyz`` would refuse; the deployed commit or null."""
import pytest

from identity_helpers import rig  # noqa: F401
from mecon_core import app as app_module


def test_without_or_with_a_wrong_service_token_it_is_401_and_says_nothing_else(rig):
    for headers in ({}, rig.auth("not-the-token"), {"Authorization": rig.token}):
        r = rig.client.get("/reader/health", headers=headers)
        assert r.status_code == 401, headers
        assert r.json() == {"code": "service_unauthorized"}


def test_a_healthy_core_answers_ok_and_a_local_build_has_no_commit(rig, monkeypatch):
    monkeypatch.delenv("MECON_CORE_COMMIT", raising=False)
    r = rig.client.get("/reader/health", headers=rig.auth())
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "commit": None}
    assert r.headers["cache-control"] == "no-store"


@pytest.mark.parametrize("value, commit", [
    ("0123456789abcdef0123456789abcdef01234567", "0123456789abcdef0123456789abcdef01234567"),
    ("ABCDEF1", "abcdef1"),
    ("unknown", None),   # the Dockerfile's default REVISION
    ("", None),
    ("abc", None),       # too short to be a commit
    ("0123456789abcdef0123456789abcdef012345678", None),  # 41 digits
    ("g123456", None),
])
def test_the_commit_is_the_images_revision_when_it_is_one(rig, monkeypatch, value, commit):
    monkeypatch.setenv("MECON_CORE_COMMIT", value)
    assert rig.client.get("/reader/health", headers=rig.auth()).json()["commit"] == commit


def test_a_core_that_answers_but_is_not_ready_is_degraded(rig, monkeypatch):
    monkeypatch.setattr(rig.core, "integrity_ok", False)
    r = rig.client.get("/reader/health", headers=rig.auth())
    assert r.status_code == 200
    assert r.json()["status"] == "degraded"
    assert rig.client.get("/readyz").status_code == 503  # the same check /readyz refuses on


def test_a_core_whose_probe_fails_is_503_core_unavailable(rig, monkeypatch):
    def broken(conn):
        raise RuntimeError("the probe cannot be written")

    # The probe runs on the first health read (no earlier request in this rig), so it is the broken one.
    monkeypatch.setattr(app_module, "write_probe", lambda now: broken)
    r = rig.client.get("/reader/health", headers=rig.auth())
    assert r.status_code == 503
    assert r.json() == {"code": "core_unavailable", "retryable": True}
    assert r.headers["retry-after"] == "1"
