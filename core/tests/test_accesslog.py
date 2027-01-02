"""The core's access lines and request ids (``accesslog.py``). The rules of the module itself are tested in the facade,
which carries the same file; here: what the core's own routes put into a line and leave out of it."""
import io
import json
import logging
import re

import pytest

from identity_helpers import active_account, rig  # noqa: F401
from mecon_core import jsonlog

ID = "123e4567-E89B-42d3-a456-426614174000"
UUID = re.compile(r"[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
FIELDS = {"ts", "level", "logger", "msg", "method", "route", "status", "duration_ms", "account", "request_id"}


@pytest.fixture
def access():
    out = io.StringIO()
    handler = logging.StreamHandler(out)
    handler.setFormatter(jsonlog.JsonFormatter())
    logger = logging.getLogger("mecon_core.access")
    before = logger.level
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    yield lambda: [json.loads(x) for x in out.getvalue().splitlines()]
    logger.removeHandler(handler)
    logger.setLevel(before)


def test_the_facades_id_is_echoed_and_logged_and_a_malformed_one_is_replaced(rig, access):
    for sent in (ID, "not-a-uuid"):
        r = rig.post("/lookup", {}, headers={"X-Request-Id": sent})
        assert r.status_code == 422 and "request_id" not in r.json()  # the internal contracts' bodies are closed
        assert (r.headers["x-request-id"] == ID) == (sent == ID) and UUID.fullmatch(r.headers["x-request-id"])
        assert access()[-1]["request_id"] == r.headers["x-request-id"]


def test_the_account_is_on_the_lines_of_a_lookup_a_core_operation_and_a_logout(rig, access):
    active_account(rig, "alice@example.org")
    credential = rig.sign_in("alice@example.org")["credential"]
    before = len(access())
    who = rig.lookup(credential).json()
    caller = {"user_id": who["user_id"], "session_ref": who["session_ref"]}
    assert rig.post("/reader/events/read", {"caller": caller, "cursor": None, "wait_s": 0}).status_code == 200
    rig.logout(**caller)
    rig.lookup(credential)
    lines = access()[before:]
    assert [(x["route"], x["status"], x["account"]) for x in lines] == [
        ("/lookup", 200, who["user_id"]), ("/reader/events/read", 200, who["user_id"]),
        ("/reader/logout", 204, who["user_id"]), ("/lookup", 403, None)]


def test_no_line_of_a_sign_in_holds_a_credential_a_code_or_an_address(rig, access):
    active_account(rig, "alice@example.org")
    session = rig.sign_in("alice@example.org")
    who = rig.lookup(session["credential"]).json()
    rig.client.get("/nowhere/s3cretvalue", params={"token": "s3cretvalue"})
    lines = access()
    assert lines and all(set(x) == FIELDS for x in lines)
    text = json.dumps(lines)
    for kept_out in (session["credential"], rig.token, who["session_ref"], "alice@example.org", "192.0.2.10", "s3cretvalue"):
        assert kept_out not in text


def test_a_caller_without_the_service_token_names_no_account(rig, access):
    r = rig.post("/reader/events/read", {"caller": {"user_id": "acc_x", "session_ref": "y"}, "cursor": None, "wait_s": 0},
                 token="wrong")
    assert r.status_code == 401 and access()[-1]["account"] is None


def test_the_health_probes_are_not_logged_at_info(rig, access):
    assert rig.client.get("/healthz").status_code == 200 and rig.client.get("/readyz").status_code == 200
    assert access() == []
