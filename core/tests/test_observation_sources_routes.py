"""The admin-api public observation sources' core routes (Issue #142, part 2): listSources and createSource behind
the service token and the Instance Admin check, with the audit entry of a registration."""
import pytest

from identity_helpers import rig  # noqa: F401
from mecon_core.db import connect
from mecon_core.observations import sources
from tokens_world import TokenWorld


class SW(TokenWorld):
    def call(self, who, op, body=None, *, caller=None):
        return self.rig.post(f"/observations/sources/{op}", {"caller": caller or self.ref(who), **(body or {})})

    def create(self, who="root", key="k-1", body=None, **kw):
        return self.call(who, "create", {"key": key, "body": {"name": "Public feed A"} if body is None else body}, **kw)


@pytest.fixture
def w(rig):  # noqa: F811
    world = SW(rig)
    yield world
    world.close()


def code(r):
    return r.status_code, r.json().get("code")


def audit(w):
    c = connect(w.rig.core.path("core"))
    try:
        return sources.audit_entries(c)
    finally:
        c.close()


def test_the_instance_admin_registers_a_source_lists_it_and_the_registration_is_audited(w):
    r = w.create()
    assert r.status_code == 201, r.text
    made = r.json()
    assert (made["name"], made["state"], made["health"], made["last_seen_at"]) == ("Public feed A", "active", "unknown",
                                                                                   None)
    assert made["id"].startswith("src_") and len(made["id"]) == 20
    listed = w.call("root", "list")
    assert listed.status_code == 200 and listed.json() == {"sources": [made]}
    assert [(e["action"], e["scope"], e["subject_id"], e["actor_id"]) for e in audit(w)] == [
        ("source_created", "source", made["id"], w.id["root"])]


def test_a_replay_answers_the_first_answer_and_writes_no_second_audit_entry(w):
    first = w.create().json()
    again = w.create()
    assert again.status_code == 201 and again.json() == first
    assert code(w.create(body={"name": "Another"})) == (409, "idempotency_conflict")
    assert len(audit(w)) == 1


@pytest.mark.parametrize("who", ["nora", "olga", "alice", "sam", "carol"])  # fleet owners, members, an outsider
def test_any_account_without_the_instance_admin_flag_is_forbidden_and_nothing_is_written(w, who):
    assert code(w.call(who, "list")) == (403, "forbidden")
    assert code(w.create(who)) == (403, "forbidden")
    assert w.call("root", "list").json() == {"sources": []}
    assert audit(w) == []


def test_an_agent_token_reaches_neither_route_even_the_instance_admins_with_write_access(w):
    token = w.agent("root", areas=("observations", "devices", "events"), access="write")
    caller = w.as_token(token)
    assert code(w.call(None, "list", caller=caller)) == (403, "forbidden")
    assert code(w.create(None, caller=caller)) == (403, "forbidden")
    assert audit(w) == []


def test_an_unknown_session_is_refused_before_anything_runs(w):
    for r in (w.call(None, "list"), w.create(None),
              w.call(None, "action", {"key": "a-1", "body": {"action": "source.pause", "target_id": "src_x"}})):
        assert code(r) == (403, "session_ended")
    assert audit(w) == []


def test_the_instance_admin_pauses_and_resumes_a_source_and_others_are_forbidden(w):
    made = w.create().json()
    act = {"action": "source.pause", "target_id": made["id"]}
    for who in ("nora", "olga", "alice", "sam"):
        assert code(w.call(who, "action", {"key": "a-1", "body": act})) == (403, "forbidden")
    r = w.call("root", "action", {"key": "a-1", "body": act})
    assert r.status_code == 200, r.text
    out = r.json()
    assert (out["action"], out["target_id"], out["result"], out["replayed"]) == ("source.pause", made["id"], "applied",
                                                                                 False)
    assert out["action_id"].startswith("act-") and out["audit_id"].startswith("aud-")
    assert w.call("root", "list").json()["sources"][0]["state"] == "paused"
    again = w.call("root", "action", {"key": "a-1", "body": act}).json()
    assert again == {**out, "replayed": True}
    assert code(w.call("root", "action", {"key": "a-2", "body": act})) == (409, "invalid_state")
    assert code(w.call("root", "action", {"key": "a-3", "body": {"action": "source.retire",
                                                                  "target_id": made["id"]}})) == (409, "preview_required")
    assert [e["action"] for e in audit(w)] == ["source_created", "source_paused"]


def test_the_store_refusals_pass_through_as_the_contracts_codes(w):
    w.create()
    assert code(w.create(key="k-2")) == (409, "already_exists")
    assert code(w.create(key=None)) == (400, "bad_request")
    assert code(w.create(key="k-3", body={"name": ""})) == (422, "invalid_value")
    assert code(w.create(key="k-4", body=None or {"name": "x" * 65})) == (422, "invalid_value")


def test_a_request_with_an_unknown_member_is_malformed(w):
    r = w.rig.post("/observations/sources/list", {"caller": w.ref("root"), "extra": 1})
    assert r.status_code == 422
