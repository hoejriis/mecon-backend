"""Magic-link login (reader-core startLogin, pollLogin, logout, and the draft approveLogin): one answer whether or not
an address has an account, mail only for an active account, approve tokens used once, `approved` answered once,
an unknown id that reads like a real one, rate limits per client address and mails per account."""
import sqlite3

from identity_helpers import FOREIGN, ORIGIN, T0, active_account, link_token, rig, run_command  # noqa: F401
from mecon_core.identity import store, tokens
from mecon_core.identity.service import iso


def test_a_login_for_an_active_account_mails_a_link_and_answers_202(rig):
    active_account(rig, "alice@example.org")
    r = rig.start("Alice@Example.org ")
    assert r.status_code == 202 and r.headers["cache-control"] == "no-store"
    body = r.json()
    assert set(body) == {"request_id", "poll_after_ms", "expires_at"} and body["poll_after_ms"] >= 500
    rig.identity.mail.join()
    assert len(rig.mailer.sent) == 1 and rig.mailer.sent[0].to == "alice@example.org"
    assert "https://reader.example.org/api/reader/v1/login/link?token=" in rig.mailer.sent[0].body
    assert body["expires_at"] == iso(T0 + store.LOGIN_LIFETIME_S)


def test_an_unknown_address_gets_the_same_answer_and_no_mail(rig):
    active_account(rig, "alice@example.org")
    known = rig.start("alice@example.org").json()
    unknown = rig.start("nobody@example.org").json()
    rig.identity.mail.join()
    assert set(known) == set(unknown)
    assert known["poll_after_ms"] == unknown["poll_after_ms"] and known["expires_at"] == unknown["expires_at"]
    assert len(known["request_id"]) == len(unknown["request_id"])
    assert [m.to for m in rig.mailer.sent] == ["alice@example.org"]
    assert rig.poll(unknown["request_id"]).json() == rig.poll(known["request_id"]).json() == \
        {"state": "pending", "poll_after_ms": 2000}


def test_no_mail_for_an_invited_or_disabled_account(rig):
    run_command(rig, "invite", "ivy@example.org", None, False)
    active_account(rig, "dan@example.org")
    run_command(rig, "disable", "dan@example.org")
    a = rig.start("ivy@example.org")
    b = rig.start("dan@example.org")
    rig.identity.mail.join()
    assert a.status_code == b.status_code == 202 and rig.mailer.sent == []


def test_without_smtp_no_mail_is_sent(tmp_path):
    from helpers import make_cfg
    from identity_helpers import Clock, identity_cfg
    from mecon_core.identity.api import Identity
    from mecon_core.service import Core
    core = Core(make_cfg(tmp_path), clock=Clock()).open()
    try:
        ident = Identity(core, identity_cfg(tmp_path))
        assert ident.mail is None
    finally:
        core.close()


def test_an_approved_login_is_answered_approved_exactly_once_then_delivered(rig):
    active_account(rig, "alice@example.org")
    rid = rig.start("alice@example.org").json()["request_id"]
    assert rig.poll(rid).json()["state"] == "pending"
    assert rig.approve(rig.mailed_token()).json() == {"outcome": "approved"}
    first = rig.poll(rid).json()
    assert first["state"] == "approved" and set(first) == {"state", "credential", "expires_at"}
    assert first["expires_at"] == iso(T0 + store.SESSION_LIFETIME_S)
    assert rig.poll(rid).json() == {"state": "delivered"}
    assert rig.poll(rid).json() == {"state": "delivered"}
    assert rig.lookup(first["credential"]).status_code == 200


def test_approving_does_not_sign_in_the_confirming_browser(rig):
    active_account(rig, "alice@example.org")
    rig.start("alice@example.org")
    r = rig.approve(rig.mailed_token())
    assert r.json() == {"outcome": "approved"}  # no credential for the browser that opened the link


def test_an_approve_token_works_once(rig):
    active_account(rig, "alice@example.org")
    rid = rig.start("alice@example.org").json()["request_id"]
    tok = rig.mailed_token()
    assert rig.approve(tok).status_code == 200
    again = rig.approve(tok)
    assert again.status_code == 404 and again.json() == {"code": "not_found", "retryable": False}
    assert rig.poll(rid).json()["state"] == "approved"


