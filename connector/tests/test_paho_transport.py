"""PahoTransport with a stub client: a new client object per session, stale callbacks ignored."""

import pytest

from conftest import make_cfg
import mecon_connector.paho_transport as pt
from mecon_connector.transport import TransportError, Will


class StubClient:
    instances = []

    def __init__(self, *a, **k):
        self.k = k
        self.calls = []
        self.queued = []  # what a real client would resend on reconnect
        StubClient.instances.append(self)

    def __getattr__(self, name):
        def f(*a, **k):
            self.calls.append(name)
        return f

    def publish(self, topic, payload, qos, retain):
        self.queued.append(payload)
        return type("I", (), {"rc": 0, "mid": len(self.queued)})()


class Rec:
    def __init__(self):
        self.ev = []

    def on_connected(self, s, r): self.ev.append(("c", s, r))
    def on_disconnected(self, s): self.ev.append(("d", s))
    def on_acked(self, s, m): self.ev.append(("a", s, m))
    def on_message(self, s, t, p, r): self.ev.append(("m", s, t, p, r))


@pytest.fixture
def tr(monkeypatch):
    StubClient.instances = []
    monkeypatch.setattr(pt.mqtt, "Client", StubClient)
    t = pt.PahoTransport("cid", 30)
    t.callbacks = Rec()
    return t


BROKER = make_cfg().mqtt.brokers[0]
WILL = Will("t/s", b"x", 1, True)


def test_each_session_gets_a_fresh_client_and_the_old_one_is_stopped(tr):
    s1 = tr.connect(BROKER, WILL, [])
    first = StubClient.instances[-1]
    tr._connected = True
    tr.publish("t/up", b"in-doubt", 1, False)
    s2 = tr.connect(BROKER, WILL, [])
    second = StubClient.instances[-1]
    assert s2 != s1 and second is not first and len(StubClient.instances) == 2
    assert "loop_stop" in first.calls and "disconnect" in first.calls
    # what the first client still held is not reachable from the new session
    assert second.queued == []


def test_callbacks_of_a_dead_session_are_ignored(tr):
    s1 = tr.connect(BROKER, WILL, [])
    first = StubClient.instances[-1]
    tr.connect(BROKER, WILL, [])
    on_msg = first.on_message
    on_msg(None, None, type("M", (), {"topic": "t", "payload": b"late", "retain": False})())
    first.on_publish(None, None, 1, None, None)
    assert tr.callbacks.ev == []
    assert s1 != tr._session


def test_publish_without_a_live_session_is_refused_not_queued(tr):
    with pytest.raises(TransportError):
        tr.publish("t/up", b"x", 1, False)
    tr.connect(BROKER, WILL, [])
    with pytest.raises(TransportError):
        tr.publish("t/up", b"x", 1, False)  # connecting is not connected
    assert StubClient.instances[-1].queued == []


def test_library_reconnect_is_held_off_and_clean_session_set(tr):
    tr.connect(BROKER, WILL, [])
    c = StubClient.instances[-1]
    assert c.k["clean_session"] is True and c.k["protocol"] == pt.mqtt.MQTTv311
    assert "reconnect_delay_set" in c.calls


def test_each_session_uses_the_brokers_login_as_its_client_id(tr):
    """The broker contract refuses a client id that is not the login name."""
    from dataclasses import replace
    tr.connect(replace(BROKER, username="mecon-ab12cd34", password_file=None), WILL, [])
    assert StubClient.instances[-1].k["client_id"] == "mecon-ab12cd34"
    tr.connect(replace(BROKER, username=None), WILL, [])
    assert StubClient.instances[-1].k["client_id"] == "cid"  # no login: the configured id


def test_each_broker_of_two_logins_gets_its_own_login_as_client_id(tr):
    """No configured client id: every session takes its broker's login."""
    from dataclasses import replace
    t = pt.PahoTransport(None, 30)
    t.callbacks = Rec()
    for user in ("mecon-aaaa1111", "mecon-bbbb2222"):
        t.connect(replace(BROKER, username=user, password_file=None), WILL, [])
        assert StubClient.instances[-1].k["client_id"] == user
    with pytest.raises(TransportError):
        t.connect(replace(BROKER, username=None), WILL, [])  # nothing to use: refused, never generated


def test_a_paho_thread_that_ends_during_the_stop_does_not_end_the_bridge(monkeypatch):
    """paho's loop_stop raises AttributeError when its thread ends between its check and its join. The bridge must go on
    to its next session, and its shutdown must still count what it drops."""
    from conftest import Rig

    class Racing(StubClient):
        def loop_stop(self):
            self.calls.append("loop_stop")
            raise AttributeError("'NoneType' object has no attribute 'join'")

    StubClient.instances = []
    monkeypatch.setattr(pt.mqtt, "Client", Racing)
    rig = Rig()
    t = pt.PahoTransport("cid", 30)
    t.callbacks, rig.bridge.transport = rig.bridge, t
    rig.step(3)
    first = StubClient.instances[-1]
    first.on_connect_fail(None, None)
    rig.step(400, dt=1.0)
    assert "loop_stop" in first.calls and len(StubClient.instances) >= 2  # the session ended and another began
    last = StubClient.instances[-1]
    rig.bridge._up.append(object())
    rig.bridge.stop()
    assert "loop_stop" in last.calls
    assert rig.metrics.get("upstream_dropped_total", "shutdown") == 1 and rig.dev.closed
