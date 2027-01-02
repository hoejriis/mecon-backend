"""The native push sender (Issue #198) against a fake APNs over HTTP/2 and TLS: the exact body and headers of every push,
one push for a burst, who is pushed to (live sessions of active accounts, the app's own bundle ids), what each answer
does (410, retry with backoff, a refusal), the per-account limit, the switch, the provider key's custody, and no token, key
or conversation in a log line."""
import asyncio
import base64
import json
import logging
import sqlite3
import ssl
import time

import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from starlette.testclient import TestClient

from apns_world import KEY_ID, TEAM_ID, FakeApns, key_files, pem, secret
from devices_helpers import tx
from helpers import make_cfg
from identity_helpers import identity_cfg, rig  # noqa: F401
from mecon_core import config as C
from mecon_core.app import build_native_push, create_app
from mecon_core.config import ConfigError, NativePushConfig
from mecon_core.errors import StartRefused
from mecon_core.identity import apns, pushsender
from mecon_core.identity import store as istore
from mecon_core.identity.nativepush import register
from mecon_core.identity.api import queue_native_push, set_native_push_switch
from mecon_core.service import Core
from test_native_push import APP, PW, T1, T2, T3

CNV = "cnv_" + "0" * 32
OTHER = "cnv_" + "1" * 32
EXACT = '{"aps":{"content-available":1},"conversation_id":"%s"}'


class World(PW):
    """The tokens world with the switch on and a fake APNs for both environments."""

    def __init__(self, rig, tmp_path):  # noqa: F811
        super().__init__(rig)
        self.apns = FakeApns(tmp_path)
        self.cfg, self.key = key_files(tmp_path, [APP])
        self.hosts = {"production": self.apns.url, "sandbox": self.apns.url}
        tx(self.c, set_native_push_switch, True)

    def close(self):
        # Nothing but the agreed body was ever sent, whatever the test did.
        for r in self.apns.requests:
            assert r.body.decode() == EXACT % json.loads(r.body)["conversation_id"]
        self.apns.close()
        super().close()

    def message(self, who, conversation=CNV) -> int:
        """What the recording of a new inbound message does, in its own transaction."""
        return tx(self.c, queue_native_push, self.id[who], conversation, int(self.rig.clock()))

    def pending(self):
        return self.c.execute("SELECT p.token, q.conversation_id, q.due_at - ?, q.attempts FROM identity_push_pending q "
                              "JOIN identity_native_push p USING (registration_id) ORDER BY 1, 2",
                              (int(self.rig.clock()),)).fetchall()

    def run(self, script, *, app_ids=(APP,), **kw):
        """``script(sender)`` on one event loop with a sender over the fake APNs."""
        async def main():
            client = apns.ApnsClient(apns.load_key(self.cfg), self.rig.clock, hosts=self.hosts, verify=self.apns.verify,
                                     timeout_s=5)
            try:
                return await script(pushsender.PushSender(self.rig.identity, client, app_ids, **kw))
            finally:
                await client.aclose()
        return asyncio.run(main())

    def round(self, after=pushsender.COALESCE_S, **kw) -> int:
        self.rig.clock.advance(after)
        return self.run(lambda s: s.step(), **kw)

    def sent(self):
        return [(r.token, json.loads(r.body)["conversation_id"]) for r in self.apns.requests]


@pytest.fixture
def w(rig, tmp_path):  # noqa: F811
    world = World(rig, tmp_path)
    yield world
    world.close()


def answers(*script):
    """One scripted ``(status, body, headers)`` per request, then 200."""
    todo = list(script)
    return lambda request: todo.pop(0) if todo else (200, None, {})


# -- the request -------------------------------------------------------------------------------------------------------

