"""Endpoint discovery, the session exchange (Issue #177, ``contracts/endpoint-discovery/v1``, ``contracts/reader-core/v1``
draft 18): ``issueEndpointGrant`` and ``acceptEndpointGrant``.

A grant is a credential that makes a session, so each rule here has a test that fails when it is broken (the mutants
``x1`` to ``x45`` of ``scripts/mutation.py`` break them one by one). Every refusal code has its own test and, after it, an
accepted control: a grant that is refused for one reason and accepted once that reason is gone shows the refusal was for
that reason. Instances, keys and hosts are made up (the keys from labels, as the contract's fixtures are); the other
instances' grants are signed here with their own labelled keys, independently of the code under test."""
from __future__ import annotations

import json
import logging
import pathlib
import threading
from dataclasses import dataclass

import pytest
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from starlette.testclient import TestClient

from identity_helpers import Clock, ORIGIN, FOREIGN, Recorder, Rig, link_token, run_command
from mecon_core.app import create_app
from mecon_core.config import SignerConfig  # noqa: F401
from mecon_core.federation import api as F
from mecon_core.federation import discovery as D
from mecon_core.identity import api as identity_api
from mecon_core.identity import store
from mecon_core.identity.service import iso as identity_service_iso
from mecon_core.service import Core
from test_federation_discovery import (INSTANCE_ID, T0, WIRE, Env, app_world, pub, priv, raw_pub, unb64u, verify,
                                       wire_world)

GRANT = "/reader/endpoint-discovery/grant"
EXCH = "/reader/endpoint-discovery/exchange"
GRANT_SCHEMA = json.loads((pathlib.Path(__file__).resolve().parents[2]
                           / "contracts/endpoint-discovery/v1/schemas/grant.schema.json").read_text())
HOUR = 3600


@dataclass
class X:
    rig: Rig
    env: Env
    disc: D.Discovery
    clock: Clock
    base: int = 0  # the sessions that exist once the users are signed in

    def now(self) -> int:
        return int(self.clock())

    def user(self, email: str = "alice@example.org") -> tuple[str, dict]:
        """An active account, signed in: (account id, the session the Reader got)."""
        from identity_helpers import active_account
        uid = active_account(self.rig, email)
        session = self.rig.sign_in(email)
        self.base = self.sessions()
        return uid, session

    def end_of(self, session: dict) -> int:
        from datetime import datetime, timezone
        text = self.rig.lookup(session["credential"]).json()["expires_at"]
        return int(datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp())

    def caller(self, session: dict) -> dict:
        c = self.rig.lookup(session["credential"], "read").json()
        return {"user_id": c["user_id"], "session_ref": c["session_ref"]}

    def ask(self, session: dict, audience: str = INSTANCE_ID, **kw):
        return self.rig.post(GRANT, {"caller": self.caller(session), "audience_instance_id": audience}, **kw)

    def grant_for(self, session: dict, audience: str = INSTANCE_ID) -> dict:
        r = self.ask(session, audience)
        assert r.status_code == 200, r.text
        return r.json()["grant"]

    def exchange(self, grant, origin: str | None = ORIGIN, **kw):
        return self.rig.post(EXCH, {"grant": grant, "origin": origin}, **kw)

    def foreign(self, *, iss="inst-lan", key="t-lan", aud=INSTANCE_ID, user, jti=None, exp=None, session_exp=None,
                dep=None, **over) -> dict:
        """A grant another instance of the Deployment signs with its own key (made here, not by the code under test)."""
        doc = {"iss": iss, "aud": aud, "user": user, "jti": jti or f"{iss}-{len(str(user))}-{self.now()}-j",
               "exp": self.now() + 30 if exp is None else exp,
               "session_exp": self.now() + 7 * 86400 if session_exp is None else session_exp,
               "deployment_id": dep or self.env.deployment_id, **over}
        return {**doc, "signature": D.b64u(priv(key).sign(D.jcs(doc)))}

    def sessions(self) -> int:
        with self.rig.core.read() as c:
            return c.execute("SELECT count(*) FROM identity_sessions").fetchone()[0]

    def seen(self) -> list[tuple]:
        with self.rig.core.read() as c:
            return c.execute("SELECT issuer, jti, expires_at FROM identity_grants_seen ORDER BY jti").fetchall()


@pytest.fixture
def x(tmp_path):
    clock = Clock(T0 + 100)
    env, cfg = app_world(tmp_path)
    core = Core(cfg, clock=clock).open()
    root_hex = F.load_root_key(str(env.root_file)).public_key
    core.writers[F.MODULE.file].call(lambda c: F.record_deployment(c, env.deployment_id, raw_pub(priv("t-genesis")).hex(),
                                                                   root_hex, T0), timeout=60)
    mailer = Recorder()
    ident = identity_api.Identity(core, cfg.identity, mailer=mailer, clock=clock, sweep_s=3600)
    token = pathlib.Path(cfg.identity.token_file).read_text().strip()
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident)) as client:
        disc = client.app.state.discovery
        yield X(Rig(core, ident, client, token, clock, mailer), env, disc, clock)
    core.close()


