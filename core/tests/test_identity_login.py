"""Magic-link login (reader-core startLogin, pollLogin, logout, and the drafts approveLogin and confirmLogin): one
answer whether or not an address has an account, mail only for an active account, approve tokens used once, the
session released only on the typed code, once, with five attempts; an unknown id that reads like a real one; rate
limits per client address (IPv6 per /64) and per request, mail caps per account, per client and instance-wide."""
import logging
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
    assert "https://reader.example.org/api/reader/v1/login/link#token=" in rig.mailer.sent[0].body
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


def test_only_the_code_releases_the_session_once_then_the_request_reads_delivered(rig):
    active_account(rig, "alice@example.org")
    rid = rig.start("alice@example.org").json()["request_id"]
    assert rig.poll(rid).json()["state"] == "pending"
    a = rig.approve(rig.mailed_token()).json()
    assert a["outcome"] == "approved" and a["requested_at"] == iso(T0) and len(a["code"]) == 8
    assert set(a["code"]) <= set(tokens.CODE_ALPHABET) and a["code"] not in rig.mailer.sent[-1].body
    assert rig.poll(rid).json() == {"state": "approved"}  # no poll carries a session
    assert rig.poll(rid).json() == {"state": "approved"}
    wrong = rig.confirm(rid, "22222222" if a["code"] != "22222222" else "33333333")
    assert wrong.status_code == 422
    assert wrong.json() == {"code": "code_rejected", "retryable": False, "attempts_left": 4}
    ok = rig.confirm(rid, " " + a["code"].lower() + " ")  # as typed: trimmed and upper-cased before the compare
    assert ok.status_code == 200 and set(ok.json()) == {"credential", "expires_at"}
    assert ok.json()["expires_at"] == iso(T0 + store.SESSION_LIFETIME_S)
    assert rig.lookup(ok.json()["credential"]).status_code == 200
    assert rig.poll(rid).json() == {"state": "delivered"}
    again = rig.confirm(rid, a["code"])
    assert again.status_code == 404 and again.json() == {"code": "not_found", "retryable": False}


def test_a_code_before_the_link_is_confirmed_is_not_approved_and_counts_nothing(rig):
    active_account(rig, "alice@example.org")
    rid = rig.start("alice@example.org").json()["request_id"]
    for _ in range(7):
        r = rig.confirm(rid, "22222222")
        assert r.status_code == 409 and r.json() == {"code": "not_approved", "retryable": False}
    code = rig.approve(rig.mailed_token()).json()["code"]
    assert rig.confirm(rid, code).status_code == 200


def test_the_fifth_wrong_code_ends_the_request(rig):
    active_account(rig, "alice@example.org")
    rid = rig.start("alice@example.org").json()["request_id"]
    code = rig.approve(rig.mailed_token()).json()["code"]
    wrong = "22222222" if code != "22222222" else "33333333"
    assert [rig.confirm(rid, wrong).json()["attempts_left"] for _ in range(5)] == [3 + 1, 3, 2, 1, 0]
    assert rig.confirm(rid, code).status_code == 404
    assert rig.poll(rid).json() == {"state": "expired"}


def test_a_code_is_bound_to_its_request():
    key = b"k" * 32
    assert tokens.code_mac(key, "lr_a", "K7M3QX9P") != tokens.code_mac(key, "lr_b", "K7M3QX9P")
    stored = tokens.code_mac(key, "lr_a", "K7M3QX9P")
    assert tokens.code_ok(key, "lr_a", " k7m3qx9p ", stored) and not tokens.code_ok(key, "lr_b", "K7M3QX9P", stored)


def test_a_code_works_only_for_its_own_request(rig):
    active_account(rig, "alice@example.org")
    r1 = rig.start("alice@example.org").json()["request_id"]
    c1 = rig.approve(rig.mailed_token()).json()["code"]
    r2 = rig.start("alice@example.org", client_address="192.0.2.11").json()["request_id"]
    c2 = rig.approve(rig.mailed_token()).json()["code"]
    if c1 != c2:
        assert rig.confirm(r2, c1).status_code == 422
    assert rig.confirm(r2, c2).status_code == 200 and rig.confirm(r1, c1).status_code == 200


