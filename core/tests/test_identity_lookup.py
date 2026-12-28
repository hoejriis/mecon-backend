"""Session lookup (contracts/session-lookup/v1): the order of checks, every Denied reason, the Origin rule and the
CSRF token on writes, the service token compared in constant time, and the revocation feed."""
import asyncio
import hmac
import json

import pytest

from identity_helpers import FOREIGN, ORIGIN, active_account, link_token, rig, run_command  # noqa: F401
from mecon_core.errors import CoreUnavailable
from mecon_core.identity import store, tokens

CALLER_KEYS = {"user_id", "session_ref", "role", "break_glass", "display_name", "capabilities", "expires_at"}


def signed_in(rig, email="alice@example.org", admin=False):
    active_account(rig, email, admin=admin)
    return rig.sign_in(email)["credential"]


def test_a_live_session_gives_exactly_the_callers_fields(rig):
    cred = signed_in(rig)
    for purpose in ("read", "stream"):
        r = rig.lookup(cred, purpose)
        assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
        c = r.json()
        assert set(c) == CALLER_KEYS
        assert c["role"] == "user" and c["break_glass"] is False and c["display_name"] == "alice@example.org"
        assert c["user_id"].startswith("acc_") and c["session_ref"].startswith("sref_")
        assert c["session_ref"] != cred and cred not in json.dumps(c)
        assert c["capabilities"] == {**{a: "unavailable" for a in ("messaging", "send", "observations", "fleet",
                                                                    "admin")},
                                     "devices": "available", "events": "available", "push_native": "available"}
    s = rig.lookup(cred, "session").json()
    assert set(s) == CALLER_KEYS | {"csrf_token"} and len(s["csrf_token"]) >= 16


def test_an_instance_admin_has_role_instance_admin(rig):
    cred = signed_in(rig, "root@example.org", admin=True)
    assert rig.lookup(cred).json()["role"] == "instance_admin"


def test_an_unknown_credential_is_denied_unknown(rig):
    r = rig.lookup("never-issued-credential")
    assert r.status_code == 403 and r.json() == {"reason": "unknown", "retryable": False}


def test_an_expired_session_is_denied_expired(rig):
    cred = signed_in(rig)
    rig.clock.advance(store.SESSION_LIFETIME_S)
    assert rig.lookup(cred).json() == {"reason": "expired", "retryable": False}
    asyncio.run(rig.identity.sweep())  # the sweep ends it as expired, and says so on the feed
    assert rig.lookup(cred).json() == {"reason": "expired", "retryable": False}
    with rig.core.read() as conn:
        # two sessions: the invitation's and the magic link's
        assert [r[2] for r in store.revocations_after(conn, 0)] == ["expired", "expired"]


def test_a_revoked_session_is_denied_revoked(rig):
    cred = signed_in(rig)
    who = rig.lookup(cred).json()
    rig.logout(who["user_id"], who["session_ref"])
    assert rig.lookup(cred).json() == {"reason": "revoked", "retryable": False}
    rig.clock.advance(store.SESSION_LIFETIME_S)
    assert rig.lookup(cred).json()["reason"] == "revoked"  # ended first: stays revoked


def test_disabling_an_account_revokes_its_sessions(rig):
    cred = signed_in(rig)
    run_command(rig, "disable", "alice@example.org")
    assert rig.lookup(cred).json() == {"reason": "revoked", "retryable": False}


def test_a_live_session_of_an_account_no_longer_active_is_denied_revoked(rig):
    # Disabling ends the sessions in the same transaction; the lookup still refuses a session whose account is not
    # active on its own, so a state change made any other way cannot leave a session that works.
    # (The trigger is dropped here so the lookup's own check is what is tested.)
    cred = signed_in(rig)
    for state in ("invited", "disabled"):
        rig.core.writers["core"].call(lambda c, st=state: (
            c.execute("DROP TRIGGER IF EXISTS identity_accounts_end_sessions"),
            c.execute("UPDATE identity_accounts SET state = ?", (st,))))
        with rig.core.read() as conn:
            assert conn.execute("SELECT COUNT(*) FROM identity_sessions WHERE ended_at IS NULL").fetchone()[0] == 2
        assert rig.lookup(cred).json() == {"reason": "revoked", "retryable": False}


