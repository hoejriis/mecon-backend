"""The HTTP adapter of the core's native push token operations (`HttpNativePushCore`), against scripted answers on a
loopback socket: each request is the one the core documents, every answer that breaks the Reader API's schemas or is
not one the contract declares is `core_unavailable`, an answer never carries the token, every refusal keeps its meaning,
and no log line holds the token. The 19 published cases through it are `test_facade_interop.py` and
`test_core_interop.py`."""
import asyncio
import logging

import pytest

from mecon_reader_backend.http_nativepush import HttpNativePushCore, valid_answer
from mecon_reader_backend.ports import CoreError
from stub_core import serve
from test_http_core import C, REF
from test_http_lookup import TOKEN, Scripted, answer, token_file

TOKEN_VALUE = "a1b2c3d4" * 8
BODY = {"platform": "apns", "token": TOKEN_VALUE, "app_id": "com.example.reader", "environment": "production"}
REGISTERED = {"platform": "apns", "app_id": "com.example.reader", "environment": "production",
              "registered_at": "2030-01-01T00:00:00Z"}


def call(tmp_path, handler, fn):
    async def go():
        stub = Scripted(handler)
        async with serve(stub) as url:
            adapter = HttpNativePushCore(url, str(token_file(tmp_path)), timeout_s=2.0)
            try:
                try:
                    return await fn(adapter), stub.seen
                except CoreError as e:
                    return e, stub.seen
            finally:
                await adapter.aclose()
    return asyncio.run(go())


def test_each_operation_posts_the_documented_body_with_the_service_token(tmp_path):
    seen = []

    async def go(a):
        put = await a.register(C, BODY)
        delete = await a.deregister(C, BODY)
        return put, delete

    async def handler(req, receive, send):
        seen.append(req)
        await (answer(201, REGISTERED) if req["path"].endswith("/put") else answer(200, {}))(req, receive, send)
    r, _ = call(tmp_path, handler, go)
    assert not isinstance(r, CoreError)
    assert (r[0].status, r[0].body) == (201, REGISTERED) and (r[1].status, r[1].body) == (200, {})
    assert [s["path"] for s in seen] == ["/push-native/put", "/push-native/delete"]
    assert all(s["headers"]["authorization"] == "Bearer " + TOKEN for s in seen)
    assert all(s["body"] == {"caller": REF, "body": BODY} for s in seen)


@pytest.mark.parametrize("status,body", [
    (200, REGISTERED), (201, REGISTERED)])
def test_both_success_statuses_of_a_registration_pass(tmp_path, status, body):
    r, _ = call(tmp_path, answer(status, body), lambda a: a.register(C, BODY))
    assert not isinstance(r, CoreError) and r.status == status


@pytest.mark.parametrize("body", [
    {**REGISTERED, "token": TOKEN_VALUE}, {k: v for k, v in REGISTERED.items() if k != "app_id"},
    {**REGISTERED, "platform": "fcm"}, {**REGISTERED, "environment": "staging"}, {**REGISTERED, "app_id": "a b"},
    {**REGISTERED, "registered_at": "yesterday"}, {**REGISTERED, "registered_at": 5}, {}, [], None, "x"])
def test_a_registration_answer_that_breaks_the_schema_is_unavailable(tmp_path, body):
    r, _ = call(tmp_path, answer(201, body), lambda a: a.register(C, BODY))
    assert isinstance(r, CoreError) and r.code == "core_unavailable"


def test_the_shape_check_for_each_operation():
    assert valid_answer("registerNativePush", REGISTERED) and not valid_answer("registerNativePush", {})
    assert valid_answer("deregisterNativePush", {}) and not valid_answer("deregisterNativePush", REGISTERED)


def test_a_deregistration_answers_only_an_empty_object(tmp_path):
    r, _ = call(tmp_path, answer(200, REGISTERED), lambda a: a.deregister(C, BODY))
    assert isinstance(r, CoreError) and r.code == "core_unavailable"
    r, _ = call(tmp_path, answer(201, {}), lambda a: a.deregister(C, BODY))
    assert isinstance(r, CoreError) and r.code == "core_unavailable"  # a status the delete does not declare


@pytest.mark.parametrize("status,code,kind", [
    (403, "session_ended", "forbidden"), (404, "not_found", "not_found"), (409, "conflict", "conflict"),
    (422, "invalid", "invalid"), (422, "unsupported_platform", "invalid"), (422, "invalid_token_shape", "invalid"),
    (429, "rate_limited", "throttled")])
def test_each_refusal_keeps_its_code(tmp_path, status, code, kind):
    r, _ = call(tmp_path, answer(status, {"code": code, "retryable": status == 429}), lambda a: a.register(C, BODY))
    assert isinstance(r, CoreError) and (r.kind, r.code) == (kind, code)


@pytest.mark.parametrize("status,body", [
    (401, {"code": "service_unauthorized", "retryable": False}), (503, {"code": "core_unavailable", "retryable": True}),
    (422, {"code": "malformed_request", "retryable": False}), (500, {"code": "x", "retryable": False}),
    (409, {"code": "invalid", "retryable": False}), (404, {"code": "not_found"}), (404, "nope"), (418, {})])
def test_every_other_answer_is_unavailable(tmp_path, status, body):
    r, _ = call(tmp_path, answer(status, body), lambda a: a.deregister(C, BODY))
    assert isinstance(r, CoreError) and r.code == "core_unavailable"


def test_no_log_line_holds_the_token(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    for status, body in [(201, {**REGISTERED, "token": TOKEN_VALUE}), (422, {"code": "malformed_request", "retryable": False}),
                         (500, "x"), (409, {"code": "invalid", "retryable": False})]:
        call(tmp_path, answer(status, body), lambda a: a.register(C, BODY))
    assert caplog.records
    assert TOKEN_VALUE not in caplog.text
    assert TOKEN_VALUE not in repr(HttpNativePushCore("http://127.0.0.1:1", str(token_file(tmp_path))))
