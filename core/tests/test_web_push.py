"""Web Push (reader-core draft 11): the seven operations in the contract's order of checks, the endpoint allowlist, one
owner per endpoint, the end of a subscription with its session, the preferences, the test push, the encryption and the
VAPID signature against the RFCs, the request to the push service over real TLS, and the config, start and command."""
import base64
import datetime
import http.server
import json
import logging
import os
import sqlite3
import ssl
import threading

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from devices_helpers import tx
from helpers import make_cfg
from identity_helpers import rig  # noqa: F401
from mecon_core.app import build_web_push
from mecon_core.config import ConfigError, WebPushConfig, parse
from mecon_core.errors import StartRefused
from mecon_core.identity import store as istore
from mecon_core.identity import webpush, webpush_send
from mecon_core.identity.service import iso
from mecon_core.service import Core
from tokens_world import TokenWorld

HOSTS = ("push.example.org", "*.push.example.net")
SUBJECT = "mailto:operator@example.org"
E1, E2 = "https://push.example.org/send/one", "https://push.example.org/send/two"
NOT_FOUND = (404, {"code": "not_found", "retryable": False})
MALFORMED = (422, "malformed_request")
b64u, unb64u = webpush_send.b64u, webpush_send.unb64u


class Browser:
    """A browser's own side of a subscription: it opens what the core sealed for it (RFC 8291)."""

    def __init__(self):
        self.private = ec.generate_private_key(ec.SECP256R1())
        self.point = webpush_send._point(self.private.public_key())
        self.secret = os.urandom(16)
        self.keys = {"p256dh": b64u(self.point), "auth": b64u(self.secret)}

    def open(self, body: bytes) -> bytes:
        salt, rs, size = body[:16], int.from_bytes(body[16:20], "big"), body[20]
        theirs, sealed = body[21:21 + size], body[21 + size:]
        assert rs == 4096 and size == 65 and len(sealed) <= rs
        shared = self.private.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), theirs))
        ikm = webpush_send._hkdf(self.secret, shared, b"WebPush: info\x00" + self.point + theirs, 32)
        key = webpush_send._hkdf(salt, ikm, b"Content-Encoding: aes128gcm\x00", 16)
        nonce = webpush_send._hkdf(salt, ikm, b"Content-Encoding: nonce\x00", 12)
        plain = AESGCM(key).decrypt(nonce, sealed, None)
        assert plain[-1:] == b"\x02"
        return plain[:-1]


def vapid(headers: dict, public_key: str) -> tuple[dict, dict]:
    """The push service's check: the token is signed by the key the subscription was made with."""
    scheme, _, rest = headers["Authorization"].partition(" ")
    parts = dict(p.split("=", 1) for p in rest.split(", "))
    assert scheme == "vapid" and parts["k"] == public_key
    signed, _, sig = parts["t"].rpartition(".")
    raw = unb64u(sig)
    assert len(raw) == 64
    ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), unb64u(public_key)).verify(
        encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big")), signed.encode(),
        ec.ECDSA(hashes.SHA256()))
    return tuple(json.loads(unb64u(p)) for p in signed.split("."))


class WW(TokenWorld):
    def __init__(self, rig, tmp_path):
        super().__init__(rig)
        self.refs, self.status, self.sent, self.browser = {}, 201, [], Browser()
        self.key = webpush_send.generate_key_file(str(tmp_path / "vapid"))
        self.push = webpush.WebPush(True, self.key, SUBJECT, HOSTS, clock=rig.clock, send=self.send)
        rig.identity.web_push = self.push

    def send(self, host, target, headers, body):
        self.sent.append((host, target, headers, body))
        return self.status

    def session(self, who):
        if who not in self.refs:
            self.refs[who] = self.ref(who)
        return self.refs[who]

    def call(self, path, who, **more):
        ref = who if isinstance(who, dict) else self.session(who)
        r = self.rig.post("/reader/push/" + path, {"caller": ref, **more})
        return r.status_code, r.json() if r.content else None

    def request(self, endpoint=E1, **kw):
        return {"endpoint": endpoint, "keys": self.browser.keys, **kw}

    def create(self, who, endpoint=E1, **kw):
        return self.call("subscriptions/create", who, request=self.request(endpoint, **kw))

    def refused(self, who, endpoint=E1, **kw):
        status, out = self.create(who, endpoint, **kw)
        return status, out.get("code")

    def items(self, who):
        status, out = self.call("subscriptions/list", who)
        assert status == 200 and out["next_cursor"] is None
        return out["items"]

    def test_push(self, who, sub_id):
        return self.call("subscriptions/test", who, subscription_id=sub_id)

    def update(self, who, **request):
        return self.call("preferences/update", who, request=request)

    def rows(self):
        return self.c.execute("SELECT host, target, auth, key_id FROM identity_web_push ORDER BY seq").fetchall()