@pytest.mark.parametrize("change", ["UPDATE identity_accounts SET instance_admin = 1, updated_at = updated_at + 1",
                                    "UPDATE identity_accounts SET state = 'invited', updated_at = updated_at + 1"])
def test_a_change_of_admin_flag_or_state_ends_every_session_and_announces_it(rig, change):
    cred = signed_in(rig)
    other = signed_in(rig, "bob@example.org")
    with rig.core.read() as conn:
        before = conn.execute("SELECT count(*) FROM identity_revocations").fetchone()[0]
    rig.core.writers["core"].call(lambda c: c.execute(change + " WHERE address = 'alice@example.org'"))
    assert rig.lookup(cred).json() == {"reason": "revoked", "retryable": False}
    assert rig.lookup(other).status_code == 200
    with rig.core.read() as conn:
        assert conn.execute("SELECT count(*) FROM identity_revocations").fetchone()[0] == before + 2
    # A change that touches neither (a display name) ends nothing.
    rig.core.writers["core"].call(lambda c: c.execute("UPDATE identity_accounts SET display_name = 'B' "
                                                      "WHERE address = 'bob@example.org'"))
    assert rig.lookup(other).status_code == 200


def write(rig, cred, **kw):
    csrf = kw.pop("csrf", "__derive__")
    if csrf == "__derive__":
        csrf = rig.lookup(cred, "session").json()["csrf_token"]
    return rig.lookup(cred, "write", csrf=csrf, **kw)


def test_a_write_needs_the_sessions_csrf_token(rig):
    cred = signed_in(rig)
    assert write(rig, cred).status_code == 200
    r = write(rig, cred, csrf=None)
    assert r.status_code == 403 and r.json() == {"reason": "csrf_failed", "retryable": False}
    good = rig.lookup(cred, "session").json()["csrf_token"]
    assert write(rig, cred, csrf=("x" if good[0] != "x" else "y") + good[1:]).json()["reason"] == "csrf_failed"
    other = signed_in(rig, "bob@example.org")
    assert write(rig, cred, csrf=rig.lookup(other, "session").json()["csrf_token"]).json()["reason"] == "csrf_failed"


def test_the_csrf_token_is_derived_not_stored_and_absent_off_session(rig):
    cred = signed_in(rig)
    c = rig.lookup(cred, "session").json()
    with open(rig.identity.cfg.hmac_key_file, "rb") as f:
        key = tokens.derive_keys(f.read())[0]
    with rig.core.read() as conn:
        session_id = conn.execute("SELECT session_id FROM identity_sessions WHERE session_ref = ?",
                                  (c["session_ref"],)).fetchone()[0]
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert c["csrf_token"] == tokens.csrf_for(key, session_id)
    assert "identity_keys" not in tables  # the key is in its file, never in the database
    assert "csrf_token" not in rig.lookup(cred, "write", csrf=c["csrf_token"]).json()


@pytest.mark.parametrize("origin, site, ok", [
    (ORIGIN, None, True), (ORIGIN + "/", None, True), (ORIGIN + "//", None, False),
    (None, "same-origin", True), (FOREIGN, "same-origin", True),
    (FOREIGN, "cross-site", False), (None, "cross-site", False), (None, None, False), (FOREIGN, None, False),
])
def test_the_origin_rule_on_writes(rig, origin, site, ok):
    cred = signed_in(rig)
    r = write(rig, cred, origin=origin, sec_fetch_site=site)
    assert (r.status_code == 200) == ok
    if not ok:
        assert r.json() == {"reason": "origin_rejected", "retryable": False}


def test_the_origin_is_checked_before_the_csrf_token_and_only_on_writes(rig):
    cred = signed_in(rig)
    assert write(rig, cred, csrf=None, origin=FOREIGN, sec_fetch_site="cross-site").json()["reason"] == \
        "origin_rejected"
    for purpose in ("read", "stream", "session"):
        assert rig.lookup(cred, purpose, origin=FOREIGN, sec_fetch_site="cross-site").status_code == 200


