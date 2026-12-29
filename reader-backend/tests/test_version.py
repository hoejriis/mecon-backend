"""Which build answers: the facade's GET /version, its own commit in the health answer, and its start-up line."""
import asyncio

import httpx
import pytest

from mecon_reader_backend import FacadeConfig, create_app
from mecon_reader_backend import __main__ as entry
from mecon_reader_backend.app import PREFIX
from mecon_reader_backend.fakes import build
from mecon_reader_backend.version import build_info
from replay import BASE, WORLDS, schema_validator

COMMIT = "0123456789abcdef0123456789abcdef01234567"
CORE_COMMIT = "f" * 40
BUILD = {"MECON_BUILD_VERSION": "1.2.3", "MECON_BUILD_COMMIT": COMMIT, "MECON_BUILD_AT": "2026-12-29T13:30:00Z"}


@pytest.fixture
def built(monkeypatch):
    for k, v in BUILD.items():
        monkeypatch.setenv(k, v)


def get(path, health=None):
    """The answer of a facade over the fake core, whose health is ``health`` (an exception is raised)."""
    async def go():
        _, lookup, core = build(WORLDS["worlds"]["two-fleets"])

        async def answer():
            if isinstance(health, Exception):
                raise health
            return health
        core.health = answer
        app = create_app(lookup, core, FacadeConfig())
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=BASE) as c:
            return await c.get(path)
    return asyncio.run(go())


def test_version_names_the_build_and_nothing_else(built):
    r = get("/version")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    assert r.json() == {"service": "mecon-reader-facade", "version": "1.2.3", "commit": COMMIT,
                        "built_at": BUILD["MECON_BUILD_AT"]}


def test_a_deployments_own_version_variable_changes_nothing():
    generic = {"VERSION": "9.9.9", "REVISION": "f" * 40, "BUILT_AT": "2020-01-01T00:00:00Z"}
    assert build_info(generic) == build_info({})


def test_a_build_nobody_stamped_says_null():
    want = {"service": "mecon-reader-facade", "version": None, "commit": None, "built_at": None}
    assert build_info({}) == want
    assert build_info({"MECON_BUILD_VERSION": "dev", "MECON_BUILD_COMMIT": "unknown", "MECON_BUILD_AT": "unknown"}) == want


@pytest.mark.parametrize("health,want", [
    ({"status": "ok", "commit": CORE_COMMIT}, {"status": "ok", "commit": CORE_COMMIT}),
    (RuntimeError("no core"), {"status": "degraded", "commit": None})])
def test_health_reports_the_facades_commit_beside_the_cores(built, health, want):
    r = get(PREFIX + "/health", health)
    assert r.status_code == 200 and r.json() == {**want, "facade_commit": COMMIT}
    assert schema_validator("Health").is_valid(r.json())


def test_the_start_up_output_names_the_build(built, monkeypatch, capsys):
    monkeypatch.setattr("uvicorn.run", lambda *a, **k: None)
    monkeypatch.setattr(entry, "build", lambda args: (None, None, None))
    assert entry.main(["--core-url", "http://core.invalid:9", "--token-file", "/none"]) == 0
    err = capsys.readouterr().err
    assert f"mecon-reader-facade 1.2.3, commit {COMMIT}, built 2026-12-29T13:30:00Z\n" in err