@pytest.fixture
def w(rig, tmp_path):  # noqa: F811
    world = WW(rig, tmp_path)
    yield world
    world.close()


OPS = {"key/get": {}, "subscriptions/list": {}, "subscriptions/delete": {"subscription_id": "psub_x"},
       "subscriptions/test": {"subscription_id": "psub_x"}, "preferences/get": {},
       "preferences/update": {"request": {"channels": True}}}


# -- the capability and the caller ---------------------------------------------------------------------------------------

def test_not_configured_or_off_every_operation_is_404_and_the_lookup_says_so(w):
    s = w.rig.sign_in("alice@example.org")

    def capability():
        return w.rig.lookup(s["credential"]).json()["capabilities"].get("web_push")
    assert capability() == "available"
    w.push.enabled = False
    assert capability() == "unavailable"
    for push in (w.push, None):
        w.rig.identity.web_push = push
        assert w.create("alice") == NOT_FOUND
        for path, more in OPS.items():
            assert w.call(path, "alice", **more) == NOT_FOUND
    assert capability() is None and w.rows() == []


def test_an_agent_token_has_no_web_push(w):
    made = w.agent("root", areas=("devices", "messaging", "send", "events", "admin"), access="write")
    assert w.lookup(made["secret"]).json()["capabilities"]["web_push"] == "forbidden"
    ref = w.as_token(made)
    assert w.create(ref) == NOT_FOUND
    for path, more in OPS.items():
        assert w.call(path, ref, **more) == NOT_FOUND


def test_an_ended_session_is_refused_on_every_operation(w):
    ref = w.session("alice")
    tx(w.c, istore.logout, ref["user_id"], ref["session_ref"], w.now)
    ended = (403, {"code": "session_ended", "retryable": False})
    assert w.create("alice") == ended
    for path, more in OPS.items():
        assert w.call(path, "alice", **more) == ended


def test_a_session_that_ends_before_the_write_registers_nothing(w):
    ref = w.session("alice")
    tx(w.c, istore.logout, ref["user_id"], ref["session_ref"], w.now)
    with pytest.raises(webpush.Refusal, match="session_ended"):
        tx(w.c, webpush.subscribe, w.push, ref["user_id"], ref["session_ref"], w.request(), w.now)
    assert w.rows() == []


def test_a_malformed_body_is_refused(w):
    good = w.request()
    bad = [{**good, "extra": 1}, {"endpoint": E1}, {"keys": good["keys"]}, [], None,
           {**good, "endpoint": "https:/"}, {**good, "endpoint": 7},
           {**good, "keys": {**good["keys"], "auth": "short"}}, {**good, "keys": {**good["keys"], "auth": 5}},
           {**good, "keys": {**good["keys"], "p256dh": good["keys"]["p256dh"][:-1]}},
           {**good, "keys": {**good["keys"], "more": "x"}}, {**good, "expiration_time": -1},
           {**good, "expiration_time": True}, {**good, "expiration_time": 2**63}, {**good, "key_id": ""},
           {**good, "key_id": 5}]
    for request in bad:
        status, out = w.call("subscriptions/create", "alice", request=request)
        assert (status, out["code"]) == MALFORMED, request
    for request in ({}, {"expected_revision": 0}, {"direct": 1}, {"direct": True, "more": 1}, {"channels": "on"},
                    {"direct": True, "expected_revision": -1}, {"muted_conversation_ids": ["a", "a"]},
                    {"muted_conversation_ids": [""]}, {"muted_conversation_ids": ["x" * 129]},
                    {"muted_conversation_ids": [str(n) for n in range(501)]}, {"muted_conversation_ids": "abc"}):
        status, out = w.update("alice", **request)
        assert (status, out["code"]) == MALFORMED, request
    for sub_id in ("", 5, None, "x" * 129):
        assert w.test_push("alice", sub_id)[0] == 422
    assert w.call("key/get", "alice", more=1)[0] == 422 and w.rows() == []


