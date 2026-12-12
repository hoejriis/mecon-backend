"""The coverage sources module (Reader API draft 22, "Native coverage credentials"; coverage ingestion section 3) in
the core: the seven operations in the contract's order of checks, the value shown once and stored only as its hash,
a key's replay without the value, another account's source as ``not_found``, the capability off as 404, writes refused
to an agent token, rotation and revocation, consent, and the retirement of an account's sources."""
import pathlib
import re
import sys

import pytest

from identity_helpers import rig  # noqa: F401
from mecon_core import access
from mecon_core.coverage_sources import api as cs_api
from mecon_core.coverage_sources import store as cs_store
from mecon_core.identity import store as istore
from mecon_core.migrations import current, down, up
from tokens_world import TokenWorld, sha

NOTICE = {"notice_version": "notice-synthetic-1", "scope": "deployment_storage"}


class CW(TokenWorld):
    """The tokens world's accounts (root and rho are Instance Admins, alice and dora ordinary) with the coverage
    sources capability on."""

    def __init__(self, rig):
        super().__init__(rig)
        rig.identity.coverage_sources = True

    def call(self, who, op, body=None, *, caller=None, **kw):
        return self.rig.post(f"/coverage-sources/{op}", {"caller": caller or self.ref(who), **(body or {}), **kw})

    def create(self, who="alice", key="k1", body=None, **kw):
        return self.call(who, "create", {"key": key, "body": {} if body is None else body}, **kw)

    def consent(self, who, source_id, body=NOTICE):
        return self.call(who, "consent", {"source_id": source_id, "body": body})

    def withdraw(self, who, source_id, with_deletion):
        return self.call(who, "withdraw", {"source_id": source_id, "body": {"with_deletion": with_deletion}})

    def rotate(self, who, source_id, key):
        return self.call(who, "rotate", {"source_id": source_id, "key": key})

    def revoke(self, who, source_id, credential_id):
        return self.call(who, "revoke", {"source_id": source_id, "credential_id": credential_id})

    def get(self, who, source_id, **kw):
        return self.call(who, "get", {"source_id": source_id}, **kw)

    def listing(self, who, **kw):
        return self.call(who, "list", **kw)

    def authority(self, value):
        """What the coverage service's view says of a value: (revoked, retired, withdrawn_at) or None."""
        return self.c.execute("SELECT revoked, retired, granted_at, withdrawn_at FROM coverage_sources_v_authority "
                              "WHERE secret_hash = ?", (sha(value),)).fetchone()


@pytest.fixture
def w(rig):  # noqa: F811
    world = CW(rig)
    yield world
    world.close()


def code(r):
    return r.status_code, r.json().get("code")


# -- issuing -----------------------------------------------------------------------------------------------------

def test_a_creation_issues_one_user_source_and_its_credential_with_the_value_once(w):
    r = w.create("alice", "k1", {"label": "phone"})
    assert r.status_code == 201 and r.headers["cache-control"] == "no-store"
    out = r.json()
    assert re.fullmatch(r"src_[0-9a-f]{16}", out["source_id"])
    cred = out["credential"]
    assert set(cred) == {"id", "kind", "created_at", "expires_at", "value"}
    assert cred["kind"] == "native" and cred["expires_at"] is None and 32 <= len(cred["value"]) <= 512
    # The value is in no table and no later answer; only its hash is stored, once.
    dump = "\n".join(w.c.iterdump())
    assert cred["value"] not in dump and cred["value"][4:] not in dump and dump.count(sha(cred["value"])) == 1
    for later in (w.listing("alice"), w.get("alice", out["source_id"]), w.create("alice", "k1", {"label": "phone"})):
        assert cred["value"] not in later.text
    src = w.get("alice", out["source_id"]).json()
    assert src["scope"] == "user" and src["label"] == "phone" and src["state"] == "active" and src["consent"] is None
    assert src["credentials"] == [{"id": cred["id"], "kind": "native", "created_at": cred["created_at"],
                                   "expires_at": None, "state": "active", "revoked_at": None}]
    assert w.c.execute("SELECT owner_id FROM coverage_sources_sources").fetchall() == [(w.id["alice"],)]