def test_the_session_is_judged_before_the_origin(rig):
    r = rig.lookup("never-issued", "write", origin=FOREIGN, sec_fetch_site="cross-site")
    assert r.json()["reason"] == "unknown"


def test_the_order_token_then_body_then_availability(rig, monkeypatch):
    r = rig.client.post("/lookup", content=b"{broken")
    assert r.status_code == 401 and r.json() == {"code": "service_unauthorized"}
    r = rig.client.post("/lookup", content=b"{broken", headers=rig.auth())
    assert r.status_code == 422 and r.json() == {"code": "malformed_request"}
    for bad in ({"credential": "", "purpose": "read", "origin": None, "sec_fetch_site": None},
                {"credential": "c", "purpose": "admin", "origin": None, "sec_fetch_site": None},
                {"credential": "c", "purpose": "read", "origin": None},
                {"credential": "c", "purpose": "read", "origin": None, "sec_fetch_site": None, "x": 1},
                {"credential": "c" * 4097, "purpose": "read", "origin": None, "sec_fetch_site": None}):
        r = rig.post("/lookup", bad)
        assert r.status_code == 422 and r.json() == {"code": "malformed_request"}, bad

    def down(self, fn):
        raise CoreUnavailable("test: the core cannot answer")
    monkeypatch.setattr(type(rig.identity), "_read", down)
    r = rig.post("/lookup", {"credential": "c", "purpose": "read", "origin": None, "sec_fetch_site": None})
    assert r.status_code == 503 and r.json() == {"reason": "core_unavailable", "retryable": True}
    r = rig.client.post("/lookup", content=b"{broken", headers=rig.auth())
    assert r.status_code == 422  # the body is judged before availability
    r = rig.start("a@example.org")
    assert r.status_code == 503 and r.json() == {"code": "core_unavailable", "retryable": True}


def test_a_wrong_or_absent_service_token_is_401_everywhere(rig):
    body = {"credential": "c", "purpose": "read", "origin": None, "sec_fetch_site": None}
    for headers in ({}, {"Authorization": "Bearer wrong"}, {"Authorization": rig.token},
                    {"Authorization": "Basic " + rig.token}, {"Authorization": f"Bearer {rig.token}x"}):
        assert rig.client.post("/lookup", json=body, headers=headers).status_code == 401
        # Read the status only: a feed that wrongly opens never ends, and reading its body would hang the suite.
        with rig.client.stream("GET", "/revocations", headers=headers) as r:
            assert r.status_code == 401


def test_the_service_token_is_compared_in_constant_time(rig, monkeypatch):
    seen = []
    real = hmac.compare_digest

    def spy(a, b):
        seen.append((a, b))
        return real(a, b)
    monkeypatch.setattr(hmac, "compare_digest", spy)
    body = {"credential": "c", "purpose": "read", "origin": None, "sec_fetch_site": None}
    assert rig.post("/lookup", body).status_code == 403
    assert rig.post("/lookup", body, token="wrong").status_code == 401
    assert (rig.token.encode(), rig.token.encode()) in seen and (rig.token.encode(), b"wrong") in seen