def test_a_confirmation_for_an_unknown_id_reads_like_its_poll(rig):
    assert rig.confirm("synthetic-never-issued-request", "22222222").status_code == 404
    rid = store.new_request_id(int(rig.clock()))  # well formed, never issued: its poll reads pending
    assert rig.confirm(rid, "22222222").json() == {"code": "not_approved", "retryable": False}
    rig.clock.advance(store.LOGIN_LIFETIME_S)
    assert rig.confirm(rid, "22222222").status_code == 404
    # A request for no account is recorded: before and after its window it answers like a real one.
    nobody = rig.start("nobody@example.org").json()["request_id"]
    assert rig.confirm(nobody, "22222222").json() == {"code": "not_approved", "retryable": False}


def test_a_disabled_account_gets_no_session_from_its_code(rig):
    active_account(rig, "alice@example.org")
    active_account(rig, "root@example.org", admin=True)
    rid = rig.start("alice@example.org").json()["request_id"]
    code = rig.approve(rig.mailed_token()).json()["code"]
    run_command(rig, "disable", "alice@example.org")
    assert rig.confirm(rid, code).status_code == 404
    assert rig.poll(rid).json() == {"state": "expired"}


def test_confirmations_are_limited_per_client_address(rig):
    rid = store.new_request_id(int(rig.clock()))
    for _ in range(30):
        assert rig.confirm(rid, "22222222", client_address="203.0.113.40").status_code == 409
    r = rig.confirm(rid, "22222222", client_address="203.0.113.40")
    assert r.status_code == 429 and r.json()["code"] == "rate_limited"


def test_approving_does_not_sign_in_the_confirming_browser(rig):
    active_account(rig, "alice@example.org")
    rig.start("alice@example.org")
    r = rig.approve(rig.mailed_token())
    assert set(r.json()) == {"outcome", "code", "requested_at"}  # no credential for the browser that opened the link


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


def test_an_approved_but_unconfirmed_request_expires(rig):
    active_account(rig, "alice@example.org")
    rid = rig.start("alice@example.org").json()["request_id"]
    code = rig.approve(rig.mailed_token()).json()["code"]
    rig.clock.advance(store.LOGIN_LIFETIME_S)
    assert rig.poll(rid).json() == {"state": "expired"}
    assert rig.confirm(rid, code).status_code == 404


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


def test_an_ipv6_client_is_limited_by_its_64(rig):
    for i in range(10):
        assert rig.start("a@example.org", client_address=f"2001:db8:5:6::{i + 1:x}").status_code == 202
    assert rig.start("a@example.org", client_address="2001:db8:5:6:ffff::1").status_code == 429
    assert rig.start("a@example.org", client_address="2001:db8:5:7::1").status_code == 202


def test_polls_of_one_request_are_capped_whatever_the_address(rig):
    rid = rig.start("a@example.org").json()["request_id"]
    limit = rig.identity.limits.poll_request[0]
    for i in range(limit):
        assert rig.poll(rid, client_address=f"198.51.100.{i % 200}").status_code == 200
    r = rig.poll(rid, client_address="203.0.113.200")
    assert r.status_code == 429 and r.json()["code"] == "rate_limited"
    other = rig.start("b@example.org", client_address="192.0.2.99").json()["request_id"]
    assert rig.poll(other, client_address="203.0.113.200").status_code == 200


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
    assert answers == [202] * 8 and len(rig.mailer.sent) == rig.identity.limits.mail_account[0] == 3
    rig.clock.advance(rig.identity.limits.mail_account[1])
    rig.start("alice@example.org", client_address="203.0.113.50")
    rig.identity.mail.join()
    assert len(rig.mailer.sent) == 4


