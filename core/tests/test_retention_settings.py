"""The Deployment's retention (Issue #143, part 1): getRetention, and the preview and apply of its two settings, behind
the Instance Admin check. The contracts' own retention cases replay against the routes. Nothing here deletes data."""
import json
import pathlib
import sqlite3

import pytest

from identity_helpers import rig  # noqa: F401
from mecon_core.db import connect, transaction
from mecon_core.operations import settings
from tokens_world import TokenWorld

CONTRACTS = pathlib.Path(__file__).resolve().parents[2] / "contracts"
OBS, COV = "retention.observations_days", "retention.coverage_days"
# The contract's callers as this world's accounts. ``u-both`` (an Instance Admin who also owns a fleet) is the admin:
# owning a fleet adds nothing to an instance capability.
ACTORS = {"u-admin": "root", "u-both": "root", "u-owner-a": "nora"}


class RW(TokenWorld):
    @property
    def subject(self):
        return self.rig.core.instance["instance_id"]

    def call(self, who, op, body=None, *, caller=None):
        return self.rig.post(f"/operations/{op}", {"caller": caller or self.ref(who), **(body or {})})

    def retention(self, who="root"):
        return self.call(who, "retention")

    def preview(self, changes, who="root", subject=None, **kw):
        return self.call(who, "settings/preview", {"subject_id": subject or self.subject, "body": {"changes": changes}},
                         **kw)

    def apply(self, preview_id, key="k-1", token=None, who="root", **kw):
        body = None if token is None else {"confirm_token": token}
        return self.call(who, "settings/apply", {"preview_id": preview_id, "key": key, "body": body}, **kw)

    def set(self, key, value, idem):
        change = {"key": key, "reset": True} if value is None else {"key": key, "value": value}
        p = self.preview([change]).json()
        r = self.apply(p["preview_id"], idem, p.get("confirm_token"))
        assert r.status_code == 200, r.text
        return r.json()

    def db(self):
        return connect(self.rig.core.path("core"))

    def audit(self):
        c = self.db()
        try:
            return settings.audit_entries(c)
        finally:
            c.close()


@pytest.fixture
def w(rig):  # noqa: F811
    world = RW(rig)
    yield world
    world.close()


def code(r):
    return r.status_code, r.json().get("code")


def days(w):
    r = w.retention().json()
    return r["observations_days"]["configured"], r["coverage_days"]["configured"]


# ---- the contracts' cases ----

def contract_case(path, case_id):
    doc = json.loads((CONTRACTS / path).read_text("utf-8"))
    return next(c for c in doc["cases"] if c["id"] == case_id)


@pytest.mark.parametrize("case_id", ["cf-01", "cf-02", "cf-03", "cf-07", "cf-08"])
def test_the_settings_contracts_retention_cases_replay(w, case_id):
    made = {}
    for n, step in enumerate(contract_case("settings-scopes/v1/cases/confirm.json", case_id)["steps"]):
        who, want = ACTORS.get(step.get("actor")), step["expect"]
        if step["do"] == "peek":
            assert step["what"] == "audit" and len(w.audit()) == want["count"], n
            continue
        if step["do"] == "read":  # the settings read is not served; getRetention shows the same value
            shown = {OBS: days(w)[0], COV: days(w)[1]}
            assert {k: v["value"] for k, v in want["views"].items()}.items() <= shown.items(), n
            continue
        if step["do"] == "preview":
            assert (step["scope"], step["subject"]) == ("deployment", "dep-sample-1"), n
            r = w.preview(step["changes"], who)
            if "as" in step:
                made[f"${step['as']}"] = r.json()
        else:
            assert step["do"] == "apply", (n, step["do"])
            token = step.get("confirm")
            r = w.apply(made[step["preview"]]["preview_id"], step["idem"],
                        made[token].get("confirm_token") if token in made else token, who)
        assert r.status_code == want["status"], (n, r.text)
        if "code" in want:
            assert r.json()["code"] == want["code"], n
        for k, v in want.get("body", {}).items():
            assert r.json()[k] == v, (n, k)


def test_the_admin_contracts_retention_case_replays(w):
    keys = {"observations_days": OBS, "coverage_days": COV}
    for n, step in enumerate(contract_case("admin-api/v1/cases/backup.json", "bak-04")["steps"]):
        if step["do"] == "world":
            for k, v in step["set"].items():
                w.set(keys[k], v, f"case-{n}-{k}")
            continue
        r = w.retention()
        assert r.status_code == 200
        assert step["expect"]["body"].items() <= r.json().items(), n


# ---- the answers' shape, and what a preview and an apply write ----

