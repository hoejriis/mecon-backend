"""The HTTP adapter of the core's native coverage credential operations (`HttpCoverageCore`), against scripted answers on
a loopback socket: each request is the one the core documents, every answer that breaks the Reader API's schemas or is
not one the contract declares is `core_unavailable`, a credential's value is accepted only in the 201 that issues it, and
every refusal keeps its meaning. The 29 published cases through it are `test_facade_interop.py` and `test_core_interop.py`."""
import asyncio
import copy
import logging

import pytest

from mecon_reader_backend.http_coverage import HttpCoverageCore, valid_answer
from mecon_reader_backend.ports import CoreError
from stub_core import serve
from test_http_core import C, REF
from test_http_lookup import TOKEN, Scripted, answer, token_file

SRC = "src_0123456789abcdef"
CRED = {"id": "ccr_synthetic_1", "kind": "native", "created_at": "2030-01-01T00:00:00Z", "expires_at": None,
        "state": "active", "revoked_at": None}
ISSUED = {"source_id": SRC, "credential": {"id": "ccr_synthetic_1", "kind": "native", "created_at": "2030-01-01T00:00:00Z",
                                           "expires_at": None, "value": "mcv_" + "a" * 43}}
REPLAY = {"source_id": SRC, "credential": CRED}
CONSENT = {"source_id": SRC, "granted_by": "usr_synthetic_0001", "granted_at": 1900000000,
           "notice_version": "notice-1", "scope": "deployment_storage"}
SOURCE = {"source_id": SRC, "scope": "user", "label": None, "created_at": "2030-01-01T00:00:00Z", "state": "active",
          "consent": None, "credentials": [CRED]}
LIST = {"items": [SOURCE], "next_cursor": None, "as_of": "2030-01-01T00:00:00Z"}


def call(tmp_path, handler, fn):
    """Run `fn(adapter)` against a core that answers every request with `handler`; answers (result or CoreError, seen)."""
    async def go():
        stub = Scripted(handler)
        async with serve(stub) as url:
            adapter = HttpCoverageCore(url, str(token_file(tmp_path)), timeout_s=2.0)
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
        await a.list_sources(C)
        await a.create_source(C, "k1", {"label": "x"})
        await a.get_source(C, SRC)
        await a.record_consent(C, SRC, {"scope": "deployment_storage"})
        await a.withdraw_consent(C, SRC, {"with_deletion": False})
        await a.rotate_credential(C, SRC, "k2")
        await a.revoke_credential(C, SRC, "ccr_synthetic_1")

    async def handler(req, receive, send):
        seen.append(req)
        path = req["path"]
        status, body = {"/coverage-sources/list": (200, LIST), "/coverage-sources/create": (201, ISSUED),
                        "/coverage-sources/get": (200, SOURCE), "/coverage-sources/consent": (201, CONSENT),
                        "/coverage-sources/withdraw": (200, {**CONSENT, "withdrawn_at": 1900000001,
                                                             "withdrawn_with_deletion": False}),
                        "/coverage-sources/rotate": (201, ISSUED), "/coverage-sources/revoke": (200, {**CRED, "state": "revoked", "revoked_at": "2030-01-01T00:00:01Z"})}[path]
        await answer(status, body)(req, receive, send)
    r, _ = call(tmp_path, handler, go)
    assert not isinstance(r, CoreError)
    assert [s["path"] for s in seen] == [f"/coverage-sources/{n}" for n in
                                         ("list", "create", "get", "consent", "withdraw", "rotate", "revoke")]
    assert all(s["headers"]["authorization"] == "Bearer " + TOKEN for s in seen)
    assert seen[0]["body"] == {"caller": REF}
    assert seen[1]["body"] == {"caller": REF, "key": "k1", "body": {"label": "x"}}
    assert seen[5]["body"] == {"caller": REF, "source_id": SRC, "key": "k2"}
    assert seen[6]["body"] == {"caller": REF, "source_id": SRC, "credential_id": "ccr_synthetic_1"}


