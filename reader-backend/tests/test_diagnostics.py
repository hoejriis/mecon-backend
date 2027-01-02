"""`POST /diagnostics` (Reader API draft 29): the facade's order of checks and its bound, the HTTP adapter against scripted
answers, the core's own check against the contract's schema, and nothing of a batch in an answer or a log line. The
published cases are replayed by `test_cases.py`, `test_facade_interop.py` and, against the real core, by
`test_core_interop.py`."""
import asyncio
import json
import logging
import pathlib
import sys

import pytest

from mecon_reader_backend import FacadeConfig, create_app
from mecon_reader_backend.app import PREFIX
from mecon_reader_backend.fakes import FakeDiagnosticsCore, build
from mecon_reader_backend.http_diagnostics import HttpDiagnosticsCore
from mecon_reader_backend.ports import CoreError
from replay import SAME_ORIGIN, WORLDS
from stub_core import serve
from test_body_bound import ask, signed_in
from test_http_core import C, REF
from test_http_lookup import TOKEN, Scripted, answer, token_file
from test_validation_matches_openapi import DIAG, DIAG_RECORD, schema_validator

PATH = PREFIX + "/diagnostics"
BOUND = 64 * 1024
BATCH = {"records": [DIAG_RECORD, {**DIAG_RECORD, "status": 503}]}


def world(name="two-fleets", core=FakeDiagnosticsCore, **cfg):
    w, lookup, reader = build(WORLDS["worlds"][name])
    w.reader_origins = (SAME_ORIGIN,)
    dc = None if core is None else core(w)
    return w, create_app(lookup, reader, FacadeConfig(reader_origins=(SAME_ORIGIN,), **cfg), diagnostics_core=dc), dc


def send(chunks, *, w=None, headers=None, **kw):
    w, app, dc = w or world(**kw)

    async def go():
        return await ask(app, PATH, chunks, headers if headers is not None else await signed_in(w, app))
    return (*asyncio.run(go()), dc)


def bearer(w, access):
    t = w.mint_agent_token("dora", ["devices", "events", "messaging", "send", "observations"], access)
    return (("authorization", "Bearer " + t.credential), ("content-type", "application/json"))


# ---- the route ----

def test_a_batch_reaches_the_core_as_it_was_sent_for_the_callers_session():
    w = world()
    status, body, _, dc = send([json.dumps(BATCH).encode()], w=w)
    assert (status, body) == (202, {"accepted": 2})
    assert [(b["user"], b["records"]) for b in dc.batches] == [("alice", BATCH["records"])]


@pytest.mark.parametrize("extra,status,read", [(0, 202, 3), (1, 413, 2)])
@pytest.mark.parametrize("declared", [True, False])
def test_65536_bytes_are_accepted_and_one_more_is_refused(extra, status, read, declared):
    raw = json.dumps(BATCH).encode().ljust(BOUND + extra)  # JSON may end in spaces
    chunks = [raw[:40_000], raw[40_000:BOUND + extra - 1], raw[BOUND + extra - 1:]]
    w = world()
    headers = asyncio.run(signed_in(w[0], w[1]))
    if declared:
        headers = (*headers, ("content-length", str(len(raw))))
    got = send(chunks, w=w, headers=headers)
    assert got[0] == status and len(got[3].batches) == (status == 202)
    if status == 413:
        assert (got[1]["code"], got[1]["retryable"]) == ("payload_too_large", False)
        assert got[2] == (0 if declared else 3)
    else:
        assert got[2] == read


def test_the_checks_run_in_the_contracts_order():
    """Each request below also breaks every later rule: too large, not JSON, over the limit."""
    big = [b"x" * 40_000] * 3
    w = world("fleet-roles")
    for _ in range(30):
        assert send([json.dumps(BATCH).encode()], w=w, headers=(h := asyncio.run(signed_in(w[0], w[1])))) and h
    good = asyncio.run(signed_in(w[0], w[1]))
    for _ in range(30):
        assert send([json.dumps(BATCH).encode()], w=w, headers=good)[0] == 202
    no_csrf = tuple(x for x in good if x[0] != "x-csrf-token")
    foreign = tuple(("origin", "https://elsewhere.example.test") if x[0] == "origin" else x for x in good)
    for headers, status, code in [((("origin", SAME_ORIGIN),), 401, "unauthenticated"), (no_csrf, 403, "csrf_failed"),
                                  (foreign, 403, "origin_rejected"), (bearer(w[0], "write"), 403, "forbidden"),
                                  (bearer(w[0], "read"), 403, "forbidden")]:
        got = send(big, w=w, headers=headers)
        assert (got[0], got[1]["code"], got[2]) == (status, code, 0), code  # the body is not read
    assert (lambda g: (g[0], g[1]["code"]))(send(big, w=w, headers=good)) == (413, "payload_too_large")
    assert (lambda g: (g[0], g[1]["code"]))(send([b"{}"], w=w, headers=good)) == (422, "invalid")
    assert (lambda g: (g[0], g[1]["code"]))(send([json.dumps(BATCH).encode()], w=w, headers=good)) == (429, "throttled")