def test_a_replay_of_the_key_is_200_without_the_value_and_shows_the_credential_as_it_now_stands(w):
    first = w.create("alice", "k1", {"label": "a"}).json()
    again = w.create("alice", "k1", {"label": "a"})
    assert again.status_code == 200
    assert again.json()["source_id"] == first["source_id"] and "value" not in again.json()["credential"]
    assert again.json()["credential"]["state"] == "active"
    w.revoke("alice", first["source_id"], first["credential"]["id"])
    assert w.create("alice", "k1", {"label": "a"}).json()["credential"]["state"] == "revoked"
    assert first["credential"]["value"] not in w.create("alice", "k1", {"label": "a"}).text
    assert w.c.execute("SELECT count(*) FROM coverage_sources_sources").fetchone()[0] == 1


def test_the_same_key_with_another_request_is_409_conflict_and_changes_nothing(w):
    s = w.create("alice", "k1", {"label": "a"}).json()["source_id"]
    assert code(w.create("alice", "k1", {"label": "b"})) == (409, "conflict")
    assert code(w.create("alice", "k1", {})) == (409, "conflict")
    assert code(w.rotate("alice", s, "k1")) == (409, "conflict")  # the other operation
    assert w.c.execute("SELECT count(*) FROM coverage_sources_sources").fetchone()[0] == 1
    # keys are scoped to the caller
    assert w.create("dora", "k1", {"label": "a"}).status_code == 201


def test_a_refusal_records_nothing_its_key_included(w):
    assert code(w.create("alice", "k1", {"fleet_id": "x"})) == (422, "invalid")
    assert w.c.execute("SELECT count(*) FROM coverage_sources_keys").fetchone()[0] == 0
    assert w.create("alice", "k1", {"label": "ok"}).status_code == 201


@pytest.mark.parametrize("body", [{"scope": "fleet"}, {"owner": "x"}, {"source_id": "src_" + "0" * 16}, {"label": ""},
                                  {"label": "x" * 65}, {"label": None}, {"label": 3}, None, [], "x"])
def test_a_creation_body_that_names_more_than_a_label_is_422_and_creates_nothing(w, body):
    r = w.call("alice", "create", {"key": "k1", "body": body})
    assert code(r) == (422, "invalid")
    assert w.c.execute("SELECT count(*) FROM coverage_sources_sources").fetchone()[0] == 0


@pytest.mark.parametrize("key", [None, "", "k" * 129])
def test_a_missing_or_malformed_key_is_422(w, key):
    assert code(w.call("alice", "create", {"key": key, "body": {}})) == (422, "invalid")
    s = w.create("alice", "k0").json()["source_id"]
    assert code(w.call("alice", "rotate", {"source_id": s, "key": key})) == (422, "invalid")


# -- another account's source ------------------------------------------------------------------------------------

def test_another_accounts_source_is_not_found_for_every_operation_an_instance_admin_included(w):
    made = w.create("alice").json()
    s, cred = made["source_id"], made["credential"]["id"]
    w.consent("alice", s)
    before = w.get("alice", s).json()
    for who in ("dora", "root"):
        for r in (w.get(who, s), w.consent(who, s), w.withdraw(who, s, True), w.rotate(who, s, "kx"),
                  w.revoke(who, s, cred), w.get(who, "src_" + "f" * 16), w.get(who, "../x")):
            assert code(r) == (404, "not_found"), r.text
        assert w.listing(who).json()["items"] == []
    # a malformed body for another account's source is 404 too, and the order puts the key first
    assert code(w.call("dora", "consent", {"source_id": s, "body": {"nope": 1}})) == (404, "not_found")
    assert code(w.call("dora", "rotate", {"source_id": s, "key": None})) == (422, "invalid")
    assert w.get("alice", s).json() == before