def test_a_long_key_or_id_is_cut_before_it_reaches_the_core(tmp_path):
    r, seen = call(tmp_path, answer(200, LIST), lambda a: a.rotate_credential(C, "s" * 5000, "k" * 5000))
    assert isinstance(r, CoreError)  # the answer was not a rotation's: unavailable
    assert len(seen[0]["body"]["key"]) == 129 and len(seen[0]["body"]["source_id"]) == 200


def test_a_value_is_accepted_only_in_the_answer_that_issues_it():
    assert valid_answer("createCoverageSource", 201, ISSUED)
    assert not valid_answer("createCoverageSource", 200, ISSUED)  # a replay never carries it
    assert valid_answer("createCoverageSource", 200, REPLAY)
    assert not valid_answer("createCoverageSource", 201, REPLAY)
    leaky = copy.deepcopy(SOURCE)
    leaky["credentials"][0]["value"] = "mcv_" + "b" * 43
    assert not valid_answer("getCoverageSource", 200, leaky)
    assert not valid_answer("listCoverageSources", 200, {**LIST, "items": [leaky]})
    two_active = copy.deepcopy(SOURCE)
    two_active["credentials"].append({**CRED, "id": "ccr_synthetic_2"})
    assert not valid_answer("getCoverageSource", 200, two_active)
    assert not valid_answer("withdrawCoverageConsent", 200, CONSENT)  # not withdrawn


@pytest.mark.parametrize("status,code,kind", [(404, "not_found", "not_found"), (403, "forbidden", "forbidden"),
                                              (422, "invalid", "invalid"), (409, "conflict", "conflict"),
                                              (409, "source_retired", "conflict"),
                                              (409, "consent_not_recorded", "conflict")])
def test_a_refusal_keeps_its_meaning(tmp_path, status, code, kind):
    r, _ = call(tmp_path, answer(status, {"code": code, "retryable": False}), lambda a: a.get_source(C, SRC))
    assert isinstance(r, CoreError) and (r.kind, r.code) == (kind, code)


def test_a_session_that_ended_is_forbidden_session_ended(tmp_path):
    r, _ = call(tmp_path, answer(403, {"code": "session_ended", "retryable": False}), lambda a: a.list_sources(C))
    assert isinstance(r, CoreError) and (r.kind, r.code) == ("forbidden", "session_ended")


def test_a_rate_limit_carries_its_wait(tmp_path):
    r, _ = call(tmp_path, answer(429, {"code": "rate_limited", "retryable": True, "retry_after_s": 7}),
                lambda a: a.list_sources(C))
    assert isinstance(r, CoreError) and r.kind == "throttled" and r.retry_after_s == 7


@pytest.mark.parametrize("status,body", [
    (401, {"code": "service_unauthorized", "retryable": False}), (503, {"code": "core_unavailable", "retryable": True}),
    (422, {"code": "malformed_request", "retryable": False}), (500, {"code": "x", "retryable": False}),
    (404, {"code": "invalid", "retryable": False}),  # a code the status does not carry
    (404, {"code": "not_found"}), (404, b"not json"), (200, b"not json"), (200, {"items": []}), (204, b"")])
def test_every_answer_the_contract_does_not_declare_is_core_unavailable(tmp_path, status, body):
    r, _ = call(tmp_path, answer(status, body), lambda a: a.list_sources(C))
    assert isinstance(r, CoreError) and (r.kind, r.code) == ("unavailable", "core_unavailable")


def test_an_unreachable_core_is_core_unavailable(tmp_path):
    async def go():
        a = HttpCoverageCore("http://127.0.0.1:9", str(token_file(tmp_path)), timeout_s=1.0)
        try:
            await a.list_sources(C)
        except CoreError as e:
            return e
        finally:
            await a.aclose()
    e = asyncio.run(go())
    assert (e.kind, e.code) == ("unavailable", "core_unavailable")


def test_no_log_line_holds_the_value(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    bad = {**ISSUED, "extra": 1}
    r, _ = call(tmp_path, answer(201, bad), lambda a: a.create_source(C, "k", {}))
    assert isinstance(r, CoreError)
    assert ISSUED["credential"]["value"] not in caplog.text
