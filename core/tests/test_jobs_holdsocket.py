"""The core's ``/gateway/ws`` endpoint (contracts/connector-hold/v1, sections 2 to 7) over a real core app: the
handshake's one refusal before accept (HTTP 403, no frame) for every kind of bad credential, both ways to present a
token and what is echoed, one agent per device, what an upload is answered, the frames that are skipped, the touch of
the token and a token revoked while its socket is open. The tokens are minted through the real tokens routes."""
from __future__ import annotations

import json
import logging
import threading
import time

import pytest
from starlette.testclient import TestClient, WebSocketDenialResponse
from starlette.websockets import WebSocketDisconnect

from broker_world import BACKEND_CREDENTIAL, FakeBroker, FakeLink, TestOnlyEnvelopes
from helpers import make_cfg
from identity_helpers import ORIGIN, BASE_URL, Clock, Recorder, Rig, key_file, token_file
from mecon_core.app import build_broker, create_app
from mecon_core.config import IdentityConfig
from mecon_core.identity import api as identity_api
from mecon_core.service import Core
from test_jobs_broker import broker_cfg, envelopes
from tokens_world import TokenWorld

DAY = 24 * 3600
RECHECK_S = 0.05
BAD = "mtk_" + "0" * 64  # of the secret's form, minted by nobody


@pytest.fixture
def w(tmp_path):
    clock = Clock()
    core = Core(make_cfg(tmp_path, broker=broker_cfg(tmp_path)), clock=clock).open()
    path, token = token_file(tmp_path)
    cfg = IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                         hmac_key_file=key_file(tmp_path))
    ident = identity_api.Identity(core, cfg, mailer=Recorder(), clock=clock, sweep_s=3600)

    def link(url, cfg, transport):
        b = FakeBroker(url.name)
        b.add_login("backend-test", BACKEND_CREDENTIAL, "backend", [])
        return FakeLink(b, transport)

    svc = build_broker(core, envelopes(), link=link)
    app = create_app(core, close_on_shutdown=False, identity=ident, broker=svc, hold_recheck_s=RECHECK_S)
    with TestClient(app) as client:
        w = TokenWorld(Rig(core, ident, client, token, clock, Recorder()))
        w.client, w.svc = client, svc
        yield w
        w.close()
    core.close()


def connect(w, token: str | None, *, header: bool = False, bridge: bool = True):
    if header:
        return w.client.websocket_connect("/gateway/ws", headers={"Authorization": f"Bearer {token}"},
                                          subprotocols=["mecon-bridge"] if bridge else None)
    protos = (["mecon-bridge"] if bridge else []) + ([f"bearer.{token}"] if token is not None else [])
    return w.client.websocket_connect("/gateway/ws", subprotocols=protos or None)


def refused_with_403(w, token, **kw):
    with pytest.raises(WebSocketDenialResponse) as e:
        with connect(w, token, **kw):
            pass
    assert e.value.status_code == 403
    assert e.value.content == b""


def within(fn, timeout: float = 5.0):
    """``fn()``, failing the test instead of hanging when nothing arrives (a client read has no timeout of its own)."""
    out: list = []

    def run():
        try:
            out.append(("ok", fn()))
        except BaseException as e:  # noqa: BLE001
            out.append(("raised", e))
    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(timeout)
    assert out, f"nothing arrived within {timeout} s"
    kind, value = out[0]
    if kind == "raised":
        raise value
    return value


def frame_of(ws) -> dict:
    return json.loads(within(ws.receive_text))


def closed_code(ws) -> int:
    with pytest.raises(WebSocketDisconnect) as e:
        within(ws.receive_text)
    return e.value.code


def released(w, device: str) -> bool:
    """The hold of ``device`` is gone (the server notices a close a moment after the client's)."""
    for _ in range(200):
        if device not in w.svc.hold.by_device:
            return True
        time.sleep(0.01)
    return False


def secret(w, who, cls, key) -> str:
    return w.device_token(who, cls, key)["secret"]


# -- the handshake -----------------------------------------------------------------------------------------------------

def test_every_bad_credential_is_one_403_before_accept(w):
    agent = w.agent()["secret"]
    good = secret(w, "nora", "connector", "a")
    revoked = w.device_token("nora", "connector", "a")
    assert w.revoke("nora", revoked["token"]["id"]).status_code == 200
    refused_with_403(w, None, bridge=True)                         # no token at all
    refused_with_403(w, BAD)                                       # unknown
    refused_with_403(w, BAD, header=True)
    refused_with_403(w, agent)                                     # an agent token opens no hold
    refused_with_403(w, agent, header=True)
    refused_with_403(w, revoked["secret"])                         # revoked
    refused_with_403(w, revoked["secret"], header=True)
    refused_with_403(w, good, bridge=False)                        # bearer.<token> without mecon-bridge
    refused_with_403(w, "not-a-secret", header=True)
    with pytest.raises(WebSocketDenialResponse):                   # a header that is not a Bearer one, no subprotocol
        with w.client.websocket_connect("/gateway/ws", headers={"Authorization": f"Basic {good}"}):
            pass