def refused(r, status: int, code: str):
    assert r.status_code == status and r.json() == {"code": code, "retryable": False}, (r.status_code, r.text)
    assert r.headers["cache-control"] == "no-store"
    assert "credential" not in r.text and "expires" not in r.text  # no session in a refusal


# ---- issuing ---------------------------------------------------------------------------------------------------------

def test_a_grant_is_signed_by_this_instance_for_the_caller_and_lives_at_most_60_seconds(x):
    uid, s = x.user()
    r = x.ask(s)
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    g = r.json()["grant"]
    assert set(r.json()) == {"grant"} and set(g) == {"iss", "aud", "user", "jti", "exp", "session_exp", "deployment_id",
                                                     "signature"}
    assert (g["iss"], g["aud"], g["user"], g["deployment_id"]) == (INSTANCE_ID, INSTANCE_ID, uid, x.env.deployment_id)
    assert g["exp"] - x.now() == 60 and 0 < g["exp"] - x.now() <= 60
    verify(pub("t-cloud"), g)  # Ed25519 over the JCS text of the grant without its signature, by the instance key
    assert len(g["signature"]) == 86 and len(unb64u(g["signature"])) == 64
    assert F.grant_shape(g) is g
    assert x.seen() == []  # nothing is stored for a grant: the audience's own record makes it single use


def test_a_grant_names_the_end_of_the_session_it_came_from(x):
    uid, s = x.user()
    with x.rig.core.read() as c:
        end = store.session_end(c, uid, x.caller(s)["session_ref"], x.now())
    assert end == x.now() + store.SESSION_LIFETIME_S
    assert x.grant_for(s)["session_exp"] == end


def test_each_grant_has_its_own_unguessable_jti(x):
    _, s = x.user()
    jtis = {x.grant_for(s)["jti"] for _ in range(60)}
    assert len(jtis) == 60
    assert all(len(unb64u(j)) >= 16 and len(j) <= 128 for j in jtis)  # 128 bits at least, the schema's bound at most
    assert len({j[:4] for j in jtis}) > 20  # not a counter


def test_a_grant_for_another_instance_of_the_deployment_or_this_one_is_issued_and_any_other_audience_is_422_invalid(x):
    _, s = x.user()
    for aud in (INSTANCE_ID, "inst-lan", "inst-other"):
        assert x.ask(s, aud).json()["grant"]["aud"] == aud
    for aud in ("inst-gone", "inst-nobody", "a" * 64):  # revoked, unknown, unknown
        refused(x.ask(s, aud), 422, "invalid")
    assert x.ask(s, "inst-lan").status_code == 200  # control


def test_the_grant_request_is_checked_against_its_schema(x):
    _, s = x.user()
    c = x.caller(s)
    for body in ({"caller": c}, {"audience_instance_id": INSTANCE_ID}, {"caller": c, "audience_instance_id": 1},
                 {"caller": c, "audience_instance_id": ""}, {"caller": c, "audience_instance_id": "a b"},
                 {"caller": c, "audience_instance_id": "a" * 65}, {"caller": c, "audience_instance_id": INSTANCE_ID, "x": 1}):
        r = x.rig.post(GRANT, body)
        assert r.status_code == 422 and r.json() == {"code": "malformed_request", "retryable": False}, body
    assert x.rig.post(GRANT, {"caller": c, "audience_instance_id": INSTANCE_ID}).status_code == 200  # control


def test_the_grant_route_needs_the_service_token_and_a_live_session(x):
    uid, s = x.user()
    body = {"caller": x.caller(s), "audience_instance_id": INSTANCE_ID}
    for headers in ({}, {"Authorization": "Bearer wrong"}):
        r = x.rig.client.post(GRANT, json=body, headers=headers)
        assert r.status_code == 401 and r.json() == {"code": "service_unauthorized"}
    other = {"user_id": body["caller"]["user_id"], "session_ref": "sref_unknown"}
    refused(x.rig.post(GRANT, {**body, "caller": other}), 403, "session_ended")
    x.rig.logout(**body["caller"])
    refused(x.rig.post(GRANT, body), 403, "session_ended")  # an ended session asks for nothing
    _, s2 = x.user("bob@example.org")
    assert x.ask(s2).status_code == 200  # control


def test_an_expired_session_is_refused_a_grant(x):
    _, s = x.user()
    c = x.caller(s)
    x.clock.advance(store.SESSION_LIFETIME_S)
    refused(x.rig.post(GRANT, {"caller": c, "audience_instance_id": INSTANCE_ID}), 403, "session_ended")