def test_an_unknown_or_expired_approve_token_is_not_found(rig):
    active_account(rig, "alice@example.org")
    assert rig.approve(tokens.new_secret()).status_code == 404
    rid = rig.start("alice@example.org").json()["request_id"]
    tok = rig.mailed_token()
    rig.clock.advance(store.LOGIN_LIFETIME_S)
    assert rig.approve(tok).status_code == 404
    assert rig.poll(rid).json() == {"state": "expired"}


def test_an_approved_but_unpolled_request_expires(rig):
    active_account(rig, "alice@example.org")
    rid = rig.start("alice@example.org").json()["request_id"]
    rig.approve(rig.mailed_token())
    rig.clock.advance(store.LOGIN_LIFETIME_S)
    assert rig.poll(rid).json() == {"state": "expired"}


def test_an_unknown_well_formed_id_reads_pending_until_a_real_one_would_expire(rig):
    rid = store.new_request_id(int(rig.clock()))  # never issued
    assert rig.poll(rid).json() == {"state": "pending", "poll_after_ms": 2000}
    rig.clock.advance(store.LOGIN_LIFETIME_S - 1)
    assert rig.poll(rid).json()["state"] == "pending"
    rig.clock.advance(1)
    assert rig.poll(rid).json() == {"state": "expired"}


def test_a_malformed_or_far_future_id_reads_expired(rig):
    assert rig.poll("x" * 16).json() == {"state": "expired"}
    assert rig.poll(store.new_request_id(int(rig.clock()) + 3600)).json() == {"state": "expired"}


def test_a_login_from_a_foreign_origin_is_refused_and_same_origin_passes(rig):
    r = rig.start("alice@example.org", origin=FOREIGN, sec_fetch_site="cross-site")
    assert r.status_code == 403 and r.json() == {"code": "origin_rejected", "retryable": False}
    assert rig.start("alice@example.org", origin=None, sec_fetch_site=None).status_code == 403
    assert rig.start("alice@example.org", origin=ORIGIN + "/", sec_fetch_site=None).status_code == 202
    assert rig.start("alice@example.org", origin=ORIGIN + "//", sec_fetch_site=None).status_code == 403
    assert rig.start("alice@example.org", origin=FOREIGN, sec_fetch_site="same-origin").status_code == 202


def test_login_starts_are_limited_per_client_address(rig):
    for _ in range(10):
        assert rig.start("a@example.org", client_address="203.0.113.5").status_code == 202
    r = rig.start("a@example.org", client_address="203.0.113.5")
    assert r.status_code == 429
    assert r.json()["code"] == "rate_limited" and r.json()["retryable"] is True and r.json()["retry_after_s"] >= 1
    assert rig.start("a@example.org", client_address="203.0.113.6").status_code == 202  # another address is served
    rig.clock.advance(600)
    assert rig.start("a@example.org", client_address="203.0.113.5").status_code == 202


def test_polls_are_limited_per_client_address(rig):
    rid = rig.start("a@example.org").json()["request_id"]
    for _ in range(120):
        assert rig.poll(rid, client_address="203.0.113.9").status_code == 200
    r = rig.poll(rid, client_address="203.0.113.9")
    assert r.status_code == 429 and r.json()["code"] == "rate_limited"
    assert rig.poll(rid, client_address="203.0.113.10").status_code == 200


def test_mails_are_limited_per_account_with_the_same_answer(rig):
    active_account(rig, "alice@example.org")
    answers = [rig.start("alice@example.org", client_address=f"203.0.113.{i}").status_code for i in range(8)]
    rig.identity.mail.join()
    assert answers == [202] * 8 and len(rig.mailer.sent) == 5


def test_an_invitation_signs_the_confirming_browser_in_once(rig):
    out = run_command(rig, "invite", "ivy@example.org", "Ivy", False)
    assert out.link.startswith("https://reader.example.org/api/reader/v1/login/link?token=")
    tok = link_token(out.link)
    r = rig.approve(tok)
    assert r.status_code == 200
    body = r.json()
    assert body["outcome"] == "signed_in" and set(body) == {"outcome", "credential", "expires_at"}
    who = rig.lookup(body["credential"]).json()
    assert who["display_name"] == "Ivy" and who["role"] == "user"
    again = rig.approve(tok)
    assert again.status_code == 404 and again.json() == {"code": "not_found", "retryable": False}


def test_an_invitation_lives_seven_days(rig):
    out = run_command(rig, "invite", "ivy@example.org", None, False)
    rig.clock.advance(store.INVITE_LIFETIME_S)
    assert rig.approve(link_token(out.link)).status_code == 404