def test_mails_are_limited_per_client_address(rig):
    for i in range(12):
        active_account(rig, f"user{i}@example.org")
    answers = [rig.start(f"user{i}@example.org", client_address="203.0.113.60").status_code for i in range(10)]
    assert rig.start("user0@example.org", client_address="203.0.113.60").status_code == 429  # its start limit
    rig.clock.advance(600)  # the start limit's window is over; the client's mail window (an hour) is not
    answers += [rig.start(f"user{i}@example.org", client_address="203.0.113.60").status_code for i in (10, 11)]
    rig.identity.mail.join()
    assert answers == [202] * 12 and len(rig.mailer.sent) == 10  # 10 mails per client address per hour
    rig.start("user10@example.org", client_address="203.0.113.61")  # another client is served
    rig.identity.mail.join()
    assert len(rig.mailer.sent) == 11


def test_the_instance_wide_mail_cap_is_persisted_and_logged(rig, caplog):
    from mecon_core.identity.api import Identity, Limits
    for i in range(3):
        active_account(rig, f"user{i}@example.org")
    caps = Limits(mail_global=(2, 3600))
    first = Identity(rig.core, rig.identity.cfg, mailer=rig.mailer, limits=caps, clock=rig.clock)
    with caplog.at_level(logging.WARNING, logger="mecon_core.identity"):
        for i in range(3):
            st, _ = rig.client.portal.call(first.start_login, {
                "email": f"user{i}@example.org", "origin": ORIGIN, "sec_fetch_site": "same-origin",
                "client_address": f"192.0.2.{i + 30}"})
            assert st == 202
        first.mail.join()
        assert len(rig.mailer.sent) == 2 and first.mail_global_tripped == 1
        assert any("instance-wide mail cap" in r.getMessage() for r in caplog.records)
        assert all("user2@" not in r.getMessage() for r in caplog.records)
        # A restart (a new service on the same data) keeps the count.
        second = Identity(rig.core, rig.identity.cfg, mailer=rig.mailer, limits=caps, clock=rig.clock)
        rig.client.portal.call(second.start_login, {"email": "user0@example.org", "origin": ORIGIN,
                                                    "sec_fetch_site": "same-origin", "client_address": "192.0.2.40"})
        second.mail.join()
        assert len(rig.mailer.sent) == 2 and second.mail_global_tripped == 1


def test_a_mailed_invitation_activates_once_and_signs_no_one_in(rig):
    out = run_command(rig, "invite", "ivy@example.org", "Ivy", False, mailer=rig.mailer)
    assert out.link is None and "mailed" in out.message
    body = rig.mailer.sent[-1].body
    assert "https://reader.example.org/api/reader/v1/login/link#token=" in body
    tok = body.split("token=", 1)[1].split()[0]
    r = rig.approve(tok)
    assert r.status_code == 200 and r.json() == {"outcome": "activated"}
    again = rig.approve(tok)
    assert again.status_code == 404 and again.json() == {"code": "not_found", "retryable": False}
    s = rig.sign_in("ivy@example.org")  # the account signs in by the normal flow
    who = rig.lookup(s["credential"]).json()
    assert who["display_name"] == "Ivy" and who["role"] == "user"


def test_a_printed_invitation_is_a_bearer_link_that_signs_its_confirmer_in_once(rig):
    out = run_command(rig, "invite", "ivy@example.org", "Ivy", False)
    assert out.link.startswith("https://reader.example.org/api/reader/v1/login/link#token=")
    assert "bearer link" in out.message
    tok = link_token(out.link)
    body = rig.approve(tok).json()
    assert body["outcome"] == "signed_in" and set(body) == {"outcome", "credential", "expires_at"}
    assert rig.lookup(body["credential"]).json()["display_name"] == "Ivy"
    assert rig.approve(tok).status_code == 404