def test_a_credential_is_revoked_only_through_its_own_source(w):
    a = w.create("alice", "a").json()
    b = w.create("alice", "b").json()
    assert code(w.revoke("alice", a["source_id"], b["credential"]["id"])) == (404, "not_found")
    assert code(w.revoke("alice", a["source_id"], "ccr_nothing")) == (404, "not_found")
    assert w.revoke("alice", b["source_id"], b["credential"]["id"]).status_code == 200
    assert w.get("alice", a["source_id"]).json()["credentials"][0]["state"] == "active"


# -- consent -----------------------------------------------------------------------------------------------------

def test_consent_is_recorded_with_who_when_the_notice_and_the_scope_and_a_repeat_keeps_the_first(w):
    s = w.create("alice").json()["source_id"]
    r = w.consent("alice", s)
    assert r.status_code == 201
    assert r.json() == {"source_id": s, "granted_by": w.id["alice"], "granted_at": w.now, **NOTICE}
    w.rig.clock.advance(60)
    again = w.consent("alice", s, {"notice_version": "notice-synthetic-2", "scope": "deployment_storage"})
    assert again.status_code == 200 and again.json() == r.json()
    assert w.get("alice", s).json()["consent"] == r.json()


@pytest.mark.parametrize("body", [{}, {"notice_version": "n"}, {"scope": "deployment_storage"},
                                  {"notice_version": "n", "scope": "elsewhere"}, {"notice_version": "",
                                                                                     "scope": "deployment_storage"},
                                  {"notice_version": "n" * 65, "scope": "deployment_storage"},
                                  {"notice_version": "n", "scope": "deployment_storage", "x": 1}, None, []])
def test_a_consent_that_names_no_notice_or_scope_is_422_and_records_nothing(w, body):
    s = w.create("alice").json()["source_id"]
    assert code(w.consent("alice", s, body)) == (422, "invalid")
    assert w.get("alice", s).json()["consent"] is None


def test_withdrawing_without_deletion_keeps_the_source_and_credential_and_consent_may_be_recorded_again(w):
    made = w.create("alice").json()
    s, value = made["source_id"], made["credential"]["value"]
    w.consent("alice", s)
    w.rig.clock.advance(10)
    r = w.withdraw("alice", s, False)
    assert r.status_code == 200 and r.json()["withdrawn_at"] == w.now + 10 and r.json()["withdrawn_with_deletion"] is False
    assert w.authority(value)[:2] == (0, 0) and w.authority(value)[3] == w.now + 10
    assert w.get("alice", s).json()["state"] == "active"
    w.rig.clock.advance(10)
    assert w.withdraw("alice", s, False).json() == r.json()  # a repeat: the record that stands
    again = w.consent("alice", s, {"notice_version": "notice-synthetic-2", "scope": "deployment_storage"})
    assert again.status_code == 201 and again.json()["notice_version"] == "notice-synthetic-2"
    assert "withdrawn_at" not in again.json()
    assert w.authority(value)[3] is None


def test_withdrawing_with_deletion_retires_the_source_for_good_and_revokes_its_credential(w):
    made = w.create("alice").json()
    s, value = made["source_id"], made["credential"]["value"]
    w.consent("alice", s)
    w.rig.clock.advance(5)
    r = w.withdraw("alice", s, True)
    assert r.status_code == 200 and r.json()["withdrawn_with_deletion"] is True
    src = w.get("alice", s).json()
    assert src["state"] == "retired" and [c["state"] for c in src["credentials"]] == ["revoked"]
    assert w.authority(value)[:2] == (1, 1)
    assert code(w.consent("alice", s)) == (409, "source_retired")
    assert code(w.rotate("alice", s, "k9")) == (409, "source_retired")
    assert w.withdraw("alice", s, False).json() == r.json()  # a repeat is the record that stands