def test_no_agent_token_is_given_a_grant(x):
    """A token never makes a browser or native session: the grant route answers a token's reference 404, as for anything it
    may not use (capability ``endpoints.grant`` has no area)."""
    uid, s = x.user("root@example.org")
    from mecon_core.db import connect
    conn = connect(x.rig.core.path("core"))
    try:
        conn.execute("BEGIN IMMEDIATE")
        # an admin account mints an agent token (the module's own function); a plain account has none to mint
        conn.execute("UPDATE identity_accounts SET instance_admin = 1 WHERE account_id = ?", (uid,))
        conn.commit()
    finally:
        conn.close()
    s = x.rig.sign_in("root@example.org")
    cred = s["credential"]
    caller = x.caller(s)
    minted = x.rig.post("/tokens/mint", {"caller": caller, "token": {
        "class": "agent", "label": "t", "binding": {"areas": ["devices", "events"], "access": "write"},
        "expires_in_s": 3600}})
    assert minted.status_code == 201, minted.text
    token_ref = {"user_id": caller["user_id"], "session_ref": minted.json()["token"]["id"]}
    r = x.rig.post(GRANT, {"caller": token_ref, "audience_instance_id": INSTANCE_ID})
    assert r.status_code == 404 and r.json() == {"code": "not_found", "retryable": False}
    assert cred not in r.text
    assert x.rig.post(GRANT, {"caller": caller, "audience_instance_id": INSTANCE_ID}).status_code == 200  # control


# ---- accepting: the order of the checks, one refusal each, then a control -------------------------------------------------

def accepted(r, x_: X, *, end: int | None = None) -> dict:
    assert r.status_code == 200, r.text
    b = r.json()
    assert set(b) == {"session", "expires"} and set(b["session"]) == {"credential", "expires_at"}
    assert r.headers["cache-control"] == "no-store"
    if end is not None:
        assert b["expires"] == end
    return b


def test_a_grant_makes_one_ordinary_session_for_its_user(x):
    uid, s = x.user()
    b = accepted(x.exchange(x.grant_for(s)), x)
    assert b["session"]["credential"] != s["credential"]
    look = x.rig.lookup(b["session"]["credential"], "read")
    assert look.status_code == 200 and look.json()["user_id"] == uid
    assert look.json()["session_ref"] != x.caller(s)["session_ref"]  # its own session, not the one it came from
    assert look.json()["exchanged"] is True
    assert look.json()["expires_at"] == identity_service_iso(b["expires"])
    # the session works like any other: it asks for devices, and signing it out ends it
    c = {"user_id": look.json()["user_id"], "session_ref": look.json()["session_ref"]}
    assert x.rig.post("/reader/devices/list", {"caller": c, "limit": 10}).status_code == 200
    assert x.rig.logout(**c).status_code == 204
    assert x.rig.lookup(b["session"]["credential"]).json()["reason"] == "revoked"
    assert x.rig.lookup(s["credential"]).status_code == 200  # the source session is untouched


def test_an_ordinary_sign_in_is_not_marked_exchanged(x):
    _, s = x.user()
    assert "exchanged" not in x.rig.lookup(s["credential"], "read").json()


def test_a_grant_from_another_instance_of_the_deployment_is_accepted(x):
    uid, _ = x.user()
    assert accepted(x.exchange(x.foreign(user=uid)), x)


def test_foreign_deployment_is_refused_whatever_else_holds(x):
    uid, _ = x.user()
    other = D.deployment_id_of_genesis(raw_pub(priv("another-genesis")))
    n = x.sessions()
    refused(x.exchange(x.foreign(user=uid, dep=other)), 403, "foreign_deployment")
    assert x.sessions() == n and x.seen() == []
    assert accepted(x.exchange(x.foreign(user=uid)), x)  # control


def test_a_foreign_deployment_is_refused_before_the_signature_is_looked_at(x):
    uid, _ = x.user()
    other = D.deployment_id_of_genesis(raw_pub(priv("another-genesis")))
    g = {**x.foreign(user=uid, dep=other), "signature": "A" * 86}  # a bad signature too: the deployment is first
    refused(x.exchange(g), 403, "foreign_deployment")


def test_unknown_issuer_is_refused_and_so_is_a_revoked_one(x):
    uid, _ = x.user()
    refused(x.exchange(x.foreign(user=uid, iss="inst-nobody", key="t-nobody")), 403, "unknown_issuer")
    # revoked in the catalogue, whose own key could sign: still no instance of the catalogue
    refused(x.exchange(x.foreign(user=uid, iss="inst-gone", key="t-gone")), 403, "unknown_issuer")
    assert x.sessions() == x.base  # the sign-in's only
    assert accepted(x.exchange(x.foreign(user=uid, iss="inst-other", key="t-other")), x)  # control


def test_a_bad_signature_is_refused_for_each_way_it_can_be_bad(x):
    uid, _ = x.user()
    good = x.foreign(user=uid, jti="sig-1")
    tampered = [{**good, "user": "someone-else"}, {**good, "exp": good["exp"] + 1}, {**good, "session_exp": good["session_exp"] + 1},
                {**good, "jti": "sig-2"}, {**good, "aud": "inst-lan"},
                x.foreign(user=uid, jti="sig-3", key="t-other"),  # signed by another instance's key
                {**good, "signature": D.b64u(bytes(64))},
                {**good, "signature": good["signature"][:-1] + ("A" if good["signature"][-1] != "A" else "B")},
                {**good, "signature": good["signature"][:-2] + ("AB" if good["signature"][-2:] != "AB" else "BB")}]  # non-canonical final characters
    for g in tampered:
        r = x.exchange(g)
        assert r.status_code == 403 and r.json()["code"] in ("bad_signature", "wrong_audience"), g
    refused(x.exchange(tampered[0]), 403, "bad_signature")
    refused(x.exchange(tampered[5]), 403, "bad_signature")
    refused(x.exchange(tampered[6]), 403, "bad_signature")
    assert x.sessions() == x.base and x.seen() == []
    assert accepted(x.exchange(good), x)  # control


