"""Native push tokens (Reader API draft 28, ``PUT`` and ``DELETE /push/native``) in the core: the two operations in the
contract's order of checks, one token per session and installation, one holder per token, the removal with the session
(logout, revocation, expiry) and with the account, the capability off as 404, the agent token refused, and the token in
no answer, no log line and no audit entry."""
import logging

import pytest

from devices_helpers import tx
from identity_helpers import rig  # noqa: F401
from mecon_core.identity import store as istore
from tokens_world import TokenWorld

APP = "com.example.reader"
T1 = "a1" * 32  # 64 lower-case hex digits: an APNs token
T2 = "b2" * 32
T3 = "c3" * 40


NO = object()


class PW(TokenWorld):
    def __init__(self, rig):
        super().__init__(rig)
        self.refs = {}

    def session(self, who):
        """One live session of ``who`` kept across calls (``ref`` makes a new one every time)."""
        if who not in self.refs:
            self.refs[who] = self.ref(who)
        return self.refs[who]

    def body(self, token=T1, **kw):
        return {"platform": "apns", "token": token, "app_id": APP, "environment": "production", **kw}

    def put(self, who, token=T1, *, body=NO, caller=None):
        return self.rig.post("/push-native/put", {"caller": caller or self.session(who),
                                                  "body": self.body(token) if body is NO else body})

    def delete(self, who, token=T1, *, body=NO, caller=None):
        return self.rig.post("/push-native/delete", {"caller": caller or self.session(who),
                                                     "body": self.body(token) if body is NO else body})

    def rows(self):
        return self.c.execute("SELECT account_id, token, app_id, environment FROM identity_native_push "
                              "ORDER BY registration_id").fetchall()


@pytest.fixture
def w(rig):  # noqa: F811
    world = PW(rig)
    yield world
    world.close()


def code(r):
    return r.status_code, r.json().get("code")


# -- register, repeat, replace, deregister -----------------------------------------------------------------------

def test_a_registration_is_201_and_stores_the_token_for_the_account_and_session(w):
    r = w.put("alice")
    assert r.status_code == 201 and r.headers["cache-control"] == "no-store"
    out = r.json()
    assert set(out) == {"platform", "app_id", "environment", "registered_at"}
    assert (out["platform"], out["app_id"], out["environment"]) == ("apns", APP, "production")
    assert T1 not in r.text
    assert w.rows() == [(w.id["alice"], T1, APP, "production")]
    sid = w.c.execute("SELECT session_id FROM identity_sessions WHERE session_ref = ?",
                      (w.session("alice")["session_ref"],)).fetchone()[0]
    assert w.c.execute("SELECT session_id FROM identity_native_push").fetchone()[0] == sid


def test_the_same_registration_again_is_200_and_changes_nothing(w):
    first = w.put("alice").json()
    w.rig.clock.advance(60)
    again = w.put("alice")
    assert again.status_code == 200 and again.json() == first
    assert len(w.rows()) == 1


def test_a_new_token_for_the_same_installation_replaces_the_sessions_token(w):
    w.put("alice", T1)
    r = w.put("alice", T2)
    assert r.status_code == 200
    assert w.rows() == [(w.id["alice"], T2, APP, "production")]
    # the old token is free again, for anyone
    assert w.put("dora", T1).status_code == 201


def test_another_installation_of_the_same_session_is_a_second_registration(w):
    w.put("alice", T1)
    assert w.put("alice", T2, body=w.body(T2, environment="sandbox")).status_code == 201
    assert w.put("alice", T3, body=w.body(T3, app_id="com.example.other")).status_code == 201
    assert len(w.rows()) == 3


def test_the_same_account_registering_a_token_its_other_session_holds_moves_it(w):
    first, second = w.ref("alice"), w.ref("alice")
    assert w.put("alice", caller=first).status_code == 201
    assert w.put("alice", caller=second).status_code == 200
    assert len(w.rows()) == 1
    # the token follows the later session: the first session's end no longer takes it
    tx(w.c, istore.logout, w.id["alice"], first["session_ref"], int(w.rig.clock()))
    assert len(w.rows()) == 1
    tx(w.c, istore.logout, w.id["alice"], second["session_ref"], int(w.rig.clock()))
    assert w.rows() == []


def test_a_deregistration_removes_the_token_and_a_repeat_is_still_200(w):
    w.put("alice")
    r = w.delete("alice")
    assert r.status_code == 200 and r.json() == {}
    assert w.rows() == []
    assert w.delete("alice").status_code == 200
    assert w.delete("alice", T2).status_code == 200  # a token never registered


def test_a_deregistration_from_another_session_of_the_account_removes_the_token(w):
    w.put("alice", caller=w.ref("alice"))
    assert w.delete("alice", caller=w.ref("alice")).status_code == 200
    assert w.rows() == []


# -- one holder per token ----------------------------------------------------------------------------------------

def test_a_token_another_account_holds_is_409_and_nothing_moves(w):
    w.put("alice")
    r = w.put("dora")
    assert code(r) == (409, "conflict") and T1 not in r.text
    assert w.rows() == [(w.id["alice"], T1, APP, "production")]
    assert w.put("alice").status_code == 200  # still hers


