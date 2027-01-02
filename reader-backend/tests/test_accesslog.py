"""The request id and the access line (``accesslog.py``): the echo, the id made when none is usable, the same id in the
error body and in the call to the core, and one line per request that holds nothing a caller could want kept out."""
import asyncio
import io
import json
import logging
import os
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest

from mecon_reader_backend import accesslog, jsonlog
from mecon_reader_backend.app import COOKIE, PREFIX
from mecon_reader_backend.http_core import HttpReaderCore
from mecon_reader_backend.http_coverage import HttpCoverageCore
from mecon_reader_backend.http_events import HttpEventCore
from mecon_reader_backend.http_lookup import HttpSessionLookup
from mecon_reader_backend.http_diagnostics import HttpDiagnosticsCore
from mecon_reader_backend.http_nativepush import HttpNativePushCore
from mecon_reader_backend.http_operator_reads import HttpOperatorReads
from mecon_reader_backend.http_tokens import HttpTokenCore
from mecon_reader_backend.ports import CoreError
from stub_core import serve
from test_facade import Rig
from test_http_core import C
from test_http_lookup import Scripted, answer, token_file

ID = "123e4567-E89B-42d3-a456-426614174000"  # mixed case: the echo changes nothing
UUID = re.compile(r"[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
MALFORMED = ["", "not-a-uuid", ID + "0", ID[:-1], ID.replace("-", ""), "{" + ID + "}", ID + " x", "g" + ID[1:],
             "urn:uuid:" + ID, ID.replace("1", "\u00b9", 1).encode("latin-1")]
FIELDS = {"ts", "level", "logger", "msg", "method", "route", "status", "duration_ms", "account", "request_id"}


@pytest.fixture
def access():
    """The access lines as the service writes them, read back from its own formatter."""
    out = io.StringIO()
    handler = logging.StreamHandler(out)
    handler.setFormatter(jsonlog.JsonFormatter())
    logger = logging.getLogger("mecon_reader_backend.access")
    before = logger.level
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    yield lambda: [json.loads(x) for x in out.getvalue().splitlines()]
    logger.removeHandler(handler)
    logger.setLevel(before)


def run(coro):
    return asyncio.run(asyncio.wait_for(coro, 30))


def get(path, headers=None, user=None, method="GET", **kw):
    async def go():
        rig = Rig()
        async with rig.client(user) as c:
            return await c.request(method, path, headers=headers, **kw), rig
    return run(go())


@pytest.mark.parametrize("path,method,status", [
    (PREFIX + "/health", "GET", 200), (PREFIX + "/session", "GET", 401), (PREFIX + "/contacts", "GET", 401),
    (PREFIX + "/no-such", "GET", 404), (PREFIX + "/session", "PUT", 405), ("/elsewhere", "GET", 404)])
def test_a_uuid_is_echoed_byte_for_byte_and_is_the_error_bodys_id(path, method, status):
    r, _ = get(path, {"X-Request-Id": ID}, method=method)
    assert r.status_code == status and r.headers.get_list("x-request-id") == [ID]
    if status >= 400:
        assert r.json()["request_id"] == ID


@pytest.mark.parametrize("sent", [None, *MALFORMED])
def test_without_a_usable_id_the_server_makes_one_and_refuses_nothing(sent):
    headers = None if sent is None else {"X-Request-Id": sent}
    r, _ = get(PREFIX + "/health", headers)
    assert r.status_code == 200
    [made] = r.headers.get_list("x-request-id")
    assert UUID.fullmatch(made) and made != ID
    e, _ = get(PREFIX + "/session", headers)
    assert e.status_code == 401 and e.json()["request_id"] == e.headers["x-request-id"] != made


def test_two_ids_on_one_request_are_malformed():
    r, _ = get(PREFIX + "/health", [("X-Request-Id", ID), ("X-Request-Id", ID)])
    assert UUID.fullmatch(r.headers["x-request-id"]) and r.headers["x-request-id"] != ID


def test_one_line_per_request_with_the_template_and_the_account(access):
    r, rig = get(PREFIX + "/conversations/cnv_private_0001/messages?limit=1", {"X-Request-Id": ID}, user="alice")
    [line] = access()
    assert set(line) == FIELDS
    assert (line["level"], line["logger"], line["msg"]) == ("info", "mecon_reader_backend.access", "request")
    assert (line["method"], line["route"], line["status"], line["request_id"]) == (
        "GET", PREFIX + "/conversations/{conversation_id}/messages", r.status_code, ID)
    assert isinstance(line["duration_ms"], float) and line["duration_ms"] >= 0
    assert line["account"] == rig.world.users["alice"].id


def test_a_line_holds_no_path_query_header_body_or_credential(access):
    secret = "s3cretvalue"

    async def go():
        rig = Rig()
        async with rig.client("alice") as c:
            await c.get(f"{PREFIX}/conversations/{secret}/messages", params={"q": secret})
            await c.get(f"/{secret}", params={"token": secret})
            await c.post(PREFIX + "/reports", json={"note": secret}, headers={"X-CSRF-Token": secret})
            await c.post(PREFIX + "/login/start", json={"email": secret + "@example.org"})
            c.cookies.clear()
            await c.get(PREFIX + "/session", headers={"Authorization": "Bearer " + secret, "X-Request-Id": secret})
            await c.get(PREFIX + "/session", headers={"Cookie": f"{COOKIE}={secret}", "User-Agent": secret})
        return rig.session.credential
    credential = run(go())
    lines = access()
    assert len(lines) == 6 and all(set(x) == FIELDS for x in lines)
    text = json.dumps(lines)
    assert secret not in text and credential not in text
    assert lines[1]["route"] is None and lines[1]["status"] == 404  # no template, and the path is not put in its place
    assert [x["account"] for x in lines[-2:]] == [None, None]


def test_an_answer_that_breaks_off_is_logged_and_an_unstarted_one_has_no_status(access):
    logger = logging.getLogger("mecon_reader_backend.access")

    async def fails(scope, receive, send):
        if scope["path"] == "/late":
            await send({"type": "http.response.start", "status": 200, "headers": [(b"X-Request-ID", b"inner")]})
        raise RuntimeError("boom")

    sent = []

    async def send(message):
        sent.append(message)

    async def go():
        for path in ("/late", "/early"):
            with pytest.raises(RuntimeError):
                await accesslog.AccessLog(fails, logger)(
                    {"type": "http", "method": "GET", "path": path, "headers": [(b"x-request-id", ID.encode())]}, None, send)
            assert accesslog.outgoing() == {}
    run(go())
    assert [x["status"] for x in access()] == [200, None]
    assert sent[0]["headers"] == [(b"x-request-id", ID.encode())]  # one value: an inner one is replaced


def test_a_quiet_route_is_logged_at_info_only_when_it_fails(access):
    class Probe:
        path = "/healthz"

    async def app(scope, receive, send):
        scope["route"] = Probe
        await send({"type": "http.response.start", "status": scope["answer"], "headers": []})

    async def send(message):
        pass

    log = accesslog.AccessLog(app, logging.getLogger("mecon_reader_backend.access"), quiet=("/healthz",))
    for status in (200, 503):
        run(log({"type": "http", "method": "GET", "path": "/healthz", "headers": [], "answer": status}, None, send))
    assert [x["status"] for x in access()] == [503]


@pytest.mark.parametrize("adapter,call", [
    (HttpSessionLookup, lambda a: a.resolve("synthetic_cookie_value_alice_0123456789", "read")),
    (HttpReaderCore, lambda a: a._call("startLogin", {})),
    (HttpTokenCore, lambda a: a._call("listTokens", {})),
    (HttpCoverageCore, lambda a: a._call("listCoverageSources", {})),
    (HttpNativePushCore, lambda a: a._call("registerNativePush", C, {})),
    (HttpDiagnosticsCore, lambda a: a.submit(C, {"records": []})),
    (HttpEventCore, lambda a: a.read_events(C, since=None, device=None, request_id=None, limit=1)),
    (HttpOperatorReads, lambda a: a.read("listJobs", C, {})),
])
def test_every_adapter_sends_the_requests_id_to_the_core(tmp_path, adapter, call):
    core = Scripted(answer(503, {"code": "core_unavailable", "retryable": True}))

    async def go():
        async with serve(core) as base:
            a = adapter(base, token_file(tmp_path), timeout_s=2.0)
            try:
                async def app(scope, receive, send):
                    try:
                        await call(a)
                    except CoreError:
                        pass
                scope = {"type": "http", "method": "GET", "path": "/", "headers": [(b"x-request-id", ID.encode())]}
                await accesslog.AccessLog(app, logging.getLogger("mecon_reader_backend.access"))(scope, None, None)
                await app(None, None, None)
            finally:
                await a.aclose()
    run(go())
    assert [r["headers"].get("x-request-id") for r in core.seen] == [ID, None]  # and none outside a request


def test_the_served_facade_writes_one_line_and_no_query_string(tmp_path):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    env = {k: v for k, v in os.environ.items() if not k.startswith("MECON_")} | {
        "PYTHONPATH": str(Path(accesslog.__file__).parents[1])}
    p = subprocess.Popen([sys.executable, "-m", "mecon_reader_backend", "--core-url", "http://core.invalid:9", "--token-file",
                          str(token_file(tmp_path)), "--port", str(port)], env=env, stdout=subprocess.DEVNULL,
                         stderr=subprocess.PIPE, text=True)
    try:
        for _ in range(300):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{port}{PREFIX}/health?q=s3cretvalue", timeout=5).close()
                break
            except OSError as e:
                if isinstance(e, urllib.error.HTTPError):
                    break
                assert p.poll() is None, p.stderr.read()
                time.sleep(0.05)
    finally:
        p.terminate()
        err = p.communicate(timeout=30)[1]
    lines = [json.loads(x) for x in err.splitlines()]
    assert [x["route"] for x in lines if x["msg"] == "request"] == [PREFIX + "/health"]
    assert "s3cretvalue" not in err and not [x for x in lines if x["logger"] == "uvicorn.access"]