# -- subscriptions -------------------------------------------------------------------------------------------------------

def test_the_key_the_browser_subscribes_with(w):
    assert w.call("key/get", "alice") == (200, {"public_key": w.key.public_key, "key_id": w.key.key_id})
    assert len(w.key.public_key) == 87 and unb64u(w.key.public_key)[0] == 4


def test_a_subscription_is_listed_without_its_endpoint_or_keys(w):
    status, sub = w.create("alice", E1 + "?token=secret", key_id=w.key.key_id, expiration_time=None)
    assert status == 201 and sub == {"id": sub["id"], "endpoint_origin": "https://push.example.org", "current": True,
                                     "created_at": iso(w.now), "last_delivered_at": None}
    assert w.items("alice") == [sub]
    other = w.ref("alice")  # another session of the same account
    assert [i["current"] for i in w.call("subscriptions/list", other)[1]["items"]] == [False]
    assert w.items("carol") == []


def test_the_same_endpoint_again_is_the_same_subscription_with_the_new_keys_and_session(w):
    first = w.create("alice")[1]
    w.browser = Browser()
    other = w.ref("alice")
    status, again = w.create(other, "HTTPS://Push.Example.ORG:443/send/one")  # another spelling of the same endpoint
    assert status == 200 and again == {**first, "current": True}
    assert w.rows() == [("push.example.org", "/send/one", w.browser.keys["auth"], w.key.key_id)]
    assert [i["current"] for i in w.items("alice")] == [False]


def test_an_endpoint_another_account_registers_moves_to_it(w):
    first = w.create("alice")[1]
    status, moved = w.create("carol")
    assert status == 201 and moved["id"] != first["id"]
    assert w.items("alice") == [] and w.items("carol") == [moved] and len(w.rows()) == 1
    assert w.test_push("alice", first["id"]) == NOT_FOUND


@pytest.mark.parametrize("endpoint", [
    "http://push.example.org/x", "ftp://push.example.org/x", "https://other.example.org/x", "https://127.0.0.1/x",
    "https://[::1]/x", "https://localhost/x", "https://169.254.169.254/latest", "https://u@push.example.org/x",
    "https://u:p@push.example.org/x", "https://@push.example.org/x", "https://push.example.org:8443/x",
    "https://push.example.org:0/x", "https://push.example.org:x/", "https://push.example.org/x#f",
    "https://push.example.org/x#", "https://push.example.org./x", "https://push.example.org.evil.example/x",
    "https://evil-push.example.org/x", "https://push.example.net/x", "https://evilpush.example.net/x",
    "https://other.example.org\\@push.example.org/x", "https://push.example.org/a b", "https://push.example.org/a\nb",
    "https://push.example.org/\u00e6", "https:///push.example.org/x", "https://push.example.org\t/x"])
def test_an_endpoint_the_core_may_not_send_to_is_refused(w, endpoint):
    assert w.refused("alice", endpoint) == (422, "push_endpoint_rejected") and w.rows() == []


def test_an_endpoint_under_a_wildcard_host_is_taken(w):
    assert w.create("alice", "https://a.b.push.example.net/x?y=1")[0] == 201
    assert w.create("alice", "https://push.example.org")[0] == 201
    assert [r[:2] for r in w.rows()] == [("a.b.push.example.net", "/x?y=1"), ("push.example.org", "/")]


def test_a_key_no_push_can_be_encrypted_for_is_refused_before_the_endpoint(w):
    raw = unb64u(w.browser.keys["p256dh"])
    prime = webpush_send.FIELD.to_bytes(32, "big")
    for point in (b"\x05" + raw[1:], raw[:-1] + bytes([raw[-1] ^ 1]), b"\x04" + prime + raw[33:], b"\x04" + bytes(64)):
        w.browser.keys = {**w.browser.keys, "p256dh": b64u(point)}
        assert w.refused("alice", "http://nowhere.example/x") == (422, "invalid")
        with pytest.raises(ValueError):  # and the library that would encrypt to it agrees
            ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), point)