def test_a_withdrawal_with_deletion_after_one_without_keeps_the_first_withdrawn_at(w):
    s = w.create("alice").json()["source_id"]
    w.consent("alice", s)
    first = w.withdraw("alice", s, False).json()
    w.rig.clock.advance(100)
    final = w.withdraw("alice", s, True).json()
    assert final["withdrawn_at"] == first["withdrawn_at"] and final["withdrawn_with_deletion"] is True
    assert w.get("alice", s).json()["state"] == "retired"


def test_withdrawing_consent_that_was_never_recorded_is_409_and_changes_nothing(w):
    s = w.create("alice").json()["source_id"]
    assert code(w.withdraw("alice", s, True)) == (409, "consent_not_recorded")
    assert w.get("alice", s).json()["state"] == "active"
    assert code(w.call("alice", "withdraw", {"source_id": s, "body": {"with_deletion": "yes"}})) == (422, "invalid")


# -- revoking and rotating ---------------------------------------------------------------------------------------

def test_a_revocation_is_effective_at_once_repeatable_and_leaves_the_source_and_its_consent(w):
    made = w.create("alice").json()
    s, cid, value = made["source_id"], made["credential"]["id"], made["credential"]["value"]
    consent = w.consent("alice", s).json()
    assert w.authority(value)[0] == 0
    w.rig.clock.advance(7)
    r = w.revoke("alice", s, cid)
    assert r.status_code == 200 and r.json()["state"] == "revoked" and r.json()["revoked_at"].endswith("Z")
    assert "value" not in r.json() and value not in r.text
    assert w.authority(value)[0] == 1
    w.rig.clock.advance(7)
    assert w.revoke("alice", s, cid).json() == r.json()  # a repeat changes nothing, revoked_at included
    src = w.get("alice", s).json()
    assert src["state"] == "active" and src["consent"] == consent


def test_a_rotation_keeps_the_source_revokes_the_previous_credential_and_leaves_consent(w):
    made = w.create("alice").json()
    s, old = made["source_id"], made["credential"]
    w.consent("alice", s)
    r = w.rotate("alice", s, "k2")
    assert r.status_code == 201 and r.json()["source_id"] == s
    new = r.json()["credential"]
    assert new["id"] != old["id"] and new["value"] != old["value"] and "value" in new
    creds = w.get("alice", s).json()["credentials"]
    assert [(c["id"], c["state"]) for c in creds] == [(new["id"], "active"), (old["id"], "revoked")]
    assert w.authority(old["value"])[0] == 1 and w.authority(new["value"])[0] == 0
    assert w.get("alice", s).json()["consent"] is not None
    assert w.c.execute("SELECT count(*) FROM coverage_sources_credentials WHERE revoked_at IS NULL").fetchone()[0] == 1


def test_a_rotation_is_replayed_by_its_key_without_the_value_and_another_request_is_409(w):
    s = w.create("alice").json()["source_id"]
    first = w.rotate("alice", s, "k2").json()
    again = w.rotate("alice", s, "k2")
    assert again.status_code == 200 and "value" not in again.json()["credential"]
    assert again.json()["credential"]["id"] == first["credential"]["id"]
    assert first["credential"]["value"] not in again.text
    other = w.create("alice", "k3").json()["source_id"]
    assert code(w.rotate("alice", other, "k2")) == (409, "conflict")
    assert w.c.execute("SELECT count(*) FROM coverage_sources_credentials WHERE source_id = ?", (s,)).fetchone()[0] == 2
    # a key replayed for a source retired since is its replay
    w.consent("alice", s)
    w.withdraw("alice", s, True)
    assert w.rotate("alice", s, "k2").status_code == 200


def test_a_rotation_after_a_revocation_issues_a_new_credential_and_consent_is_still_needed(w):
    made = w.create("alice").json()
    s = made["source_id"]
    w.revoke("alice", s, made["credential"]["id"])
    new = w.rotate("alice", s, "k2").json()["credential"]
    assert w.authority(new["value"])[:3] == (0, 0, None)
    assert w.get("alice", s).json()["consent"] is None