def test_an_expired_token_is_refused_before_accept(w):
    tok = secret(w, "nora", "bridge", "a")
    with connect(w, tok):
        pass
    w.rig.clock.advance(7 * DAY + 1)
    refused_with_403(w, tok)


def test_a_binding_that_no_longer_holds_is_refused_before_accept(w):
    tok = secret(w, "alice", "bridge", "a")  # alice holds device a as its assigned user
    with connect(w, tok):
        pass
    w.c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (w.dev["a"],))
    refused_with_403(w, tok)


def test_both_ways_to_present_a_token_are_accepted_and_only_mecon_bridge_is_echoed(w):
    tok = secret(w, "nora", "connector", "a")
    with connect(w, tok) as ws:                                    # the subprotocol pair
        assert ws.accepted_subprotocol == "mecon-bridge"
    with connect(w, tok, header=True) as ws:                       # the header, mecon-bridge offered too
        assert ws.accepted_subprotocol == "mecon-bridge"
    with connect(w, tok, header=True, bridge=False) as ws:         # the header alone: nothing selected
        assert ws.accepted_subprotocol is None
    with w.client.websocket_connect("/gateway/ws", headers={"Authorization": f"bearer {tok}"}) as ws:
        assert ws.accepted_subprotocol is None                     # the scheme is not case sensitive


def test_the_header_is_used_and_the_subprotocol_not_consulted(w):
    good = secret(w, "nora", "connector", "a")
    with pytest.raises(WebSocketDenialResponse):
        with w.client.websocket_connect("/gateway/ws", headers={"Authorization": f"Bearer {BAD}"},
                                        subprotocols=["mecon-bridge", f"bearer.{good}"]):
            pass
    with w.client.websocket_connect("/gateway/ws", headers={"Authorization": f"Bearer {good}"},
                                    subprotocols=["mecon-bridge", f"bearer.{BAD}"]) as ws:
        assert ws.accepted_subprotocol == "mecon-bridge"


def test_a_bridge_token_opens_the_hold_too(w):
    with connect(w, secret(w, "alice", "bridge", "a")) as ws:
        ws.send_text(json.dumps({"type": "iface_relay"}))
        ws.send_text(json.dumps({"type": "iface_hello", "ref": 1, "hello": {}}))
        assert frame_of(ws)["of"] == "iface_hello"


def test_the_token_is_never_logged(w, caplog):
    caplog.set_level(logging.DEBUG)
    tok = secret(w, "nora", "connector", "a")
    refused_with_403(w, BAD)
    with connect(w, tok) as ws:
        ws.send_text("not json")
        ws.send_text(json.dumps({"type": "iface_relay"}))
    assert tok not in caplog.text and BAD not in caplog.text


def test_the_token_is_touched_on_accept(w):
    minted = w.device_token("nora", "connector", "a")
    assert w.row(minted["token"]["id"])[2] is None
    with connect(w, minted["secret"]):
        assert w.row(minted["token"]["id"])[2] == int(w.rig.clock())
    refused_with_403(w, BAD)
    assert w.row(minted["token"]["id"])[2] == int(w.rig.clock())


# -- one agent per device ----------------------------------------------------------------------------------------------

def test_a_second_socket_for_a_held_device_is_refused_and_closed_1008(w):
    first, second = secret(w, "nora", "connector", "a"), secret(w, "alice", "bridge", "a")
    with connect(w, first) as one:
        with connect(w, second) as two:
            assert frame_of(two) == {"type": "refused", "reason": "another agent holds this device"}
            assert closed_code(two) == 1008
        one.send_text(json.dumps({"type": "iface_hello", "ref": 1, "hello": {}}))
        assert frame_of(one)["of"] == "iface_hello"  # the first agent keeps its hold
    assert released(w, w.dev["a"])
    with connect(w, second) as again:                  # released when the socket closed
        again.send_text(json.dumps({"type": "iface_hello", "ref": 1, "hello": {}}))
        assert frame_of(again)["of"] == "iface_hello"


def test_two_devices_are_held_at_once(w):
    with connect(w, secret(w, "nora", "connector", "a")) as one, connect(w, secret(w, "sam", "connector", "c")) as two:
        for ws in (one, two):
            ws.send_text(json.dumps({"type": "iface_hello", "ref": 7, "hello": {}}))
            assert frame_of(ws)["ref"] == 7