def test_a_subscription_made_with_another_vapid_key_is_refused_before_the_endpoint(w):
    assert w.refused("alice", "http://nowhere.example/x", key_id="vapid_old") == (422, "invalid") and w.rows() == []


def test_deleting_is_for_the_owner_and_once(w):
    sub = w.create("alice")[1]
    assert w.call("subscriptions/delete", "carol", subscription_id=sub["id"]) == NOT_FOUND and len(w.rows()) == 1
    assert w.call("subscriptions/delete", "alice", subscription_id=sub["id"]) == (204, None)
    assert w.call("subscriptions/delete", "alice", subscription_id=sub["id"]) == NOT_FOUND and w.rows() == []


def test_a_subscription_ends_with_its_own_session_only(w):
    a1, a2 = w.ref("alice"), w.ref("alice")
    for ends in (lambda c: istore.logout(c, a1["user_id"], a1["session_ref"], w.now),
                 lambda c: istore.disable(c, w.id["alice"], w.now)):
        w.create(a1, E1)
        w.create(a2, E2)
        tx(w.c, ends)
        assert (E1.rpartition("/")[2] not in str(w.rows())) and len(w.rows()) <= 1
        if not w.rows():
            return
    pytest.fail("the disabled account kept a subscription")


def test_an_expired_session_takes_its_subscription_along(w):
    kept = w.ref("alice")
    sub = w.create("alice")[1]
    w.c.execute("UPDATE identity_sessions SET expires_at = ? WHERE session_ref = ?",
                (w.now, w.session("alice")["session_ref"]))
    assert w.call("subscriptions/list", kept)[1]["items"] == []
    assert w.test_push(kept, sub["id"]) == NOT_FOUND and w.sent == []
    status, fresh = w.create(kept)  # the endpoint again, for the session that lives
    assert status == 201 and fresh["id"] != sub["id"] and len(w.rows()) == 1


def test_an_account_keeps_its_newest_fifty(w):
    w.create("carol", "https://push.example.org/carol")
    ids = [w.create("alice", f"https://push.example.org/{n}")[1]["id"] for n in range(webpush.PER_ACCOUNT + 2)]
    assert [i["id"] for i in w.items("alice")] == ids[2:] and len(w.items("carol")) == 1


# -- the test push ---------------------------------------------------------------------------------------------------------

def test_a_test_push_reaches_that_browser_only_and_only_it_can_read_it(w):
    sub = w.create("alice", E1 + "?t=1")[1]
    w.create("alice", E2)
    w.rig.clock.advance(5)
    now = int(w.rig.clock())
    assert w.test_push("alice", sub["id"]) == (202, {"subscription_id": sub["id"], "accepted_at": iso(now)})
    [(host, target, headers, body)] = w.sent
    assert (host, target) == ("push.example.org", "/send/one?t=1")
    assert json.loads(w.browser.open(body)) == {"v": 1, "kind": "test", "sent_at": iso(now)}
    with pytest.raises(Exception):  # noqa: B017 - another browser cannot
        Browser().open(body)
    assert {k: v for k, v in headers.items() if k != "Authorization"} == {
        "TTL": "86400", "Urgency": "normal", "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream"}
    head, claims = vapid(headers, w.key.public_key)
    assert head == {"alg": "ES256", "typ": "JWT"}
    assert claims == {"aud": "https://push.example.org", "exp": now + 12 * 3600, "sub": SUBJECT}
    assert [i["last_delivered_at"] for i in w.items("alice")] == [iso(now), None]


def test_another_accounts_subscription_is_not_tested_and_costs_nothing(w):
    sub = w.create("alice")[1]
    for _ in range(10):
        assert w.test_push("carol", sub["id"]) == NOT_FOUND
    assert w.sent == [] and w.create("carol", E2)[0] == 201
    assert w.test_push("carol", w.items("carol")[0]["id"])[0] == 202


def test_a_test_push_is_throttled_per_account(w):
    sub, other = w.create("alice")[1], w.create("carol", E2)[1]
    for _ in range(webpush.TEST_RATE[0]):
        assert w.test_push("alice", sub["id"])[0] == 202
    w.rig.clock.advance(10)
    assert w.test_push("alice", sub["id"]) == (429, {"code": "throttled", "retryable": True, "retry_after_s": 50})
    assert len(w.sent) == webpush.TEST_RATE[0] and w.test_push("carol", other["id"])[0] == 202