def test_a_new_message_is_one_background_push_with_only_the_conversation_id(w):
    w.put("alice")
    assert w.message("alice") == 1
    assert w.round() == 1
    (r,) = w.apns.requests
    assert r.body == b'{"aps":{"content-available":1},"conversation_id":"' + CNV.encode() + b'"}'
    assert (r.headers[":method"], r.path) == ("POST", f"/3/device/{T1}")
    assert {k: r.headers[k] for k in ("apns-topic", "apns-push-type", "apns-priority")} == {
        "apns-topic": APP, "apns-push-type": "background", "apns-priority": "5"}
    assert w.pending() == []
    assert w.round() == 0 and len(w.apns.requests) == 1  # sent once


def test_the_environment_of_the_registration_picks_the_host(w, tmp_path):
    (tmp_path / "sandbox").mkdir()
    sandbox = FakeApns(tmp_path / "sandbox")
    try:
        w.put("alice", body=w.body(environment="sandbox"))
        w.message("alice")
        w.hosts["sandbox"] = sandbox.url
        w.apns.verify.load_verify_locations(cadata=_cert(tmp_path / "sandbox" / "fake-apns.pem"))
        assert w.round() == 1
        assert len(sandbox.requests) == 1 and w.apns.requests == []
    finally:
        sandbox.close()
    assert apns.HOSTS == {"production": "https://api.push.apple.com", "sandbox": "https://api.sandbox.push.apple.com"}


def _cert(path) -> str:
    text = path.read_text()
    return text[text.index("-----BEGIN CERTIFICATE"):]


def test_a_server_whose_certificate_is_not_trusted_gets_nothing(w):
    w.put("alice")
    w.message("alice")
    w.apns.verify = ssl.create_default_context()
    assert w.round() == 0
    assert w.apns.requests == [] and len(w.pending()) == 1