def test_a_disabled_invitee_cannot_redeem(rig):
    out = run_command(rig, "invite", "ivy@example.org", None, False)
    run_command(rig, "disable", "ivy@example.org")
    assert rig.approve(link_token(out.link)).status_code == 404


def test_link_confirmation_checks_the_origin_and_its_own_limit(rig):
    out = run_command(rig, "invite", "ivy@example.org", None, False)
    r = rig.approve(link_token(out.link), origin=FOREIGN, sec_fetch_site="cross-site")
    assert r.status_code == 403 and r.json()["code"] == "origin_rejected"
    for _ in range(30):
        assert rig.approve(tokens.new_secret(), client_address="203.0.113.77").status_code == 404
    r = rig.approve(link_token(out.link), client_address="203.0.113.77")
    assert r.status_code == 429 and r.json()["code"] == "rate_limited"
    assert rig.approve(link_token(out.link)).status_code == 200  # refused attempts used nothing


def test_logout_ends_the_callers_session_and_answers_204_either_way(rig):
    active_account(rig, "alice@example.org")
    s = rig.sign_in("alice@example.org")
    who = rig.lookup(s["credential"]).json()
    assert rig.logout("acc_" + "0" * 32, who["session_ref"]).status_code == 204  # another user's: nothing ends
    assert rig.lookup(s["credential"]).status_code == 200
    r = rig.logout(who["user_id"], who["session_ref"])
    assert r.status_code == 204 and r.content == b""
    assert rig.lookup(s["credential"]).json() == {"reason": "revoked", "retryable": False}
    assert rig.logout(who["user_id"], who["session_ref"]).status_code == 204
    assert rig.logout(who["user_id"], "ses_unknown").status_code == 204


def test_no_credential_or_token_is_stored_in_clear(rig):
    out = run_command(rig, "invite", "ivy@example.org", None, False)
    tok = link_token(out.link)
    cred = rig.approve(tok).json()["credential"]
    active_account(rig, "alice@example.org")
    rid = rig.start("alice@example.org").json()["request_id"]
    mailed = rig.mailed_token()
    rig.approve(mailed)
    polled = rig.poll(rid).json()["credential"]
    conn = sqlite3.connect(rig.core.path("core"))
    try:
        dump = "\n".join(conn.iterdump())
        hashes = {r[0] for r in conn.execute("SELECT credential_hash FROM identity_sessions")}
        token_hashes = {r[0] for r in conn.execute("SELECT token_hash FROM identity_login_requests")}
    finally:
        conn.close()
    for secret in (tok, cred, mailed, polled):
        assert secret not in dump
    assert tokens.digest(cred) in hashes and tokens.digest(polled) in hashes
    assert tokens.digest(tok) in token_hashes and tokens.digest(mailed) in token_hashes


def test_a_body_that_breaks_the_schema_is_422_and_echoes_nothing(rig):
    bad = [
        ("/reader/login/start", {"email": "a@example.org", "origin": None, "sec_fetch_site": None}),
        ("/reader/login/start", {"email": "a@example.org", "origin": None, "sec_fetch_site": None,
                                 "client_address": "not-an-ip"}),
        ("/reader/login/start", {"email": "not an address", "origin": None, "sec_fetch_site": None,
                                 "client_address": "192.0.2.1"}),
        ("/reader/login/poll", {"request_id": "short", "client_address": "192.0.2.1"}),
        ("/reader/login/poll", {"request_id": "x" * 20, "client_address": "fe80::1%eth0"}),
        ("/reader/login/approve", {"token": "x" * 43, "origin": None, "sec_fetch_site": None,
                                   "client_address": "192.0.2.1", "extra": 1}),
        ("/reader/logout", {"caller": {"user_id": "u"}}),
        ("/reader/logout", {"caller": {"user_id": "u", "session_ref": "s"}, "more": True}),
    ]
    for path, body in bad:
        r = rig.post(path, body)
        assert r.status_code == 422 and r.json() == {"code": "malformed_request", "retryable": False}, (path, body)
    r = rig.client.post("/reader/login/poll", content=b"{not json", headers=rig.auth())
    assert r.status_code == 422


def test_the_service_token_comes_first(rig):
    for path in ("/reader/login/start", "/reader/login/poll", "/reader/login/approve", "/reader/logout"):
        r = rig.client.post(path, content=b"{not json")
        assert r.status_code == 401 and r.json() == {"code": "service_unauthorized"}
        r = rig.client.post(path, content=b"{not json", headers=rig.auth("wrong-" + rig.token))
        assert r.status_code == 401