def test_with_no_core_wired_it_is_404_after_the_session_and_before_the_body():
    status, body, read, _ = send([b"x" * 40_000] * 3, core=None)
    assert (status, body["code"], read) == (404, "not_found", 0)
    w = world("fleet-roles", core=None)
    assert send([b"{}"], w=w, headers=bearer(w[0], "write"))[0] == 403
    assert send([b"{}"], w=w, headers=())[0] == 401


def test_a_throttled_batch_says_how_long_to_wait_as_the_document_declares():
    w = world()
    headers = asyncio.run(signed_in(w[0], w[1]))
    for _ in range(30):
        send([json.dumps(BATCH).encode()], w=w, headers=headers)
    status, body, _, _ = send([json.dumps(BATCH).encode()], w=w, headers=headers)
    assert status == 429 and schema_validator("DiagnosticsThrottle").is_valid(body), body


def test_nothing_of_a_refused_batch_is_answered_or_logged(caplog):
    caplog.set_level(logging.DEBUG)
    mark = "canary"
    for bad in ({**DIAG_RECORD, "path": "/" + mark + "1"}, {**DIAG_RECORD, mark: 1}, {**DIAG_RECORD, "kind": mark}):
        status, body, _, _ = send([json.dumps({"records": [bad]}).encode()])
        assert status == 422 and mark not in json.dumps(body)
    assert send([json.dumps({"records": [DIAG_RECORD], mark: 1}).encode()])[0] == 422
    assert mark not in caplog.text


# ---- the core's own check ----

def test_the_cores_check_agrees_with_the_document():
    core = pathlib.Path(__file__).resolve().parents[2] / "core" / "src"
    if str(core) not in sys.path:
        sys.path.append(str(core))
    from mecon_core.diagnostics import store
    val, wrong = schema_validator("DiagnosticsBatch"), []
    for body in DIAG:
        try:
            store.check(body)
            got = True
        except store.Invalid:
            got = False
        if got != val.is_valid(body):
            wrong.append((body, got))
    assert not wrong, wrong[:3]


# ---- the adapter ----

def call(tmp_path, handler, body=BATCH, timeout_s=2.0):
    async def go():
        stub = Scripted(handler)
        async with serve(stub) as url:
            adapter = HttpDiagnosticsCore(url, str(token_file(tmp_path)), timeout_s=timeout_s)
            try:
                try:
                    return await adapter.submit(C, body), stub.seen
                except CoreError as e:
                    return e, stub.seen
            finally:
                await adapter.aclose()
    return asyncio.run(go())


def test_it_posts_the_documented_body_once_with_the_service_token(tmp_path):
    got, seen = call(tmp_path, answer(200, {"accepted": 2}))
    assert got == 2 and len(seen) == 1
    assert seen[0]["path"] == "/diagnostics/submit" and seen[0]["body"] == {"caller": REF, "body": BATCH}
    assert seen[0]["headers"]["authorization"] == "Bearer " + TOKEN


def test_each_refusal_keeps_its_meaning(tmp_path):
    e, _ = call(tmp_path, answer(429, {"code": "throttled", "retryable": True, "retry_after_s": 7}))
    assert (e.kind, e.code, e.retryable, e.retry_after_s, e.extra) == ("throttled", "throttled", True, 7, {"retry_after_s": 7})
    e, _ = call(tmp_path, answer(422, {"code": "invalid", "retryable": False}))
    assert (e.kind, e.code, e.retryable) == ("invalid", "invalid", False)
    e, _ = call(tmp_path, answer(403, {"code": "session_ended", "retryable": False}))
    assert (e.kind, e.code) == ("forbidden", "session_ended")
    e, _ = call(tmp_path, answer(404, "Not Found"))  # a core from before the operation
    assert (e.kind, e.retryable) == ("not_found", False)


@pytest.mark.parametrize("status,body", [
    (200, {"accepted": 1}), (200, {"accepted": 3}), (200, {"accepted": "2"}), (200, {"accepted": 2, "x": 1}), (200, {}),
    (200, [2]), (200, None), (202, {"accepted": 2}), (401, {"code": "service_unauthorized"}),
    (422, {"code": "malformed_request", "retryable": False}), (429, {"code": "throttled", "retryable": True}),
    (429, {"code": "throttled", "retry_after_s": 0}), (429, {"code": "throttled", "retry_after_s": 3601}),
    (429, {"code": "throttled", "retry_after_s": True}), (503, {"code": "core_unavailable", "retryable": True}),
    (500, "x"), (403, {"code": ["session_ended"]})])
def test_any_other_answer_is_unavailable_and_the_batch_is_not_sent_again(tmp_path, status, body):
    e, seen = call(tmp_path, answer(status, body))
    assert isinstance(e, CoreError) and (e.kind, e.code) == ("unavailable", "core_unavailable") and len(seen) == 1


def test_a_core_that_does_not_answer_in_time_is_unavailable(tmp_path, caplog):
    caplog.set_level(logging.DEBUG, logger="mecon_reader_backend")

    async def slow(req, receive, send):
        await asyncio.sleep(1)
    e, seen = call(tmp_path, slow, timeout_s=0.1)
    assert (e.kind, len(seen)) == ("unavailable", 1)
    assert "submitDiagnostics failed" in caplog.text and "URLError" not in caplog.text