def test_a_preview_changes_nothing_and_an_apply_writes_the_value_and_one_audit_entry_without_it(w):
    p = w.preview([{"key": OBS, "value": 30}]).json()
    assert set(p) == {"preview_id", "scope", "subject_id", "subject_rev", "expires_at", "requires_confirmation",
                      "confirm_token", "changes"}
    assert (p["scope"], p["subject_id"], p["subject_rev"]) == ("deployment", w.subject, 0)
    assert days(w) == (90, 365) and w.audit() == []
    out = w.apply(p["preview_id"], token=p["confirm_token"]).json()
    assert out == {"preview_id": p["preview_id"], "scope": "deployment", "subject_id": w.subject, "audit_id": "aud-1",
                   "subject_rev": 1, "results": [{"key": OBS, "result": "applied", "version": 1}]}
    assert days(w) == (30, 365)
    [e] = w.audit()
    assert (e["actor_id"], e["action"], e["keys"], e["preview_id"]) == (w.id["root"], "changes_applied", [OBS],
                                                                       p["preview_id"])
    assert set(e) == {"id", "at", "actor_id", "action", "scope", "keys", "preview_id"}


def test_the_token_is_stored_only_as_a_hash(w):
    token = w.preview([{"key": OBS, "value": 30}]).json()["confirm_token"]
    c = w.db()
    try:
        rows = c.execute("SELECT * FROM operations_settings_previews").fetchall()
    finally:
        c.close()
    assert len(rows) == 1 and token not in repr(rows) and token[3:] not in repr(rows)


def test_a_replay_gives_the_first_answer_and_the_key_belongs_to_its_preview(w):
    p = w.preview([{"key": OBS, "value": 400}]).json()
    assert "confirm_token" not in p
    first = w.apply(p["preview_id"]).json()
    w.set(COV, 500, "k-other")
    assert w.apply(p["preview_id"]).json() == first and len(w.audit()) == 2
    other = w.preview([{"key": COV, "value": 600}]).json()
    assert code(w.apply(other["preview_id"])) == (409, "idempotency_conflict")
    assert days(w) == (400, 500)


def test_a_preview_is_stale_after_any_change_and_after_its_own_time(w):
    a = w.preview([{"key": OBS, "value": 400}]).json()
    b = w.preview([{"key": COV, "value": 400}]).json()
    assert w.apply(a["preview_id"], "k-a").status_code == 200
    assert code(w.apply(b["preview_id"], "k-b")) == (409, "stale_preview")
    assert days(w) == (400, 365)


def test_a_preview_expires_at_its_time_and_not_before(w):
    for late, want in ((settings.PREVIEW_TTL_S, "preview_expired"), (settings.PREVIEW_TTL_S - 1, None)):
        c = w.db()
        try:
            with transaction(c):
                p = settings.preview(c, "acc", w.subject, {"changes": [{"key": OBS, "value": 400}]}, 1000)
            try:
                with transaction(c):
                    settings.apply(c, "acc", p["preview_id"], f"k-{late}", None, 1000 + late)
                got = None
            except settings.Refusal as r:
                got = r.code
        finally:
            c.close()
        assert got == want, late


def test_an_apply_that_changes_nothing_writes_no_audit_entry_and_moves_no_revision(w):
    p = w.preview([{"key": OBS, "value": 90}]).json()
    out = w.apply(p["preview_id"]).json()
    assert (out["audit_id"], out["subject_rev"], out["results"]) == (None, 0, [{"key": OBS, "result": "unchanged"}])
    assert w.audit() == [] and code(w.apply(p["preview_id"], "k-2")) == (409, "preview_consumed")


def test_a_reset_returns_to_the_default_and_is_confirmed_when_it_lowers(w):
    w.set(OBS, 30, "k-1")
    p = w.preview([{"key": OBS, "reset": True}]).json()
    assert p["changes"][0]["effect"] == "reset" and not p["requires_confirmation"]  # 30 up to 90
    out = w.apply(p["preview_id"], "k-2").json()
    assert out["results"] == [{"key": OBS, "result": "applied", "version": 2}] and days(w) == (90, 365)


def test_each_retention_says_whether_an_administrator_set_it_and_a_reset_makes_it_the_default_again(w):
    def sources():
        r = w.retention().json()
        return r["observations_days"]["source"], r["coverage_days"]["source"]
    assert sources() == ("default", "default")
    w.set(OBS, 365, "k-1")  # the coverage default, and longer than what observations are kept today
    assert days(w) == (365, 365) and sources() == ("override", "default")
    w.set(OBS, None, "k-2")
    assert days(w) == (90, 365) and sources() == ("default", "default")


def test_a_settings_change_does_not_move_the_admin_api_revision(w):
    from mecon_core.operations import api
    w.set(OBS, 30, "k-1")
    c = w.db()
    try:
        assert api.admin_rev(c) == 0  # ad-stale: only what the Admin API changes moves it
    finally:
        c.close()