def test_a_signature_by_the_issuers_catalogue_key_is_what_counts_not_the_instance_it_names(x):
    uid, _ = x.user()
    g = x.foreign(user=uid, iss="inst-lan", key="t-other")  # inst-other's key under inst-lan's name
    refused(x.exchange(g), 403, "bad_signature")
    refused(x.exchange(x.foreign(user=uid, iss="inst-lan", key="t-cloud")), 403, "bad_signature")  # even this instance's


def test_wrong_audience_is_refused(x):
    uid, _ = x.user()
    refused(x.exchange(x.foreign(user=uid, aud="inst-lan")), 403, "wrong_audience")
    refused(x.exchange(x.foreign(user=uid, aud="inst-other")), 403, "wrong_audience")
    assert x.seen() == [] and x.sessions() == x.base
    assert accepted(x.exchange(x.foreign(user=uid)), x)  # control


def test_a_grant_made_for_another_instance_is_not_accepted_by_this_one(x):
    _, s = x.user()
    g = x.grant_for(s, "inst-lan")
    refused(x.exchange(g), 403, "wrong_audience")


def test_grant_expired_is_refused_after_the_skew_and_accepted_inside_it(x):
    uid, _ = x.user()
    g = x.foreign(user=uid, jti="late-1", exp=x.now() + 10)
    x.clock.advance(10 + D.GRANT_SKEW_S)  # exactly exp + skew: still inside
    assert accepted(x.exchange(g), x)
    g2 = x.foreign(user=uid, jti="late-2", exp=x.now() + 10)
    x.clock.advance(10 + D.GRANT_SKEW_S + 1)  # one second past exp + skew
    refused(x.exchange(g2), 403, "grant_expired")
    assert x.seen() == [("inst-lan", "late-1", g["exp"] + D.GRANT_SKEW_S)]  # the refused one is not recorded
    assert accepted(x.exchange(x.foreign(user=uid, jti="late-3")), x)  # control


def test_the_skew_is_five_seconds_at_most(x):
    assert D.GRANT_SKEW_S == 5 and D.GRANT_TTL_S == 60 and D.EXCHANGED_MAX_S == 12 * HOUR and D.STALE_AFTER_S == HOUR


def test_a_grant_that_outlives_the_sixty_seconds_is_refused_whoever_signed_it(x):
    uid, _ = x.user()
    refused(x.exchange(x.foreign(user=uid, jti="long-1", exp=x.now() + 60 + D.GRANT_SKEW_S + 1)), 403, "grant_expired")
    assert accepted(x.exchange(x.foreign(user=uid, jti="long-2", exp=x.now() + 60 + D.GRANT_SKEW_S)), x)  # at the bound


def test_a_grant_whose_source_session_has_ended_is_refused(x):
    uid, _ = x.user()
    refused(x.exchange(x.foreign(user=uid, jti="gone-1", session_exp=x.now())), 403, "grant_expired")
    refused(x.exchange(x.foreign(user=uid, jti="gone-2", session_exp=x.now() - 5)), 403, "grant_expired")
    assert accepted(x.exchange(x.foreign(user=uid, jti="gone-3", session_exp=x.now() + 1)), x)  # control


def test_grant_replayed_a_grant_is_accepted_once(x):
    _, s = x.user()
    g = x.grant_for(s)
    b = accepted(x.exchange(g), x)
    n = x.sessions()
    for _ in range(3):
        refused(x.exchange(g), 409, "grant_replayed")
    assert x.sessions() == n and x.rig.lookup(b["session"]["credential"]).status_code == 200
    assert accepted(x.exchange(x.grant_for(s)), x)  # control: another grant is another session
    assert len(x.seen()) == 2


def test_the_replay_record_is_per_issuer_and_survives_a_restart_of_the_service(x, tmp_path):
    uid, _ = x.user()
    a = x.foreign(user=uid, jti="same", iss="inst-lan", key="t-lan")
    b = x.foreign(user=uid, jti="same", iss="inst-other", key="t-other")
    assert accepted(x.exchange(a), x) and accepted(x.exchange(b), x)  # the same jti from two issuers is two grants
    refused(x.exchange(a), 409, "grant_replayed")
    refused(x.exchange(b), 409, "grant_replayed")
    # a new service over the same files (a restart): the record is in the database, not in memory
    ident2 = identity_api.Identity(x.rig.core, x.rig.identity.cfg, clock=x.clock, sweep_s=3600)
    with TestClient(create_app(x.rig.core, close_on_shutdown=False, identity=ident2, discovery=x.disc)) as c2:
        r = c2.post(EXCH, json={"grant": a, "origin": ORIGIN}, headers=x.rig.auth())
        refused(r, 409, "grant_replayed")


