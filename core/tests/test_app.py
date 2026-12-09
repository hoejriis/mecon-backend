"""The internal health routes: /healthz writes a probe and reports versions; /readyz checks head, integrity and the
writer queues; a full queue is 503 core_unavailable, retryable."""
import asyncio
import threading

import pytest
from starlette.testclient import TestClient

from helpers import make_cfg
from mecon_core import __version__
from mecon_core import app as app_module
from mecon_core.app import create_app
from mecon_core.service import Core


@pytest.fixture
def core(tmp_path):
    c = Core(make_cfg(tmp_path, writer_queue=2), clock=lambda: 1_800_000_000).open()
    yield c
    c.close()


def test_healthz_says_only_ok_and_writes_a_probe(core):
    with TestClient(create_app(core, close_on_shutdown=False)) as client:
        r = client.get("/healthz")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    assert r.json() == {"status": "ok"}
    assert core.instance["instance_id"] not in r.text and __version__ not in r.text
    with core.read() as conn:
        assert conn.execute("SELECT at FROM write_probe").fetchone()[0] == 1_800_000_000


def counting_probe(monkeypatch):
    calls = []
    real = app_module.write_probe
    monkeypatch.setattr(app_module, "write_probe", lambda now: (calls.append(now), real(now))[1])
    return calls


def test_healthz_commits_one_probe_per_interval_however_often_it_is_called(core, monkeypatch):
    calls = counting_probe(monkeypatch)
    t = [100.0]
    interval = core.cfg.health_probe_interval_s
    with TestClient(create_app(core, close_on_shutdown=False, monotonic=lambda: t[0])) as client:
        assert [client.get("/healthz").status_code for _ in range(20)] == [200] * 20
        assert len(calls) == 1
        t[0] += interval - 0.1
        assert client.get("/healthz").status_code == 200 and len(calls) == 1
        t[0] += 0.1  # the interval has passed
        assert client.get("/healthz").status_code == 200 and len(calls) == 2


def test_concurrent_healthz_requests_share_one_probe(core, monkeypatch):
    calls = counting_probe(monkeypatch)
    app = create_app(core, close_on_shutdown=False)

    async def burst():
        import httpx
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            return [r.status_code for r in await asyncio.gather(*(c.get("/healthz") for _ in range(15)))]
    assert asyncio.run(burst()) == [200] * 15
    assert len(calls) == 1


def test_a_failed_probe_is_also_held_for_the_interval(core, monkeypatch):
    calls = counting_probe(monkeypatch)
    core.writers["core"].stop()
    with TestClient(create_app(core, close_on_shutdown=False)) as client:
        assert [client.get("/healthz").status_code for _ in range(5)] == [503] * 5
    assert len(calls) == 1


def test_readyz_is_ready_at_head(core):
    with TestClient(create_app(core, close_on_shutdown=False)) as client:
        r = client.get("/readyz")
    assert r.status_code == 200 and r.json() == {"status": "ready"}


def fill(core):
    w = core.writers["core"]
    entered, release = threading.Event(), threading.Event()
    w.submit(lambda c: (entered.set(), release.wait(10)))
    assert entered.wait(5)
    for _ in range(w.bound):
        w.submit(lambda c: None)
    return release


def test_a_full_writer_queue_is_503_core_unavailable(core):
    release = fill(core)
    try:
        with TestClient(create_app(core, close_on_shutdown=False)) as client:
            h = client.get("/healthz")
            r = client.get("/readyz")
    finally:
        release.set()
    assert h.status_code == 503 and h.json() == {"code": "core_unavailable", "retryable": True}
    assert h.headers["retry-after"] == "1"
    assert r.status_code == 503 and r.json() == {"status": "not_ready", "reasons": ["writer queue full"]}
    assert "core" not in r.text.replace("core_unavailable", "")


def test_one_below_the_bound_is_still_ready(core):
    w = core.writers["core"]
    entered, release = threading.Event(), threading.Event()
    w.submit(lambda c: (entered.set(), release.wait(10)))
    assert entered.wait(5)
    w.submit(lambda c: None)  # depth 1 of 2
    try:
        with TestClient(create_app(core, close_on_shutdown=False)) as client:
            assert client.get("/readyz").status_code == 200
    finally:
        release.set()


def test_a_stopped_writer_is_503_core_unavailable(core):
    core.writers["core"].stop()
    with TestClient(create_app(core, close_on_shutdown=False)) as client:
        h = client.get("/healthz")
    assert h.status_code == 503 and h.json()["code"] == "core_unavailable"


def test_a_core_behind_its_head_is_not_ready(tmp_path):
    core = Core(make_cfg(tmp_path, migrate_on_start=False)).open()
    try:
        with TestClient(create_app(core, close_on_shutdown=False)) as client:
            r = client.get("/readyz")
            h = client.get("/healthz")
    finally:
        core.close()
    assert r.status_code == 503 and r.json()["reasons"] == ["migrations behind head"]
    assert "operations" not in r.text
    assert h.status_code == 200 and h.json() == {"status": "ok"}


def test_no_other_route_exists(core):
    with TestClient(create_app(core, close_on_shutdown=False)) as client:
        assert client.get("/").status_code == 404
        assert client.get("/api/reader-core/v1/sessions").status_code == 404
        assert client.post("/healthz").status_code == 405


def test_the_app_closes_the_core_on_shutdown(tmp_path):
    core = Core(make_cfg(tmp_path)).open()
    with TestClient(create_app(core)) as client:
        assert client.get("/healthz").status_code == 200
    assert core.writers == {}
    Core(make_cfg(tmp_path)).open().close()  # the directory lock was released


def test_any_route_that_meets_a_full_queue_answers_503_core_unavailable(core):
    from starlette.responses import JSONResponse

    async def write(request):
        await asyncio.wait_for(core.writers["core"].run(lambda c: None), 5)  # a lost job fails, never hangs
        return JSONResponse({"ok": True})
    app = create_app(core, close_on_shutdown=False)
    app.add_route("/write", write, methods=["POST"])
    with TestClient(app) as client:
        assert client.post("/write").status_code == 200
        release = fill(core)
        try:
            r = client.post("/write")
        finally:
            release.set()
    assert r.status_code == 503 and r.json() == {"code": "core_unavailable", "retryable": True}