def test_the_schema_holds_one_live_credential_per_source_and_a_revocation_final(w):
    s = w.create("alice").json()["source_id"]
    with pytest.raises(Exception, match="UNIQUE"):
        w.c.execute("INSERT INTO coverage_sources_credentials (credential_id, source_id, kind, secret_hash, created_at) "
                    "VALUES ('ccr_x', ?, 'native', ?, 1)", (s, "0" * 64))
    w.c.execute("UPDATE coverage_sources_credentials SET revoked_at = 5, revoked_reason = 'revoked'")
    with pytest.raises(Exception, match="credential_revoked"):
        w.c.execute("UPDATE coverage_sources_credentials SET revoked_at = NULL, revoked_reason = NULL")
    for bad in ("mcv_" + "a" * 60, "A" * 64, "a" * 63):  # a value, or anything but a lowercase sha256, is no hash
        with pytest.raises(Exception, match="CHECK"):
            w.c.execute("INSERT INTO coverage_sources_credentials (credential_id, source_id, kind, secret_hash, "
                        "created_at, revoked_at, revoked_reason) VALUES ('ccr_y', ?, 'native', ?, 1, 2, 'revoked')",
                        (s, bad))


# -- reads -------------------------------------------------------------------------------------------------------

def test_a_list_is_newest_first_and_holds_only_the_callers_own_sources(w):
    ids = [w.create("alice", f"k{i}").json()["source_id"] for i in range(3)]
    other = w.create("dora", "kd").json()["source_id"]
    r = w.listing("alice")
    assert r.status_code == 200
    assert [s["source_id"] for s in r.json()["items"]] == ids[::-1]
    assert other not in r.text and r.json()["next_cursor"] is None and r.json()["as_of"].endswith("Z")


def test_an_expired_credential_is_listed_as_expired(w):
    made = w.create("alice").json()
    w.c.execute("UPDATE coverage_sources_credentials SET expires_at = ?", (w.now + 10,))
    assert w.get("alice", made["source_id"]).json()["credentials"][0]["state"] == "active"
    w.rig.clock.advance(10)
    assert w.get("alice", made["source_id"]).json()["credentials"][0]["state"] == "expired"


# -- the capability, the session and the agent token ----------------------------------------------------------------

def test_with_the_capability_off_or_not_configured_every_operation_is_404(w):
    s = w.create("alice").json()["source_id"]
    for flag in (False, None):
        w.rig.identity.coverage_sources = flag
        for r in (w.listing("alice"), w.create("alice", "kk"), w.get("alice", s), w.consent("alice", s),
                  w.withdraw("alice", s, False), w.rotate("alice", s, "kk"), w.revoke("alice", s, "ccr_x")):
            assert code(r) == (404, "not_found")
    w.rig.identity.coverage_sources = True
    assert w.listing("alice").status_code == 200
    assert w.c.execute("SELECT count(*) FROM coverage_sources_sources").fetchone()[0] == 1


def test_an_ended_session_is_403_session_ended_and_an_unauthenticated_service_is_401(w):
    ref = w.ref("alice")
    w.c.execute("UPDATE identity_sessions SET ended_at = 1, end_reason = 'revoked' WHERE session_ref = ?",
                (ref["session_ref"],))
    assert code(w.listing(None, caller=ref)) == (403, "session_ended")
    assert code(w.listing(None, caller=w.ref(None))) == (403, "session_ended")
    assert w.rig.client.post("/coverage-sources/list", json={"caller": w.ref("alice")}).status_code == 401
    assert w.rig.post("/coverage-sources/list", {"nope": 1}).status_code == 422