@pytest.mark.parametrize("status", [404, 410])
def test_an_endpoint_that_is_gone_is_removed(w, status):
    sub = w.create("alice")[1]
    w.status = status
    assert w.test_push("alice", sub["id"]) == NOT_FOUND and w.rows() == []


def test_a_browser_that_registers_again_while_its_push_is_refused_keeps_the_new_one(w):
    sub = w.create("alice")[1]
    assert tx(w.c, webpush.gone, sub["id"], "an-earlier-secret-0000") == 0 and len(w.rows()) == 1


@pytest.mark.parametrize("status", [0, 301, 400, 403, 429, 500])
def test_any_other_answer_is_a_503_and_keeps_the_subscription(w, status, caplog):
    sub = w.create("alice")[1]
    w.status = status
    with caplog.at_level(logging.WARNING):
        code, out = w.test_push("alice", sub["id"])
    assert (code, out["code"]) == (503, "core_unavailable")
    assert w.items("alice") == [sub] and f"status {status}" in caplog.text


def test_a_subscription_past_the_browsers_own_end_is_not_pushed_to(w):
    sub = w.create("alice", expiration_time=w.now * 1000)[1]
    assert w.test_push("alice", sub["id"]) == NOT_FOUND and w.sent == [] and w.rows() == []
    sub = w.create("alice", expiration_time=w.now * 1000 + 1)[1]
    assert w.test_push("alice", sub["id"])[0] == 202


def test_nothing_secret_reaches_a_log_line_or_a_refusal(w, caplog):
    with caplog.at_level(logging.DEBUG):
        sub = w.create("alice", E1 + "?token=hush")[1]
        w.test_push("alice", sub["id"])
        w.status = 500
        w.test_push("alice", sub["id"])
        out = w.create("alice", "https://hush.example/hush")
        w.call("subscriptions/delete", "alice", subscription_id=sub["id"])
    text = caplog.text + json.dumps(out) + repr(w.key)
    for secret in ("hush", "/send/one", *w.browser.keys.values(), sub["id"], w.id["alice"]):
        assert secret not in text


# -- the preferences -------------------------------------------------------------------------------------------------------

START = {"direct": True, "channels": False, "muted_conversation_ids": [], "revision": 0}


def test_the_preferences_of_an_account_and_their_revision(w):
    assert w.call("preferences/get", "alice") == (200, START)
    assert w.update("alice", direct=True) == (200, START)  # nothing changes, so nothing is counted
    one = {**START, "channels": True, "revision": 1}
    assert w.update("alice", channels=True, expected_revision=0) == (200, one)
    assert w.update("alice", direct=False, expected_revision=0) == (409, {"code": "revision_conflict", "retryable": False})
    assert w.call("preferences/get", "alice") == (200, one) and w.call("preferences/get", "carol") == (200, START)
    assert w.update("alice", direct=False) == (200, {**one, "direct": False, "revision": 2})


def test_only_a_conversation_the_caller_can_read_is_muted(w):
    assert w.update("alice", muted_conversation_ids=["cnv_1"]) == (422, {"code": "invalid", "retryable": False})
    theirs = {w.id["alice"]: {"cnv_1", "cnv_2"}, w.id["carol"]: {"cnv_3"}}
    w.push.readable = lambda conn, account, ids: set(ids) <= theirs[account]
    # the muted list is judged before the revision
    assert w.update("alice", muted_conversation_ids=["cnv_1", "cnv_3"], expected_revision=9)[1]["code"] == "invalid"
    assert w.call("preferences/get", "alice") == (200, START)
    muted = {**START, "muted_conversation_ids": ["cnv_1", "cnv_2"], "revision": 1}
    assert w.update("alice", muted_conversation_ids=["cnv_1", "cnv_2"]) == (200, muted)
    assert w.update("alice", muted_conversation_ids=["cnv_2", "cnv_1"]) == (200, muted)  # the same list
    assert w.update("alice", muted_conversation_ids=[]) == (200, {**START, "revision": 2})