# -- uploads -----------------------------------------------------------------------------------------------------------

def test_iface_relay_arms_the_hold_and_a_forged_result_is_refused(w):
    forged = TestOnlyEnvelopes.answer(w.dev["a"], {"request_id": "r-1", "ok": True}, key=b"not the device").decode()
    with connect(w, secret(w, "nora", "connector", "a")) as ws:
        ws.send_text(json.dumps({"type": "iface_result", "ref": 1, "message": forged}))
        assert frame_of(ws) == {"type": "iface_ack", "of": "iface_result", "ref": 1,
                                "outcome": "refused: not relaying"}
        ws.send_text(json.dumps({"type": "iface_relay"}))
        ws.send_text(json.dumps({"type": "iface_result", "ref": 2, "message": forged}))
        assert frame_of(ws) == {"type": "iface_ack", "of": "iface_result", "ref": 2, "outcome": "refused: unverified"}
        assert w.svc.hold.holds() == [w.dev["a"]]
    assert released(w, w.dev["a"])


def test_a_hello_is_answered_from_the_transport(w):
    with connect(w, secret(w, "nora", "connector", "a")) as ws:
        ws.send_text(json.dumps({"type": "iface_hello", "ref": 3, "hello": {"node_key": "ab" * 32}}))
        assert frame_of(ws) == {"type": "iface_ack", "of": "iface_hello", "ref": 3,
                                "outcome": "refused: no v1 device on record"}


def test_garbage_frames_are_skipped_and_the_socket_stays_open(w):
    with connect(w, secret(w, "nora", "connector", "a")) as ws:
        for junk in ("not json", "[1, 2]", "42", "null", json.dumps({"no": "type"}), json.dumps({"type": 5}),
                     json.dumps({"type": "something_new"})):
            ws.send_text(junk)
        ws.send_bytes(b"\x00\x01")
        ws.send_text(json.dumps({"type": "iface_hello", "ref": 9, "hello": {}}))
        assert frame_of(ws)["ref"] == 9  # the first answer: nothing before it, the socket still serves


def test_a_failing_upload_is_logged_and_the_socket_stays(w, monkeypatch, caplog):
    real = w.svc.hold.upload

    def boom(hold_id, frame):
        if frame.get("ref") == 1:
            raise RuntimeError("test: handler error")
        return real(hold_id, frame)
    monkeypatch.setattr(w.svc.hold, "upload", boom)
    with connect(w, secret(w, "nora", "connector", "a")) as ws:
        ws.send_text(json.dumps({"type": "iface_hello", "ref": 1, "hello": {}}))
        ws.send_text(json.dumps({"type": "iface_hello", "ref": 2, "hello": {}}))
        assert frame_of(ws)["ref"] == 2


# -- revocation --------------------------------------------------------------------------------------------------------

def test_a_token_revoked_while_the_socket_is_open_ends_it_with_the_frame_and_1008(w):
    minted = w.device_token("nora", "connector", "a")
    with connect(w, minted["secret"]) as ws:
        ws.send_text(json.dumps({"type": "iface_relay"}))
        assert w.revoke("nora", minted["token"]["id"]).status_code == 200
        assert released(w, w.dev["a"])  # within the recheck interval (the frames wait in the client's queue)
        assert frame_of(ws) == {"type": "refused", "reason": "connector token revoked"}
        assert closed_code(ws) == 1008
    assert released(w, w.dev["a"])
    refused_with_403(w, minted["secret"])


def test_a_token_whose_binding_ends_is_revoked_on_its_open_socket(w):
    tok = secret(w, "alice", "bridge", "a")
    with connect(w, tok) as ws:
        w.c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (w.dev["a"],))
        assert released(w, w.dev["a"])
        assert frame_of(ws) == {"type": "refused", "reason": "connector token revoked"}
        assert closed_code(ws) == 1008


def test_a_token_that_still_holds_is_not_revoked(w):
    tok = secret(w, "nora", "connector", "a")
    with connect(w, tok) as ws:
        time.sleep(RECHECK_S * 8)  # several rechecks
        ws.send_text(json.dumps({"type": "iface_hello", "ref": 1, "hello": {}}))
        assert frame_of(ws)["ref"] == 1


def test_without_broker_config_the_path_is_not_served(tmp_path):
    core = Core(make_cfg(tmp_path), clock=lambda: 1_800_000_000).open()
    try:
        with TestClient(create_app(core, close_on_shutdown=False)) as client:
            with pytest.raises(Exception):
                with client.websocket_connect("/gateway/ws", subprotocols=["mecon-bridge", f"bearer.{BAD}"]):
                    pass
    finally:
        core.close()