def test_the_service_token_and_key_files_must_be_usable_secrets(tmp_path):
    import dataclasses
    import os

    from helpers import make_cfg
    from identity_helpers import BASE_URL, Clock, key_file, token_file
    from mecon_core.app import build_identity
    from mecon_core.config import IdentityConfig
    from mecon_core.errors import StartRefused
    from mecon_core.service import Core
    core = Core(make_cfg(tmp_path), clock=Clock()).open()
    good_key = key_file(tmp_path)
    good_token, _ = token_file(tmp_path)

    def refused(token_path, key_path, reason):
        core.cfg = dataclasses.replace(core.cfg, identity=IdentityConfig(
            origins=("https://reader.example.org",), public_base_url=BASE_URL, token_file=token_path,
            hmac_key_file=key_path))
        with pytest.raises(StartRefused, match=reason) as e:
            build_identity(core)
        assert token_path not in str(e.value) and (not key_path or key_path not in str(e.value))
        return str(e.value)
    try:
        for value, mode, reason in (("short", 0o600, "fewer than 32"), ("x" * 40, 0o640, "group or other"),
                                    ("x" * 40, 0o604, "group or other")):
            path, _ = token_file(tmp_path, value)
            os.chmod(path, mode)
            assert value not in refused(path, good_key, "identity.token_file: .*" + reason)
        refused(str(tmp_path / "none"), good_key, "identity.token_file: no such file")
        good_token, _ = token_file(tmp_path)  # the loop above reused its file
        refused(good_token, "", "identity.hmac_key_file is not set")
        short = tmp_path / "short-key"
        short.write_bytes(b"k" * 31)
        os.chmod(short, 0o600)
        refused(good_token, str(short), "identity.hmac_key_file: .*fewer than 32")
        os.chmod(good_key, 0o644)
        refused(good_token, good_key, "identity.hmac_key_file: .*group or other")
    finally:
        core.close()


# ---- the revocation feed ----

async def collect(rig, *, until, bound_s=5.0):
    out = []

    async def never():
        return False
    stream = rig.identity.revocations(never)

    async def read():
        async for chunk in stream:
            out.append(chunk)
            if until(out):
                return
    try:
        await asyncio.wait_for(read(), bound_s)
    finally:
        await stream.aclose()
    return out


def items(chunks):
    return [json.loads(c[len(b"data: "):]) for c in chunks if c.startswith(b"data: ")]


def test_the_feed_starts_with_subscribed_then_one_item_per_ended_session(rig):
    rig.identity.feed_poll_s = 0.01
    a = signed_in(rig)
    b = signed_in(rig, "bob@example.org")
    ref_a = rig.lookup(a).json()["session_ref"]
    ref_b = rig.lookup(b).json()
    old = signed_in(rig, "old@example.org")
    who = rig.lookup(old).json()
    rig.logout(who["user_id"], who["session_ref"])  # before the subscription: not sent

    async def scenario():
        task = asyncio.create_task(collect(rig, until=lambda o: len(items(o)) >= 4))
        await asyncio.sleep(0.1)
        rig.logout(ref_b["user_id"], ref_b["session_ref"])
        run_command(rig, "disable", "alice@example.org")  # another process's write reaches the feed too
        return await task
    got = items(asyncio.run(scenario()))
    # alice has two sessions (the invitation's and the magic link's); disabling her ends both
    assert got[:2] == [{"type": "subscribed"},
                       {"type": "revocation", "session_ref": ref_b["session_ref"], "reason": "revoked"}]
    assert len(got) == 4 and all(g["type"] == "revocation" and g["reason"] == "revoked" for g in got[2:])
    assert ref_a in {g["session_ref"] for g in got[2:]} and who["session_ref"] not in {g["session_ref"] for g in got[1:]}


def test_every_subscription_starts_with_subscribed_and_idles_with_heartbeats(rig):
    rig.identity.feed_poll_s, rig.identity.heartbeat_s = 0.01, 0.05
    for _ in range(2):
        out = asyncio.run(collect(rig, until=lambda o: b": heartbeat\n\n" in o))
        assert out[0] == b'data: {"type":"subscribed"}\n\n' and out[-1] == b": heartbeat\n\n"


def test_the_heartbeat_default_is_within_25_seconds(rig):
    assert rig.identity.heartbeat_s <= 25


def test_the_feed_never_goes_back_after_pruning(rig):
    a = signed_in(rig)
    who = rig.lookup(a).json()
    rig.logout(who["user_id"], who["session_ref"])
    with rig.core.read() as conn:
        last = store.last_revocation(conn)
    rig.clock.advance(store.KEEP_REVOCATIONS_S + 1)
    asyncio.run(rig.identity.sweep())
    b = signed_in(rig, "bob@example.org")
    who = rig.lookup(b).json()
    rig.logout(who["user_id"], who["session_ref"])
    with rig.core.read() as conn:
        assert [r[1] for r in store.revocations_after(conn, last)] == [who["session_ref"]]