# -- the message and the request ---------------------------------------------------------------------------------------------

def test_the_encryption_matches_the_example_of_rfc_8291():
    private = ec.derive_private_key(int.from_bytes(unb64u("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), "big"),
                                    ec.SECP256R1())
    out = webpush_send.encrypt(
        b"When I grow up, I want to be a watermelon",
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        "BTBZMqHH6r4Tts7J_aSIgg", salt=unb64u("DGv6ra1nlYgDCS1FRnbzlw"), private=private)
    assert b64u(out) == (
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl"
        "7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")


def test_every_push_has_its_own_salt_and_key_and_a_payload_over_the_limit_is_refused():
    b, key = Browser(), webpush_send.VapidKey(ec.generate_private_key(ec.SECP256R1()))

    def seal(payload, **kw):
        return webpush_send.push_request(key, SUBJECT, "h.example", b.keys["p256dh"], b.keys["auth"], payload, now=1,
                                         urgency="high", **kw)
    (h1, one), (h2, two) = seal({"text": "x"}, topic="t"), seal({"text": "x"})
    assert one[:16] != two[:16] and one[21:86] != two[21:86] and b.open(one) == b.open(two) == b'{"text":"x"}'
    assert h1["Topic"] == "t" and "Topic" not in h2 and h1["Urgency"] == "high"
    assert len(b.open(seal({"t": "x" * 2992})[1])) == 3000
    with pytest.raises(ValueError):
        seal({"t": "x" * 2993})


@pytest.fixture
def service(tmp_path):
    """A push service on a loopback port with a certificate for localhost, and the trust that knows it."""
    private = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.oid.NameOID.COMMON_NAME, "localhost")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(private.public_key())
            .serial_number(1).not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost")]), False)
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), True).sign(private, hashes.SHA256()))
    pem = tmp_path / "service.pem"
    pem.write_bytes(cert.public_bytes(serialization.Encoding.PEM) + private.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    seen = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            seen.append((self.path, dict(self.headers), self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(301 if self.path == "/moved" else 201)
            self.send_header("Location", "/elsewhere")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *a):
            pass
    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(pem)
    server.socket = ctx.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    trust = ssl.create_default_context(cafile=str(pem))
    yield server.server_port, trust, seen
    server.shutdown()
    server.server_close()


def test_the_request_goes_out_over_checked_tls_and_follows_no_redirect(service):
    port, trust, seen = service
    assert webpush_send.post("localhost", "/p?q=1", {"TTL": "60"}, b"sealed", port=port, context=trust) == 201
    [(path, headers, body)] = seen
    assert (path, headers["TTL"], body) == ("/p?q=1", "60", b"sealed")
    assert webpush_send.post("localhost", "/moved", {}, b"x", port=port, context=trust) == 301 and len(seen) == 2
    assert webpush_send.post("localhost", "/p", {}, b"x", port=port) == 0  # a certificate no one vouches for
    assert webpush_send.post("127.0.0.1", "/p", {}, b"x", port=port, context=trust) == 0  # another name's
    assert len(seen) == 2
    assert webpush_send.post("localhost", "/p", {"X": "a\nb"}, b"x", port=port, context=trust) == 0


def test_no_connection_is_no_answer():
    assert webpush_send.post("localhost", "/p", {}, b"x", port=1) == 0


# -- the config, the start and the command -----------------------------------------------------------------------------------

def test_a_start_with_a_new_key_forgets_the_subscriptions_of_the_old_one(tmp_path):
    path = str(tmp_path / "vapid")
    made = webpush_send.generate_key_file(path)
    core = Core(make_cfg(tmp_path)).open()
    try:
        assert build_web_push(core) is None
        object.__setattr__(core.cfg, "web_push", WebPushConfig(False))
        assert build_web_push(core).enabled is False
        object.__setattr__(core.cfg, "web_push", WebPushConfig(True, path, SUBJECT, HOSTS))

        def seed(c):
            c.executemany("INSERT INTO identity_web_push (subscription_id, account_id, session_id, host, target, p256dh, "
                          "auth, key_id, created_at) VALUES (?, 'a', 's', 'h', ?, ?, ?, ?, 1)",
                          [(k, "/" + k, "p" * 87, "a" * 22, k) for k in (made.key_id, "vapid_old")])
        conn = sqlite3.connect(core.path("core"))
        seed(conn)
        conn.commit()
        got = build_web_push(core)
        assert (got.enabled, got.key.key_id, got.subject, got.hosts) == (True, made.key_id, SUBJECT, HOSTS)
        assert conn.execute("SELECT key_id FROM identity_web_push").fetchall() == [(made.key_id,)]
        conn.close()
        bad = tmp_path / "bad"
        for text in ("not a key", "0" * 64, "f" * 64):
            bad.write_text(text)
            os.chmod(bad, 0o600)
            object.__setattr__(core.cfg, "web_push", WebPushConfig(True, str(bad), SUBJECT, HOSTS))
            with pytest.raises(StartRefused, match="web_push.key_file: .*P-256") as e:
                build_web_push(core)
            assert str(bad) not in str(e.value) and text not in str(e.value)
    finally:
        core.close()


def test_the_config_table(tmp_path):
    base = {"config_version": 1, "storage": {"data_dir": str(tmp_path / "d")}}
    identity = {"origins": ["https://reader.example.org"], "public_base_url": "https://reader.example.org/api",
                "token_file": "/s/t", "hmac_key_file": "/s/h"}
    signer = {"manager_key_file": "/s/manager", "deployment_id": "0" * 32, "authority_revision": 1}
    table = {"enabled": True, "key_file": "/s/vapid", "subject": SUBJECT, "hosts": list(HOSTS)}

    def read(**kw):
        return parse({**base, "identity": identity, "signer": signer, "web_push": {**table, **kw}}).web_push
    assert read() == WebPushConfig(True, "/s/vapid", SUBJECT, HOSTS)
    assert read(subject="https://example.org/contact").subject == "https://example.org/contact"
    assert parse({**base, "identity": identity}).web_push is None
    assert parse({**base, "identity": identity, "web_push": {"enabled": False}}).web_push == WebPushConfig(False)
    with pytest.raises(ConfigError, match=r"\[web_push\] needs \[identity\]"):
        parse({**base, "web_push": table})
    for key in ("key_file", "subject", "hosts"):
        with pytest.raises(ConfigError, match=f"web_push.{key} is missing"):
            parse({**base, "identity": identity, "web_push": {k: v for k, v in table.items() if k != key}})
    with pytest.raises(ConfigError, match="another key's file"):
        read(key_file="/s/x/../manager")
    with pytest.raises(ConfigError, match="another key's file"):  # the offline leases' key
        parse({**base, "identity": identity, "leases": {"signing_key_file": "/s/vapid"}, "web_push": table})
    for subject in ("operator@example.org", "http://example.org", "mailto:", "mailto:a b@c", "https://"):
        with pytest.raises(ConfigError, match="web_push.subject"):
            read(subject=subject)
    for host in ("*", "*.", "*.org", "org", "localhost", "127.0.0.1", "10.0.0.1", "Push.example.org", "a.*.example.org",
                 "push.example.org:443", "https://push.example.org", "push.example.org/", "push.example.org.", "", "[::1]"):
        with pytest.raises(ConfigError, match="web_push.hosts"):
            read(hosts=["push.example.org", host])


def test_the_keygen_command_prints_only_public_values_and_replaces_nothing(tmp_path, capsys):
    from mecon_core.cli import main
    cfg = tmp_path / "c.toml"
    cfg.write_text(f'config_version = 1\n[storage]\ndata_dir = "{tmp_path / "data"}"\n')
    path = tmp_path / "vapid"
    assert main(["--config", str(cfg), "web-push", "keygen", str(path)]) == 0
    out = capsys.readouterr().out
    key, seed = webpush_send.load_key(str(path)), path.read_text()
    assert json.loads(out) == {"key_id": key.key_id, "public_key": key.public_key} and seed.strip() not in out
    assert os.stat(path).st_mode & 0o777 == 0o600
    assert main(["--config", str(cfg), "web-push", "keygen", str(path)]) == 1 and path.read_text() == seed
    assert main(["--config", str(cfg), "web-push", "keygen", str(tmp_path / "no" / "x")]) == 1
    assert base64.b64encode(bytes.fromhex(seed.strip())).decode() not in capsys.readouterr().err