def _part(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def test_the_provider_token_is_an_es256_jwt_used_again_for_50_minutes(w):
    w.put("alice")

    async def script(sender):
        for after in (5, 60, 48 * 60, 60):  # at 5 s, 65 s, under 50 min and over 50 min of the first
            w.message("alice")
            w.rig.clock.advance(after)
            await sender.step()
            w.rig.clock.advance(1)
    start = int(w.rig.clock())
    w.run(script)
    bearer = [r.headers["authorization"] for r in w.apns.requests]
    assert len(bearer) == 4 and bearer[0] == bearer[1] == bearer[2] != bearer[3]
    head, claims, sig = bearer[0].removeprefix("bearer ").split(".")
    assert json.loads(_part(head)) == {"alg": "ES256", "kid": KEY_ID}
    assert json.loads(_part(claims)) == {"iss": TEAM_ID, "iat": start + 5}
    raw = _part(sig)
    assert len(raw) == 64
    w.key.public_key().verify(encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big")),
                              f"{head}.{claims}".encode(), ec.ECDSA(hashes.SHA256()))  # raises if it does not hold
    assert w.apns.connections == 1  # one connection for them all


def test_an_expired_provider_token_is_replaced_but_not_within_20_minutes():
    key = apns.ProviderKey(ec.generate_private_key(ec.SECP256R1()), KEY_ID, TEAM_ID)
    first = key.token(1000)
    key.refused(1000 + 1199)
    assert key.token(1000 + 1199) == first
    key.refused(1000 + 1200)
    second = key.token(1000 + 1200)
    assert second != first
    assert key.token(900) != second  # a clock set back: never a token from the future


# -- coalescing --------------------------------------------------------------------------------------------------------

def test_a_burst_in_one_conversation_is_one_push_and_another_conversation_its_own(w):
    w.put("alice")
    for _ in range(5):
        w.message("alice")
        w.rig.clock.advance(0.5)
    w.message("alice", OTHER)
    assert w.round(0) == 0  # not before the burst has had its time
    assert w.round() == 2
    assert sorted(w.sent()) == [(T1, CNV), (T1, OTHER)]


def test_a_steady_stream_does_not_put_the_push_off(w):
    w.put("alice")
    w.message("alice")
    w.rig.clock.advance(4)
    w.message("alice")
    assert w.round(1) == 1


def test_a_message_that_comes_while_its_push_is_on_the_way_gets_another(w):
    w.put("alice")
    w.message("alice")

    def late(request):
        if len(w.apns.requests) == 1:
            c = sqlite3.connect(w.rig.core.path("core"), isolation_level=None)
            c.execute("PRAGMA foreign_keys=ON")
            queue_native_push(c, w.id["alice"], CNV, int(w.rig.clock()))
            c.close()
        return 200, None, {}
    w.apns.answer = late
    assert w.round() == 1
    assert w.pending() == [(T1, CNV, 5, 0)]
    assert w.round() == 1
    assert w.pending() == [] and len(w.apns.requests) == 2


# -- who is pushed to --------------------------------------------------------------------------------------------------

def test_each_registration_of_the_account_and_no_one_elses(w):
    w.put("alice", T1)
    w.put("alice", T2, caller=w.ref("alice"))  # another session of hers
    w.put("nora", T3)
    assert w.message("alice") == 2
    assert w.round() == 2
    assert sorted(t for t, _ in w.sent()) == [T1, T2]


def test_a_session_that_ended_or_expired_is_not_pushed_to(w):
    w.put("alice", T1)
    sref = w.session("alice")["session_ref"]
    # Expired, and not yet swept: its registration is still there.
    w.c.execute("UPDATE identity_sessions SET expires_at = ? WHERE session_ref = ?", (int(w.rig.clock()), sref))
    assert w.message("alice") == 0
    assert len(w.rows()) == 1 and w.round() == 0 and w.apns.requests == []


def test_a_session_that_expires_while_its_push_waits_is_not_pushed_to(w):
    w.put("alice", T1)
    w.message("alice")
    w.c.execute("UPDATE identity_sessions SET expires_at = ? WHERE session_ref = ?",
                (int(w.rig.clock()) + 5, w.session("alice")["session_ref"]))
    assert w.round() == 0
    assert w.apns.requests == [] and w.pending() == []


def test_a_logout_cancels_what_waits_and_so_does_a_disabled_account(w):
    for who, token in (("alice", T1), ("carol", T2)):
        w.put(who, token)
        assert w.message(who) == 1
    ref = w.session("alice")
    assert w.rig.logout(ref["user_id"], ref["session_ref"]).status_code < 300
    tx(w.c, istore.disable, w.id["carol"], int(w.rig.clock()), "system")
    # The rows themselves are gone: a row left behind could be taken for a later registration's.
    assert w.c.execute("SELECT count(*) FROM identity_push_pending").fetchone() == (0,)
    assert w.round() == 0 and w.apns.requests == []


def test_only_the_apps_own_bundle_ids_are_pushed_to(w):
    w.put("alice", body=w.body(T1, app_id="org.example.someone-else"))
    w.put("alice", body=w.body(T2))
    w.message("alice")
    assert w.round() == 1
    assert [r.token for r in w.apns.requests] == [T2]
    assert w.round(pushsender.MAX_AGE_S) == 0 and w.pending() == []  # and the other's row does not stay


# -- what an answer does -----------------------------------------------------------------------------------------------

def test_410_removes_the_registration_with_everything_that_waits_for_it(w):
    w.put("alice", T1)
    w.put("nora", T3)
    w.message("alice")
    w.message("alice", OTHER)
    w.apns.answer = answers((410, {"reason": "Unregistered", "timestamp": int(w.rig.clock()) * 1000}, {}))
    assert w.round() == 0
    assert [r[1] for r in w.rows()] == [T3]
    assert w.pending() == [] and len(w.apns.requests) == 1


def test_410_about_an_earlier_registration_of_the_token_keeps_the_new_one(w):
    w.put("alice", T1)
    w.message("alice")
    w.apns.answer = answers((410, {"reason": "Unregistered", "timestamp": (int(w.rig.clock()) - 60) * 1000}, {}))
    assert w.round() == 0
    assert [r[1] for r in w.rows()] == [T1] and w.pending() == []


@pytest.mark.parametrize("answer", [(500, {"reason": "InternalServerError"}, {}), (503, None, {}), (0, None, {}),
                                    (403, {"reason": "InvalidProviderToken"}, {}),
                                    (429, {"reason": "TooManyRequests"}, {})])
def test_a_failure_is_tried_again_with_backoff_until_it_goes_through(w, answer):
    w.put("alice")
    w.message("alice")
    w.apns.answer = answers(answer, answer, answer)

    async def script(sender):
        waits = []
        w.rig.clock.advance(5)
        for _ in range(3):
            assert await sender.step() == 0
            ((_, _, wait, _),) = w.pending()
            waits.append(wait)
            w.rig.clock.advance(wait - 1)
            before = len(w.apns.requests)
            assert await sender.step() == 0 and len(w.apns.requests) == before  # not a second early
            w.rig.clock.advance(1)
        assert await sender.step() == 1
        return waits
    assert w.run(script) == [5, 10, 20]
    assert w.pending() == [] and len(w.rows()) == 1


def test_retry_after_is_kept_and_the_backoff_is_bounded(w):
    w.put("alice")
    w.message("alice")
    w.apns.answer = answers((429, {"reason": "TooManyRequests"}, {"retry-after": "120"}))
    w.round()
    assert w.pending() == [(T1, CNV, 120, 1)]
    assert [pushsender.backoff(n, 0) for n in (0, 1, 6, 7, 500)] == [5, 10, 320, 600, 600]
    assert pushsender.backoff(0, 10 ** 8) == 600


def test_an_environment_that_is_down_is_tried_once_a_round_and_the_other_goes_on(w):
    for who, token in (("alice", T1), ("nora", T3)):
        w.put(who, token)
        w.message(who)
    w.put("carol", body=w.body(T2, environment="sandbox"))
    w.message("carol")
    w.hosts["production"] = "https://127.0.0.1:1"  # nothing listens there
    assert w.round() == 1
    assert [r.token for r in w.apns.requests] == [T2]
    assert sorted(attempts for *_, attempts in w.pending()) == [0, 1]  # the second was not tried in its turn


def test_429_is_about_one_token_and_the_others_go_on(w):
    for who, token in (("alice", T1), ("nora", T3)):
        w.put(who, token)
        w.message(who)
    w.apns.answer = answers((429, {"reason": "TooManyRequests"}, {}))
    assert w.round() == 1
    assert len(w.pending()) == 1


@pytest.mark.parametrize("reason", ["BadDeviceToken", "DeviceTokenNotForTopic"])
def test_a_refusal_that_would_come_again_is_not_repeated_and_keeps_the_registration(w, reason):
    w.put("alice")
    w.message("alice")
    w.apns.answer = answers((400, {"reason": reason}, {}))
    assert w.round() == 0
    assert w.pending() == [] and len(w.rows()) == 1
    assert w.round() == 0 and len(w.apns.requests) == 1


def test_a_push_an_hour_old_is_dropped(w):
    w.put("alice")
    w.message("alice")
    assert w.round(pushsender.MAX_AGE_S + 1) == 0
    assert w.pending() == [] and w.apns.requests == []


def test_an_account_over_its_limit_waits_and_another_does_not(w):
    w.put("alice", T1)
    w.put("nora", T3)
    for n in range(3):
        w.message("alice", f"cnv_{n}")
    w.message("nora")

    async def script(sender):
        w.rig.clock.advance(5)
        assert await sender.step() == 3
        assert w.pending() == [(T1, "cnv_2", 60, 0)]  # waits, and is no failure
        w.rig.clock.advance(60)
        assert await sender.step() == 1
    w.run(script, per_account=(2, 60.0))
    assert sorted(w.sent()) == sorted([(T1, "cnv_0"), (T1, "cnv_1"), (T1, "cnv_2"), (T3, CNV)])


# -- the switch, and the message that must not wait --------------------------------------------------------------------

def test_switched_off_nothing_is_queued_or_sent_and_nothing_waits_for_later(w):
    w.put("alice")
    w.message("alice")
    tx(w.c, set_native_push_switch, False)
    assert w.pending() == []
    assert w.message("alice") == 0
    tx(w.c, set_native_push_switch, True)
    assert w.round() == 0 and w.apns.requests == []


def test_the_switch_is_off_by_default(rig):  # noqa: F811
    world = PW(rig)
    try:
        world.put("alice")
        assert rig.client.app.state.push_sender is None
        assert tx(world.c, queue_native_push, world.id["alice"], CNV, int(rig.clock())) == 0
        world.c.execute("DELETE FROM identity_push_switch")  # a database no start has written the switch in
        assert tx(world.c, queue_native_push, world.id["alice"], CNV, int(rig.clock())) == 0
    finally:
        world.close()


def test_a_push_that_cannot_be_queued_does_not_stop_the_message(w):
    w.put("alice")

    def record(c):
        c.execute("INSERT INTO identity_counters (name, window_start, count) VALUES ('the-message', 0, 1)")
        assert queue_native_push(c, w.id["alice"], CNV, int(w.rig.clock())) == 0
        assert queue_native_push(c, w.id["alice"], "x" * 129, int(w.rig.clock())) == 0
        assert queue_native_push(c, w.id["alice"], "", int(w.rig.clock())) == 0
    w.c.execute("ALTER TABLE identity_push_pending RENAME TO elsewhere")
    tx(w.c, record)
    w.c.execute("ALTER TABLE elsewhere RENAME TO identity_push_pending")
    assert w.c.execute("SELECT count(*) FROM identity_counters WHERE name = 'the-message'").fetchone() == (1,)


def test_a_failed_round_does_not_stop_the_sender(w, caplog):
    w.put("alice")
    w.message("alice")
    w.rig.clock.advance(5)

    async def script(sender):
        step, calls = sender.step, []

        async def broken_once():
            calls.append(1)
            if len(calls) == 1:
                raise RuntimeError(T1)
            return await step()
        sender.step = broken_once
        task = asyncio.create_task(sender.run())
        for _ in range(500):
            await asyncio.sleep(0.01)
            if not w.pending():
                break
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    w.run(script, poll_s=0.01)
    assert w.sent() == [(T1, CNV)]
    assert "a native push round failed (RuntimeError)" in caplog.text and T1 not in caplog.text


# -- the core with the table configured --------------------------------------------------------------------------------

def _core(tmp_path, native_push):
    return Core(make_cfg(tmp_path, identity=identity_cfg(tmp_path), native_push=native_push)).open()


def test_the_core_runs_the_sender_when_it_is_enabled_and_a_later_start_can_turn_it_off(tmp_path, monkeypatch):
    fake = FakeApns(tmp_path)
    monkeypatch.setattr(apns, "HOSTS", {"production": fake.url, "sandbox": fake.url})
    init = apns.ApnsClient.__init__
    monkeypatch.setattr(apns.ApnsClient, "__init__", lambda self, key, clock: init(
        self, key, clock, hosts=apns.HOSTS, verify=fake.verify))
    monkeypatch.setattr(pushsender, "COALESCE_S", 0)
    cfg, _ = key_files(tmp_path, [APP])
    core = _core(tmp_path, cfg)
    try:
        with TestClient(create_app(core, close_on_shutdown=False)):
            def seed(c):
                now = int(core.clock())
                c.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, "
                          "created_at, updated_at) VALUES ('acc_a', 'a@example.org', 'A', 0, 'active', 0, 0)")
                s = istore.create_session(c, "acc_a", now)
                register(c, "acc_a", s.session_ref, {"platform": "apns", "token": T1, "app_id": APP,
                                                     "environment": "production"}, now)
                return queue_native_push(c, "acc_a", CNV, now)
            assert core.writers["core"].call(seed) == 1
            end = time.monotonic() + 20
            while not fake.requests and time.monotonic() < end:
                time.sleep(0.02)
        assert [(r.token, r.body.decode()) for r in fake.requests] == [(T1, EXACT % CNV)]
    finally:
        core.close()
        fake.close()
    core = _core(tmp_path, None)
    try:
        app = create_app(core, close_on_shutdown=False)
        assert app.state.push_sender is None
        assert core.writers["core"].call(lambda c: queue_native_push(c, "acc_a", CNV, int(core.clock()))) == 0
    finally:
        core.close()