def test_an_agent_token_reads_the_accounts_sources_but_never_writes(w):
    made = w.create("root").json()
    s = made["source_id"]
    token = w.agent("root", areas=("observations",), access="write")
    caller = w.as_token(token)
    assert [x["source_id"] for x in w.listing(None, caller=caller).json()["items"]] == [s]
    assert w.get(None, s, caller=caller).json()["source_id"] == s
    assert made["credential"]["value"] not in w.get(None, s, caller=caller).text
    for r in (w.call(None, "create", {"key": "k9", "body": {}}, caller=caller),
              w.call(None, "consent", {"source_id": s, "body": NOTICE}, caller=caller),
              w.call(None, "withdraw", {"source_id": s, "body": {"with_deletion": True}}, caller=caller),
              w.call(None, "rotate", {"source_id": s, "key": "k9"}, caller=caller),
              w.call(None, "revoke", {"source_id": s, "credential_id": made["credential"]["id"]}, caller=caller)):
        assert code(r) == (403, "forbidden")
    assert w.get("root", s).json()["consent"] is None and w.get("root", s).json()["credentials"][0]["state"] == "active"
    # a token whose areas leave out observations does not read them either
    narrow = w.agent("root", areas=("devices",), access="write")
    assert code(w.listing(None, caller=w.as_token(narrow))) == (403, "forbidden")


def test_the_lookup_reports_the_capability_for_a_session_and_for_a_token(w):
    from devices_helpers import tx
    ident = w.rig.identity
    cred = tx(w.c, istore.create_session, w.id["alice"], w.now).credential
    for flag, want in ((True, "available"), (False, "unavailable")):
        ident.coverage_sources = flag
        assert w.lookup(cred, kind=None).json()["capabilities"]["coverage_sources"] == want
    ident.coverage_sources = None
    assert "coverage_sources" not in w.lookup(cred, kind=None).json()["capabilities"]
    ident.coverage_sources = True
    tok = w.agent("root", areas=("observations",))["secret"]
    assert w.lookup(tok).json()["capabilities"]["coverage_sources"] == "available"
    tok2 = w.agent("root", areas=("devices",))["secret"]
    assert w.lookup(tok2).json()["capabilities"]["coverage_sources"] == "forbidden"


# -- an account's end ----------------------------------------------------------------------------------------------

def _two_accounts_with_sources(w):
    out = {}
    for who in ("alice", "dora"):
        made = w.create(who, f"k-{who}").json()
        w.consent(who, made["source_id"])
        out[who] = made
    return out


def test_disabling_an_account_revokes_its_credentials_and_deletes_nothing_and_touches_no_other(w):
    made = _two_accounts_with_sources(w)
    extra = w.create("alice", "k-extra").json()  # a source that never had consent
    w.rig.clock.advance(30)
    now = int(w.rig.clock())
    from devices_helpers import tx
    tx(w.c, istore.disable, w.id["alice"], now)
    assert w.authority(made["alice"]["credential"]["value"])[:2] == (1, 0)  # revoked, and not retired
    assert w.authority(extra["credential"]["value"])[:2] == (1, 0)
    assert w.authority(made["dora"]["credential"]["value"])[:2] == (0, 0)
    rows = w.c.execute("SELECT s.source_id, s.state, s.retired_at, k.withdrawn_at, k.withdrawn_with_deletion, "
                       "c.revoked_reason FROM coverage_sources_sources s JOIN coverage_sources_credentials c "
                       "ON c.source_id = s.source_id LEFT JOIN coverage_sources_consents k ON k.source_id = s.source_id "
                       "WHERE s.owner_id = ? ORDER BY s.seq", (w.id["alice"],)).fetchall()
    # the sources stay active, consent stays granted (never withdrawn), and only the credentials are revoked
    assert rows == [(made["alice"]["source_id"], "active", None, None, None, "account_disabled"),
                    (extra["source_id"], "active", None, None, None, "account_disabled")]
    # the other account's source is untouched
    assert w.get("dora", made["dora"]["source_id"]).json()["state"] == "active"