def test_a_deregistration_of_another_accounts_token_is_200_and_removes_nothing(w):
    w.put("alice")
    r = w.delete("dora")
    assert r.status_code == 200 and r.json() == {}
    assert w.rows() == [(w.id["alice"], T1, APP, "production")]
    assert w.delete("dora", T2).json() == r.json()  # the same answer as for a token no one holds


def test_the_same_token_for_another_installation_is_another_registration(w):
    w.put("alice", T1)
    assert w.put("dora", T1, body=w.body(T1, environment="sandbox")).status_code == 201
    assert w.put("dora", T1, body=w.body(T1, app_id="com.example.other")).status_code == 201
    assert len(w.rows()) == 3


# -- the request's checks, in the contract's order ---------------------------------------------------------------

BAD = [
    ("not an object", [], "invalid"),
    ("null", None, "invalid"),
    ("a missing member", {"platform": "apns", "token": T1, "app_id": APP}, "invalid"),
    ("an extra member", {"platform": "apns", "token": T1, "app_id": APP, "environment": "sandbox", "x": 1}, "invalid"),
    ("a non-string token", {"platform": "apns", "token": 7, "app_id": APP, "environment": "sandbox"}, "invalid"),
    ("an unknown environment", {"platform": "apns", "token": T1, "app_id": APP, "environment": "dev"}, "invalid"),
    ("an empty app id", {"platform": "apns", "token": T1, "app_id": "", "environment": "sandbox"}, "invalid"),
    ("an app id with a space", {"platform": "apns", "token": T1, "app_id": "a b", "environment": "sandbox"}, "invalid"),
    ("an app id too long", {"platform": "apns", "token": T1, "app_id": "a" * 156, "environment": "sandbox"}, "invalid"),
    ("another platform", {"platform": "fcm", "token": T1, "app_id": APP, "environment": "sandbox"},
     "unsupported_platform"),
    ("an empty platform", {"platform": "", "token": T1, "app_id": APP, "environment": "sandbox"},
     "unsupported_platform"),
    ("a token that is not hex", {"platform": "apns", "token": "z" * 64, "app_id": APP, "environment": "sandbox"},
     "invalid_token_shape"),
    ("an upper-case token", {"platform": "apns", "token": "A1" * 32, "app_id": APP, "environment": "sandbox"},
     "invalid_token_shape"),
    ("a short token", {"platform": "apns", "token": "ab" * 31, "app_id": APP, "environment": "sandbox"},
     "invalid_token_shape"),
    ("a long token", {"platform": "apns", "token": "ab" * 101, "app_id": APP, "environment": "sandbox"},
     "invalid_token_shape"),
    ("the platform before the token", {"platform": "fcm", "token": "nope", "app_id": APP, "environment": "sandbox"},
     "unsupported_platform"),
]


@pytest.mark.parametrize("name,body,expected", BAD, ids=[b[0] for b in BAD])
def test_a_request_the_contract_refuses_is_422_and_records_nothing(w, name, body, expected):
    for call in (w.put, w.delete):
        r = call("alice", body=body)
        assert code(r) == (422, expected)
        assert r.json()["retryable"] is False
    assert w.rows() == []


def test_the_boundary_tokens_are_accepted(w):
    for i, token in enumerate(("ab" * 32, "ab" * 100)):
        assert w.put("alice", token, body=w.body(token, app_id=f"{APP}{i}")).status_code == 201
    assert w.put("alice", T1, body=w.body(T1, app_id="a" * 155)).status_code == 201


def test_a_body_that_is_not_json_is_422_invalid_and_the_envelope_is_checked_first(w):
    assert code(w.rig.post("/push-native/put", {"caller": w.session("alice")})) == (422, "invalid")
    r = w.rig.post("/push-native/put", {"caller": w.session("alice"), "body": "text"})
    assert code(r) == (422, "invalid")
    assert w.rig.post("/push-native/put", {"body": w.body()}).status_code == 422  # no caller
    assert code(w.rig.post("/push-native/put", {"caller": w.session("alice"), "other": 1})) == (422, "malformed_request")
    assert w.rig.post("/push-native/put", {"caller": w.session("alice"), "body": w.body()}, token="x" * 40).status_code == 401


# -- who may call ------------------------------------------------------------------------------------------------

def test_an_ended_session_is_403_session_ended_and_registers_nothing(w):
    ref = w.ref("alice")
    tx(w.c, istore.logout, w.id["alice"], ref["session_ref"], int(w.rig.clock()))
    for call in (w.put, w.delete):
        r = call("alice", caller=ref)
        assert code(r) == (403, "session_ended")
    assert w.rows() == []
    assert code(w.put("alice", caller=w.ref(None))) == (403, "session_ended")


def test_an_agent_token_is_refused_and_registers_nothing(w):
    agent = w.agent("root", areas=("devices", "events", "observations", "fleet", "admin"), access="write")
    caller = {"user_id": w.id["root"], "session_ref": agent["token"]["id"]}
    for call in (w.put, w.delete):
        assert call("root", caller=caller).status_code == 404
    assert w.rows() == []