def test_an_invitation_lives_seven_days_and_a_printed_link_fifteen_minutes(rig):
    run_command(rig, "invite", "ivy@example.org", None, False, mailer=rig.mailer)
    tok = rig.mailer.sent[-1].body.split("token=", 1)[1].split()[0]
    rig.clock.advance(store.INVITE_LIFETIME_S - 1)
    run_command(rig, "invite", "dan@example.org", None, False, mailer=rig.mailer)
    late = rig.mailer.sent[-1].body.split("token=", 1)[1].split()[0]
    rig.clock.advance(1)
    assert rig.approve(tok).status_code == 404  # expired at the POST
    out = run_command(rig, "invite", "kim@example.org", None, False)
    rig.clock.advance(store.LOGIN_LIFETIME_S)
    assert rig.approve(link_token(out.link)).status_code == 404
    assert rig.approve(late).json() == {"outcome": "activated"}  # within its 7 days
    # An expired invitation does not squat the address: inviting it again works.
    again = run_command(rig, "invite", "ivy@example.org", None, False, mailer=rig.mailer)
    assert "mailed" in again.message
    tok2 = rig.mailer.sent[-1].body.split("token=", 1)[1].split()[0]
    assert rig.approve(tok2).json() == {"outcome": "activated"}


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


def test_no_credential_token_or_code_is_stored_in_clear(rig):
    out = run_command(rig, "invite", "ivy@example.org", None, False)
    tok = link_token(out.link)
    cred = rig.approve(tok).json()["credential"]
    active_account(rig, "alice@example.org")
    rid = rig.start("alice@example.org").json()["request_id"]
    mailed = rig.mailed_token()
    code = rig.approve(mailed).json()["code"]
    confirmed = rig.confirm(rid, code).json()["credential"]
    conn = sqlite3.connect(rig.core.path("core"))
    try:
        dump = "\n".join(conn.iterdump())
        hashes = {r[0] for r in conn.execute("SELECT credential_hash FROM identity_sessions")}
        refs = {r[0] for r in conn.execute("SELECT session_ref FROM identity_sessions")}
        token_hashes = {r[0] for r in conn.execute("SELECT token_hash FROM identity_login_requests")}
    finally:
        conn.close()
    for secret in (tok, cred, mailed, confirmed, code):
        assert secret not in dump
    assert tokens.digest(cred) in hashes and tokens.digest(confirmed) in hashes
    assert tokens.digest(tok) in token_hashes and tokens.digest(mailed) in token_hashes
    assert not refs & hashes  # the feed's reference is not the stored hash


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
        ("/reader/login/confirm", {"request_id": "x" * 20, "code": "", "client_address": "192.0.2.1"}),
        ("/reader/login/confirm", {"request_id": "x" * 20, "code": "x" * 33, "client_address": "192.0.2.1"}),
        ("/reader/login/confirm", {"request_id": "x" * 20, "code": 5, "client_address": "192.0.2.1"}),
        ("/reader/login/confirm", {"request_id": "x" * 20, "code": "A", "client_address": "192.0.2.1", "x": 1}),
        ("/reader/logout", {"caller": {"user_id": "u"}}),
        ("/reader/logout", {"caller": {"user_id": "u", "session_ref": "s"}, "more": True}),
    ]
    for path, body in bad:
        r = rig.post(path, body)
        assert r.status_code == 422 and r.json() == {"code": "malformed_request", "retryable": False}, (path, body)
    r = rig.client.post("/reader/login/poll", content=b"{not json", headers=rig.auth())
    assert r.status_code == 422


def test_the_service_token_comes_first(rig):
    for path in ("/reader/login/start", "/reader/login/poll", "/reader/login/approve", "/reader/login/confirm",
                 "/reader/logout"):
        r = rig.client.post(path, content=b"{not json")
        assert r.status_code == 401 and r.json() == {"code": "service_unauthorized"}
        r = rig.client.post(path, content=b"{not json", headers=rig.auth("wrong-" + rig.token))
        assert r.status_code == 401