def test_after_a_disable_the_source_is_active_consent_granted_and_the_coverage_service_deletes_nothing(w, tmp_path):
    """A disable is not a deletion: `delete_after` is 30 days on and nothing is deleted today. The coverage service's
    maintenance (`apply_retirements`) therefore finds no retired source for the account and removes no record."""
    made = _two_accounts_with_sources(w)
    from devices_helpers import tx
    tx(w.c, istore.disable, w.id["alice"], int(w.rig.clock()))
    assert w.c.execute("SELECT state FROM coverage_sources_sources WHERE source_id = ?",
                       (made["alice"]["source_id"],)).fetchone() == ("active",)
    row = w.authority(made["alice"]["credential"]["value"])
    assert row[0] == 1 and row[1] == 0 and row[2] is not None and row[3] is None  # revoked; consent granted, not withdrawn
    sys.path.append(str(pathlib.Path(__file__).resolve().parents[2] / "coverage" / "src"))
    from mecon_coverage.coreauthority import CoreAuthority, apply_retirements
    from mecon_coverage.store import Store
    authority = CoreAuthority(w.rig.core.path("core"), "dep_test")
    store = Store(str(tmp_path / "store"), clock=lambda: 1_900_000_000)
    try:
        assert authority.retired_sources() == []
        assert apply_retirements(store, authority) == 0
        assert not store.is_retired(made["alice"]["source_id"])
        # the deletion, when it comes, is what retires: then the maintenance pass does delete
        tx(w.c, cs_api.retire_account, w.id["alice"], int(w.rig.clock()))
        assert authority.retired_sources() == [made["alice"]["source_id"]]
        assert apply_retirements(store, authority) == 1
    finally:
        authority.close()
        store.close()


def test_retire_account_is_the_deletion_the_code_that_deletes_an_account_calls(w):
    made = _two_accounts_with_sources(w)
    from devices_helpers import tx
    n = tx(w.c, cs_api.retire_account, w.id["dora"], w.now + 5)
    assert n == 1
    assert w.authority(made["dora"]["credential"]["value"])[:2] == (1, 1)
    assert w.authority(made["alice"]["credential"]["value"])[:2] == (0, 0)
    assert tx(w.c, cs_api.retire_account, w.id["dora"], w.now + 9) == 0  # nothing left to retire; nothing changes
    assert w.c.execute("SELECT withdrawn_at FROM coverage_sources_consents WHERE source_id = ?",
                       (made["dora"]["source_id"],)).fetchone() == (w.now + 5,)


# -- the module's schema ----------------------------------------------------------------------------------------------

def test_the_module_goes_down_and_up_again(rig):  # noqa: F811
    from mecon_core.db import connect
    c = connect(rig.core.path("core"))
    try:
        assert current(c, "coverage_sources") == 1
        down(c, cs_api.MODULE, 0)
        assert current(c, "coverage_sources") == 0
        assert c.execute("SELECT count(*) FROM sqlite_master WHERE name LIKE 'coverage_sources%'").fetchone()[0] == 0
        up(c, cs_api.MODULE)
        assert current(c, "coverage_sources") == 1
    finally:
        c.close()


def test_the_authority_view_holds_no_value_and_names_what_an_upload_needs(w):
    cols = [r[1] for r in w.c.execute("PRAGMA table_info(coverage_sources_v_authority)")]
    assert cols == ["secret_hash", "kind", "revoked", "expires_at", "source_id", "retired", "granted_by", "granted_at",
                    "notice_version", "scope", "withdrawn_at", "withdrawn_with_deletion"]


def test_every_refusal_has_its_status():
    assert {c: cs_store.Refusal(c).status for c in cs_store.ERRORS} == {
        "not_found": 404, "forbidden": 403, "invalid": 422, "conflict": 409, "source_retired": 409,
        "consent_not_recorded": 409}
    assert "coverage_sources.write" in access.CAPABILITIES and access.CAPABILITIES["coverage_sources.write"].area is None