def test_the_capability_off_is_404_for_both_operations(w):
    w.put("alice")
    w.rig.identity.push_native = False
    for call in (w.put, w.delete):
        assert code(call("alice")) == (404, "not_found")
    assert code(call("alice", body=[])) == (404, "not_found")  # before the body is read
    assert len(w.rows()) == 1  # nothing was removed either
    w.rig.identity.push_native = True
    assert w.delete("alice").status_code == 200


def test_the_lookup_reports_the_capability(w):
    s = w.rig.sign_in("alice@example.org")
    assert w.rig.lookup(s["credential"]).json()["capabilities"]["push_native"] == "available"
    w.rig.identity.push_native = False
    assert w.rig.lookup(s["credential"]).json()["capabilities"]["push_native"] == "unavailable"
    token = w.agent("root")
    got = w.lookup(token["secret"]).json()["capabilities"]
    assert got["push_native"] == "forbidden"


# -- the token goes with the session and the account -------------------------------------------------------------

def test_logout_removes_the_sessions_tokens_and_only_its_own(w):
    w.put("alice", T1)
    w.put("alice", T2, body=w.body(T2, environment="sandbox"))
    w.put("dora", T3)
    other = w.ref("alice")
    w.put("alice", T3[:64], caller=other, body=w.body(T3[:64], app_id="com.example.other"))
    assert len(w.rows()) == 4
    r = w.rig.logout(w.id["alice"], w.session("alice")["session_ref"])
    assert r.status_code == 204
    assert sorted(t for _, t, _, _ in w.rows()) == sorted([T3, T3[:64]])
    assert {a for a, *_ in w.rows()} == {w.id["dora"], w.id["alice"]}  # dora's, and alice's other session's
    assert code(w.put("alice")) == (403, "session_ended")


def test_a_session_ended_by_revocation_or_expiry_removes_its_tokens(w):
    revoked, expired = w.ref("alice"), w.ref("dora")
    w.put("alice", T1, caller=revoked)
    w.put("dora", T2, caller=expired)
    sid = w.c.execute("SELECT session_id FROM identity_sessions WHERE session_ref = ?",
                      (revoked["session_ref"],)).fetchone()[0]
    assert len(w.rows()) == 2
    tx(w.c, istore.end_session, sid, "revoked", int(w.rig.clock()))
    assert [t for _, t, _, _ in w.rows()] == [T2]
    w.rig.clock.advance(istore.SESSION_LIFETIME_S + 1)
    assert tx(w.c, istore.sweep, int(w.rig.clock())) >= 1
    assert w.rows() == []


def test_disabling_the_account_ends_its_sessions_and_removes_their_tokens(w):
    w.put("alice")
    w.put("dora", T2)
    w.c.execute("UPDATE identity_accounts SET state = 'disabled', updated_at = ? WHERE account_id = ?",
                (int(w.rig.clock()), w.id["alice"]))
    w.c.commit()
    assert [t for _, t, _, _ in w.rows()] == [T2]


def test_removing_the_account_removes_its_tokens(w):
    # an account with nothing else attached (the core has no account deletion yet: this is the table's own rule)
    now = int(w.rig.clock())
    w.id["erin"] = "acc_" + "e" * 32
    w.c.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, created_at, "
                "updated_at) VALUES (?, 'erin@example.org', 'Erin', 0, 'active', ?, ?)", (w.id["erin"], now, now))
    w.c.commit()
    w.put("erin")
    w.put("dora", T2)
    assert len(w.rows()) == 2
    w.c.execute("DELETE FROM identity_accounts WHERE account_id = ?", (w.id["erin"],))
    w.c.commit()
    assert [t for _, t, _, _ in w.rows()] == [T2]


# -- the token stays out of everything but its own row -----------------------------------------------------------

def test_no_answer_log_line_or_audit_entry_holds_the_token(w, caplog):
    caplog.set_level(logging.DEBUG)
    secret = "d4" * 32
    texts = []
    for call in (w.put, w.put, w.delete):
        texts.append(call("alice", secret).text)
    for bad in (w.body(secret, platform="fcm"), w.body("zz" + secret[2:]), w.body(secret, environment="dev"), []):
        texts.append(w.put("alice", body=bad).text)
    w.put("alice", secret)
    w.put("dora", secret)  # a conflict
    w.rig.logout(w.id["alice"], w.session("alice")["session_ref"])
    assert not any(secret in t for t in texts)
    assert secret not in caplog.text and secret[:16] not in caplog.text
    assert any("native push" in r.getMessage() for r in caplog.records)  # the lines exist, and name no token
    dump = "\n".join(line for line in w.c.iterdump() if "identity_native_push" not in line)
    assert secret not in dump


def test_no_message_content_is_stored(w):
    cols = [r[1] for r in w.c.execute("PRAGMA table_info(identity_native_push)")]
    assert cols == ["registration_id", "account_id", "session_id", "platform", "app_id", "environment", "token",
                    "registered_at"]