def test_two_presentations_at_once_make_one_session(x):
    _, s = x.user()
    g = x.grant_for(s)
    out = []

    def go():
        out.append(x.exchange(g).status_code)
    threads = [threading.Thread(target=go) for _ in range(6)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert sorted(out) == [200] + [409] * 5, out
    assert len(x.seen()) == 1


def test_the_replay_record_is_kept_until_the_grant_can_no_longer_be_accepted_and_then_swept(x):
    uid, _ = x.user()
    g = x.foreign(user=uid, jti="keep-1", exp=x.now() + 10)
    assert accepted(x.exchange(g), x)
    last = g["exp"] + D.GRANT_SKEW_S
    x.clock.t = last  # the last second the grant could be accepted
    import asyncio
    asyncio.run(x.rig.identity.sweep())
    assert [j for _, j, _ in x.seen()] == ["keep-1"]
    refused(x.exchange(g), 409, "grant_replayed")
    x.clock.t = last + 1
    asyncio.run(x.rig.identity.sweep())
    assert x.seen() == []  # it could not be accepted now anyway: expired
    refused(x.exchange(g), 403, "grant_expired")


def test_user_not_authorized_for_an_unknown_user_a_disabled_one_and_an_invited_one(x):
    uid, s = x.user()
    refused(x.exchange(x.foreign(user="acc_nobody", jti="u-1")), 403, "user_not_authorized")
    g = x.grant_for(s)
    run_command(x.rig, "disable", uid)
    refused(x.exchange(g), 403, "user_not_authorized")  # a user disabled after the grant was made
    assert x.seen() == [] and x.sessions() == x.base  # nothing recorded: a refused grant leaves nothing behind
    out = run_command(x.rig, "invite", "carol@example.org", None, False, mailer=None)
    invited = out.message.split()[1]
    refused(x.exchange(x.foreign(user=invited, jti="u-2")), 403, "user_not_authorized")  # not active yet
    uid2, _ = x.user("bob@example.org")
    assert accepted(x.exchange(x.foreign(user=uid2, jti="u-3")), x)  # control


def test_a_disabled_user_has_no_exchanged_session_left(x):
    uid, s = x.user()
    b = accepted(x.exchange(x.grant_for(s)), x)
    run_command(x.rig, "disable", uid)
    assert x.rig.lookup(b["session"]["credential"]).json()["reason"] == "revoked"


def test_the_order_of_the_checks_is_the_contracts(x):
    """Each later fault is hidden behind the earlier one: replay before user, user before stale, and so on."""
    uid, _ = x.user()
    both = x.foreign(user=uid, jti="ord-1", dep=D.deployment_id_of_genesis(raw_pub(priv("g2"))), aud="inst-lan",
                     exp=x.now() - 100)
    refused(x.exchange(both), 403, "foreign_deployment")
    refused(x.exchange(x.foreign(user=uid, jti="ord-2", iss="inst-nobody", key="t-nobody", aud="inst-lan")), 403, "unknown_issuer")
    refused(x.exchange({**x.foreign(user=uid, jti="ord-3", aud="inst-lan", exp=x.now() - 100), "user": "other"}), 403, "bad_signature")
    refused(x.exchange(x.foreign(user=uid, jti="ord-4", aud="inst-lan", exp=x.now() - 100)), 403, "wrong_audience")
    refused(x.exchange(x.foreign(user="acc_nobody", jti="ord-5", exp=x.now() - 100)), 403, "grant_expired")
    ok = x.foreign(user=uid, jti="ord-6")
    assert accepted(x.exchange(ok), x)
    x.disc.convergence = lambda: None  # stale, with peers
    refused(x.exchange(ok), 409, "grant_replayed")  # replayed before stale
    refused(x.exchange(x.foreign(user="acc_nobody", jti="ord-7")), 403, "user_not_authorized")  # user before stale
    refused(x.exchange(x.foreign(user=uid, jti="ord-8")), 403, "authorization_stale")


def test_the_request_is_checked_against_its_schema_and_the_origin_before_the_grant(x):
    uid, _ = x.user()
    g = x.foreign(user=uid)
    for body in ({}, {"grant": g}, {"origin": ORIGIN}, {"grant": g, "origin": ORIGIN, "x": 1},
                 {"grant": {**g, "extra": 1}, "origin": ORIGIN}, {"grant": {k: v for k, v in g.items() if k != "jti"}, "origin": ORIGIN},
                 {"grant": {**g, "exp": "1"}, "origin": ORIGIN}, {"grant": {**g, "exp": True}, "origin": ORIGIN},
                 {"grant": {**g, "exp": 1.5}, "origin": ORIGIN}, {"grant": {**g, "signature": "A" * 85}, "origin": ORIGIN},
                 {"grant": {**g, "jti": ""}, "origin": ORIGIN}, {"grant": {**g, "jti": "j" * 129}, "origin": ORIGIN},
                 {"grant": {**g, "user": "u" * 129}, "origin": ORIGIN}, {"grant": {**g, "iss": "a b"}, "origin": ORIGIN},
                 {"grant": {**g, "deployment_id": "dep_x"}, "origin": ORIGIN}, {"grant": "g", "origin": ORIGIN},
                 {"grant": g, "origin": 5}, {"grant": g, "origin": "o" * 2049}, [g]):
        r = x.rig.post(EXCH, body)
        assert r.status_code == 422 and r.json() == {"code": "malformed_request", "retryable": False}, body
    assert x.rig.client.post(EXCH, content=b"{nope", headers=x.rig.auth()).status_code == 422
    assert x.sessions() == x.base and x.seen() == []
    assert accepted(x.exchange(g), x)  # control


def test_the_exchange_needs_the_service_token(x):
    uid, _ = x.user()
    g = x.foreign(user=uid)
    for headers in ({}, {"Authorization": "Bearer wrong"}, {"Authorization": x.rig.token}):
        r = x.rig.client.post(EXCH, json={"grant": g, "origin": ORIGIN}, headers=headers)
        assert r.status_code == 401 and r.json() == {"code": "service_unauthorized"}
    assert x.sessions() == x.base and x.seen() == []


def test_the_origin_must_be_on_the_allow_list_and_a_refused_origin_uses_nothing_up(x):
    uid, _ = x.user()
    g = x.foreign(user=uid)
    for origin in (None, FOREIGN, "http://reader.example.org", "https://reader.example.org:8443", "",
                   ORIGIN + "/x", "null", "https://READER.example.org"):
        refused(x.exchange(g, origin), 403, "origin_rejected")
    assert x.seen() == [] and x.sessions() == x.base
    assert accepted(x.exchange(g, ORIGIN + "/"), x)  # one trailing slash is dropped, as for a login; the grant is intact


def test_sec_fetch_site_never_stands_in_for_the_origin(x):
    uid, _ = x.user()
    g = x.foreign(user=uid)
    r = x.rig.post(EXCH, {"grant": g, "origin": FOREIGN}, headers={"Sec-Fetch-Site": "same-origin"})
    refused(r, 403, "origin_rejected")


def test_the_origin_check_comes_before_the_grants_own(x):
    uid, _ = x.user()
    g = x.foreign(user=uid, dep=D.deployment_id_of_genesis(raw_pub(priv("g2"))))
    refused(x.exchange(g, FOREIGN), 403, "origin_rejected")
    refused(x.exchange(g), 403, "foreign_deployment")


# ---- the end of an exchanged session --------------------------------------------------------------------------------------

def test_an_exchanged_session_ends_at_the_end_of_the_session_it_came_from(x):
    uid, _ = x.user()
    end = x.now() + 100
    b = accepted(x.exchange(x.foreign(user=uid, session_exp=end)), x, end=end)
    assert x.rig.lookup(b["session"]["credential"]).status_code == 200
    x.clock.t = end
    assert x.rig.lookup(b["session"]["credential"]).json()["reason"] == "expired"


def test_an_exchanged_session_ends_after_twelve_hours_at_the_latest(x):
    uid, _ = x.user()
    b = accepted(x.exchange(x.foreign(user=uid, jti="cap-1", session_exp=x.now() + 30 * 86400)), x,
                 end=x.now() + 12 * HOUR)
    b2 = accepted(x.exchange(x.foreign(user=uid, jti="cap-2", session_exp=x.now() + 12 * HOUR + 1)), x,
                  end=x.now() + 12 * HOUR)
    b3 = accepted(x.exchange(x.foreign(user=uid, jti="cap-3", session_exp=x.now() + 12 * HOUR)), x, end=x.now() + 12 * HOUR)
    b4 = accepted(x.exchange(x.foreign(user=uid, jti="cap-4", session_exp=x.now() + 12 * HOUR - 1)), x,
                  end=x.now() + 12 * HOUR - 1)
    x.clock.advance(12 * HOUR)
    assert x.rig.lookup(b["session"]["credential"]).json()["reason"] == "expired"
    assert x.rig.lookup(b4["session"]["credential"]).json()["reason"] == "expired"


def test_a_chain_of_exchanges_never_outlives_the_sign_in_it_started_from(x):
    uid, s = x.user()
    first_end = x.end_of(s)  # a 30 day sign-in
    sess, end_prev = s, None
    t0 = x.now()
    ends = []
    for hop in range(1, 4):
        b = accepted(x.exchange(x.grant_for(sess)), x)
        ends.append(b["expires"])
        sess = b["session"]
        x.clock.advance(5 * HOUR)  # inside the 12 hours of the session just made: it can still ask
    # the first hop ends 12 hours after its exchange (the sign-in is 30 days off, so not the limit yet)
    assert ends[0] == t0 + 12 * HOUR
    # the next hops, made at +5h and +10h from a session that ends at +12h, end there too: not at +17h and +22h
    assert ends == [ends[0]] * 3
    assert max(ends) <= first_end


def test_a_chain_started_from_a_short_sign_in_ends_with_it(x):
    """The first session ends in 3 hours; every session got by exchange from it, however late, ends there too."""
    uid, s = x.user()
    x.rig.core.writers["core"].call(lambda c: c.execute("UPDATE identity_sessions SET expires_at = ?", (x.now() + 3 * HOUR,)),
                                    timeout=30)
    end = x.now() + 3 * HOUR
    b = accepted(x.exchange(x.grant_for(s)), x, end=end)
    x.clock.advance(HOUR)
    c = accepted(x.exchange(x.grant_for(b["session"])), x, end=end)
    x.clock.advance(HOUR)
    d = accepted(x.exchange(x.grant_for(c["session"])), x, end=end)
    x.clock.advance(HOUR)  # the sign-in has ended: nothing in the chain is live, and none can ask
    for cred in (s["credential"], b["session"]["credential"], c["session"]["credential"], d["session"]["credential"]):
        assert x.rig.lookup(cred).json()["reason"] == "expired"


def test_a_session_made_by_exchange_gives_grants_that_end_with_it(x):
    uid, s = x.user()
    b = accepted(x.exchange(x.grant_for(s)), x)
    g = x.grant_for(b["session"])
    assert g["session_exp"] == b["expires"] == x.end_of(b["session"]) and g["session_exp"] < x.end_of(s)


# ---- stale authorization --------------------------------------------------------------------------------------------------

def test_stale_means_peers_a_source_and_no_convergence_for_over_an_hour(x):
    d, now = x.disc, x.now()
    assert d.has_peers and d.convergence is None and d.stale(now) is False  # no source wired: never stale
    d.convergence = lambda: now - HOUR
    assert d.stale(now) is False  # an hour exactly is not more than an hour
    d.convergence = lambda: now - HOUR - 1
    assert d.stale(now) is True
    d.convergence = lambda: None
    assert d.stale(now) is True  # never converged, with peers
    d.convergence = lambda: now
    assert d.stale(now) is False


def test_an_instance_with_no_peers_is_never_stale(tmp_path):
    env = Env(tmp_path)
    env.spec["endpoints"] = [e for e in env.spec["endpoints"] if e["instance_id"] == INSTANCE_ID]
    disc = env.load()
    assert disc.has_peers is False
    disc.convergence = lambda: None
    assert disc.stale(T0 + 10**9) is False
    g = disc.issue_grant("u1", INSTANCE_ID, T0 + 1000, T0)
    assert g["aud"] == INSTANCE_ID  # still issues


def test_a_stale_instance_issues_no_grant_and_accepts_none_and_a_fresh_one_does_both(x):
    uid, s = x.user()
    g = x.grant_for(s)
    x.disc.convergence = lambda: x.now() - HOUR - 1
    refused(x.ask(s), 403, "authorization_stale")
    refused(x.exchange(g), 403, "authorization_stale")
    assert x.seen() == [] and x.sessions() == x.base
    x.disc.convergence = lambda: x.now() - HOUR
    assert x.ask(s).status_code == 200 and accepted(x.exchange(g), x)  # control: converged within the hour


def test_a_write_on_an_exchanged_session_is_denied_while_stale_and_nothing_else_is(x):
    uid, s = x.user()
    b = accepted(x.exchange(x.grant_for(s)), x)
    ex = b["session"]["credential"]
    csrf = x.rig.lookup(ex, "session").json()["csrf_token"]
    csrf_s = x.rig.lookup(s["credential"], "session").json()["csrf_token"]
    assert x.rig.lookup(ex, "write", csrf=csrf).status_code == 200  # not stale: a write is allowed
    x.disc.convergence = lambda: None
    denied = x.rig.lookup(ex, "write", csrf=csrf)
    assert denied.status_code == 403 and denied.json() == {"reason": "authorization_stale", "retryable": False}
    for purpose in ("read", "stream", "session"):  # reads, the stream and the session are not refused
        assert x.rig.lookup(ex, purpose).status_code == 200, purpose
    assert x.rig.lookup(s["credential"], "write", csrf=csrf_s).status_code == 200  # the instance's own sign-in
    # the checks before it still come first: a wrong CSRF token and a foreign Origin are their own refusals
    assert x.rig.lookup(ex, "write", csrf="wrong" * 4).json()["reason"] == "csrf_failed"
    assert x.rig.lookup(ex, "write", csrf=csrf, origin=FOREIGN, sec_fetch_site="cross-site").json()["reason"] \
        == "origin_rejected"
    x.disc.convergence = lambda: x.now()
    assert x.rig.lookup(ex, "write", csrf=csrf).status_code == 200


def test_a_core_without_discovery_marks_no_exchange_and_denies_nothing(tmp_path):
    clock = Clock()
    from helpers import make_cfg
    from identity_helpers import identity_cfg
    core = Core(make_cfg(tmp_path), clock=clock).open()
    ident = identity_api.Identity(core, identity_cfg(tmp_path), clock=clock, sweep_s=3600)
    assert ident.stale_check is None
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident)) as client:
        assert ident.stale_check is None
    core.close()