# ---- refusals ----

@pytest.mark.parametrize("change,want", [
    ({"key": OBS, "value": 0}, (422, "invalid_value")), ({"key": OBS, "value": -1}, (422, "invalid_value")),
    ({"key": OBS, "value": True}, (422, "invalid_value")), ({"key": OBS, "value": 30.5}, (422, "invalid_value")),
    ({"key": OBS, "value": "30"}, (422, "invalid_value")), ({"key": OBS, "value": None}, (422, "invalid_value")),
    ({"key": OBS, "value": 2**63}, (422, "invalid_value")), ({"key": OBS}, (422, "invalid_value")),
    ({"key": OBS, "value": 30, "reset": True}, (422, "invalid_value")),
    ({"key": OBS, "reset": False}, (422, "invalid_value")), ({"value": 30}, (422, "invalid_value")), (7, (422, "invalid_value")),
    ({"key": "retention.disabled_user_days", "value": 1}, (422, "read_only")),
    ({"key": "repeater.guest_password", "value": "x"}, (422, "use_secret_operation")),
    ({"key": "deployment.name", "value": "Home"}, (501, "not_enabled")),
    ({"key": "retention.messages_days", "value": 30}, (422, "field_not_allowed")),
])
def test_a_refused_change_refuses_the_whole_preview(w, change, want):
    assert code(w.preview([{"key": COV, "value": 30}, change])) == want
    c = w.db()
    try:
        assert c.execute("SELECT count(*) FROM operations_settings_previews").fetchone()[0] == 0
    finally:
        c.close()


def test_malformed_previews_and_other_subjects(w):
    assert code(w.preview([])) == (422, "invalid_value")
    assert code(w.preview([{"key": OBS, "value": 30}, {"key": OBS, "value": 40}])) == (422, "invalid_value")
    assert code(w.preview([{"key": OBS, "value": 30}], subject="ins_other")) == (404, "not_found")


def test_an_apply_needs_a_key_and_a_preview_of_its_caller(w):
    p = w.preview([{"key": OBS, "value": 400}]).json()["preview_id"]
    for key in (None, "", "k" * 65, 7):
        assert code(w.apply(p, key)) == (400, "bad_request")
    for other in ("prv-99", "prv-0", "prv-", "prv-1 ", "prv-٣", "prv-" + "9" * 30, None, 1):
        assert code(w.apply(other)) == (404, "preview_not_found"), other
    c = w.db()
    try:
        with pytest.raises(settings.Refusal) as e, transaction(c):
            settings.apply(c, "another-admin", p, "k-1", None, 0)
    finally:
        c.close()
    assert e.value.code == "preview_not_found"
    assert days(w) == (90, 365)


@pytest.mark.parametrize("who", ["nora", "olga", "alice", "sam", "carol"])
def test_any_account_without_the_instance_admin_flag_is_forbidden_on_every_route(w, who):
    p = w.preview([{"key": OBS, "value": 400}]).json()["preview_id"]
    assert code(w.retention(who)) == (403, "forbidden")
    assert code(w.preview([{"key": OBS, "value": 1}], who, subject="ins_other")) == (403, "forbidden")
    assert code(w.apply(p, who=who)) == (403, "forbidden")
    assert days(w) == (90, 365) and w.audit() == []


def test_an_agent_token_and_an_unknown_session_reach_no_route(w):
    token = w.as_token(w.agent("root", areas=("observations", "devices", "events"), access="write"))
    p = w.preview([{"key": OBS, "value": 400}]).json()["preview_id"]
    for caller, want in ((token, "forbidden"), (w.ref(None), "session_ended")):
        assert code(w.call(None, "retention", caller=caller)) == (403, want)
        assert code(w.preview([{"key": OBS, "value": 400}], None, caller=caller)) == (403, want)
        assert code(w.apply(p, who=None, caller=caller)) == (403, want)
    assert days(w) == (90, 365)


# ---- the schema's own rules ----

@pytest.mark.parametrize("sql,why", [
    ("UPDATE operations_settings_audit SET at = 1", "never changed"),
    ("DELETE FROM operations_settings_audit", "never removed"),
    ("UPDATE operations_settings_state SET subject_rev = 0", "never goes down"),
    ("UPDATE operations_settings_previews SET consumed_at = NULL", "used once"),
    ("DELETE FROM operations_settings_previews", "never removed"),
    ("UPDATE operations_settings SET value = 0", "CHECK"),
])
def test_the_schema_refuses_what_no_code_path_may_do(w, sql, why):
    w.set(OBS, 30, "k-1")
    c = w.db()
    try:
        with pytest.raises(sqlite3.IntegrityError, match=why), transaction(c):
            c.execute(sql)
    finally:
        c.close()