def test_the_config_table_is_off_unless_enabled_and_complete_when_it_is(tmp_path):
    base = {"config_version": 1, "storage": {"data_dir": str(tmp_path / "data")},
            "identity": {"origins": ["https://reader.example.org"], "public_base_url": "https://reader.example.org/api",
                         "token_file": "/t", "hmac_key_file": "/h"}}
    full = {"enabled": True, "app_ids": [APP], "key_file": "/k", "key_id_file": "/i", "team_id_file": "/t"}
    assert C.parse(base).native_push is None
    assert C.parse({**base, "native_push": {"enabled": False}}).native_push is None
    assert C.parse({**base, "native_push": {**full, "enabled": False}}).native_push is None
    assert C.parse({**base, "native_push": full}).native_push == NativePushConfig((APP,), "/k", "/i", "/t")
    for key in ("app_ids", "key_file", "key_id_file", "team_id_file"):
        with pytest.raises(ConfigError, match=f"native_push.{key} is missing"):
            C.parse({**base, "native_push": {k: v for k, v in full.items() if k != key}})
    with pytest.raises(ConfigError, match="enabled is missing"):
        C.parse({**base, "native_push": {}})
    with pytest.raises(ConfigError, match="not a bundle id"):
        C.parse({**base, "native_push": {**full, "app_ids": [APP, "a b"]}})
    with pytest.raises(ConfigError, match=r"needs \[identity\]"):
        C.parse({**{k: v for k, v in base.items() if k != "identity"}, "native_push": full})