def test_the_lookup_marks_an_exchanged_session_in_a_cached_core_free_way(x):
    uid, s = x.user()
    b = accepted(x.exchange(x.grant_for(s)), x)
    c = x.rig.lookup(b["session"]["credential"], "session").json()
    assert c["exchanged"] is True and "csrf_token" in c


# ---- logs, config, wire ---------------------------------------------------------------------------------------------------

def test_nothing_of_a_grant_or_a_session_is_logged(x, caplog):
    uid, s = x.user()
    caplog.set_level(logging.DEBUG)
    g = x.grant_for(s)
    b = accepted(x.exchange(g), x)
    refused(x.exchange(g), 409, "grant_replayed")
    refused(x.exchange({**g, "jti": "tamper"}), 403, "bad_signature")
    refused(x.exchange(g, FOREIGN), 403, "origin_rejected")
    x.disc.convergence = lambda: None
    refused(x.ask(s), 403, "authorization_stale")
    text = caplog.text + "".join(r.getMessage() for r in caplog.records)
    for secret in (g["jti"], g["signature"], b["session"]["credential"], s["credential"], x.caller(s)["session_ref"]):
        assert secret not in text
    assert "grant" not in text.lower().replace("endpoint-discovery/grant", "") or "jti" not in text


def test_the_two_routes_answer_404_without_discovery_after_the_checks_the_transport_owes(tmp_path):
    from helpers import make_cfg
    from identity_helpers import identity_cfg
    clock = Clock()
    core = Core(make_cfg(tmp_path), clock=clock).open()
    mailer = Recorder()
    ident = identity_api.Identity(core, identity_cfg(tmp_path), clock=clock, sweep_s=3600, mailer=mailer)
    token = pathlib.Path(ident.cfg.token_file).read_text().strip()
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident)) as client:
        rig = Rig(core, ident, client, token, clock, mailer)
        from identity_helpers import active_account
        active_account(rig, "alice@example.org")
        s = rig.sign_in("alice@example.org")
        c = rig.lookup(s["credential"]).json()
        caller = {"user_id": c["user_id"], "session_ref": c["session_ref"]}
        g = {"iss": "a", "aud": "b", "user": "u", "jti": "j", "exp": 1, "session_exp": 2,
             "deployment_id": "dep_" + "0" * 32, "signature": "A" * 86}
        for headers in ({}, {"Authorization": "Bearer wrong"}):
            assert client.post(GRANT, json={"caller": caller, "audience_instance_id": "x"}, headers=headers).status_code == 401
            assert client.post(EXCH, json={"grant": g, "origin": ORIGIN}, headers=headers).status_code == 401
        r = rig.post(GRANT, {"caller": caller, "audience_instance_id": "x"})
        assert r.status_code == 404 and r.json() == {"code": "not_found", "retryable": False}
        r = rig.post(EXCH, {"grant": g, "origin": ORIGIN})
        assert r.status_code == 404 and r.json() == {"code": "not_found", "retryable": False}
        assert rig.post(EXCH, {"grant": g}).status_code == 422  # the schema first
        refused(rig.post(GRANT, {"caller": {"user_id": c["user_id"], "session_ref": "sref_nope"},
                                 "audience_instance_id": "x"}), 403, "session_ended")
    core.close()


def test_the_wire_vectors_of_the_contract_verify_and_are_refused_in_the_right_order(tmp_path):
    disc = wire_world(tmp_path)
    w06 = next(v for v in WIRE["vectors"] if v["id"] == "w-06")["document"]
    assert disc.deployment_id == w06["deployment_id"] and w06["aud"] == disc.instance_id
    F.grant_shape(w06)
    disc.check_grant(w06, w06["exp"] - 30)  # w-06 as the Deployment's other instance signed it: accepted
    with pytest.raises(D.GrantRefused) as e:
        disc.check_grant(w06, w06["exp"] + D.GRANT_SKEW_S + 1)
    assert e.value.code == "grant_expired"
    with pytest.raises(D.GrantRefused) as e:
        disc.check_grant({**w06, "user": "u2"}, w06["exp"] - 30)
    assert e.value.code == "bad_signature"
    schema = GRANT_SCHEMA["$defs"]["grant"]
    assert set(schema["required"]) == set(w06) and schema["additionalProperties"] is False
    ans = GRANT_SCHEMA["$defs"]["exchange_answer"]
    assert ans["required"] == ["expires"]
    w08 = next(v for v in WIRE["vectors"] if v["id"] == "w-08")
    assert w08["request"]["body"] == {"audience_instance_id": "C1"}
    w09 = next(v for v in WIRE["vectors"] if v["id"] == "w-09")
    assert w09["request"]["body"] == {"grant": w06} and w09["answer"]["body"] == {"expires": 1800043200}


def test_the_grant_shape_is_the_schemas(x):
    uid, s = x.user()
    g = x.grant_for(s)
    props = GRANT_SCHEMA["$defs"]["grant"]["properties"]
    import re
    for k in ("iss", "aud", "deployment_id", "signature"):
        assert re.search(props[k]["pattern"], g[k]), k
    assert 1 <= len(g["user"]) <= props["user"]["maxLength"] and 1 <= len(g["jti"]) <= props["jti"]["maxLength"]
    for bad in ({**g, "exp": True}, {**g, "exp": 1.0}, {**g, "x": 1}, {k: v for k, v in g.items() if k != "aud"},
                {**g, "iss": ""}, {**g, "user": ""}):
        with pytest.raises(ValueError):
            F.grant_shape(bad)