# -- the key's custody, and the logs -----------------------------------------------------------------------------------

def test_a_key_file_that_fails_its_checks_refuses_the_start_without_naming_a_value(tmp_path):
    good, key = key_files(tmp_path, [APP])
    p384 = pem(ec.generate_private_key(ec.SECP384R1()))
    rsa_key = pem(rsa.generate_private_key(public_exponent=65537, key_size=2048))
    core = _core(tmp_path, good)
    try:
        ident = create_app(core, close_on_shutdown=False).state.identity
        for field, value in (("key_file", b"not a key"), ("key_file", p384), ("key_file", rsa_key),
                             ("key_id_file", b"lowercase1"), ("team_id_file", b"TOOSHORT")):
            bad = NativePushConfig(**{**good.__dict__, field: secret(tmp_path / "bad", value)})
            object.__setattr__(core.cfg, "native_push", bad)
            with pytest.raises(StartRefused) as e:
                build_native_push(core, ident)
            assert f"native_push.{field}" in str(e.value)
            assert str(tmp_path) not in str(e.value) and value.decode() not in str(e.value)
        (tmp_path / "apns.p8").chmod(0o640)
        object.__setattr__(core.cfg, "native_push", good)
        with pytest.raises(StartRefused, match="group or other permissions"):
            build_native_push(core, ident)
    finally:
        core.close()
    shown = repr(apns.ProviderKey(key, KEY_ID, TEAM_ID))
    assert KEY_ID not in shown and TEAM_ID not in shown


def test_no_token_key_or_conversation_reaches_a_log_line(w, caplog):
    caplog.set_level(logging.DEBUG)
    w.put("alice")
    w.put("nora", T3)
    for answer in ((200, None, {}), (500, {"reason": T1}, {}), (400, {"reason": "BadDeviceToken"}, {}),
                   (0, None, {}), (410, {"reason": "Unregistered"}, {})):
        w.message("alice")
        w.message("nora")
        w.apns.answer = answers(answer)
        w.round(700)
    w.message("nora")
    w.hosts["production"] = "https://127.0.0.1:1"
    w.round(700)
    assert "native push" in caplog.text and len(w.apns.requests) > 5
    bearers = {r.headers["authorization"].removeprefix("bearer ") for r in w.apns.requests}
    for hidden in (T1, T3, CNV, KEY_ID, TEAM_ID, w.id["alice"], w.id["nora"], *bearers):
        assert hidden not in caplog.text
