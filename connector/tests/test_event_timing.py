"""[log] event_timing: one opt-in line per uploaded event on the hold transport, with a hash of the exact message
text, the stream, the boot epoch, the times it was read, sent and acknowledged, and the outcome. Never the text."""
import hashlib
import json
import re

import pytest

from fakes.fake_hold_server import FakeHoldServer
from hold_rig import HoldRig, hold_cfg
from mecon_connector.config import ConfigError, parse

WALL0 = 1_765_000_000.0  # the fake host clock follows the rig's loop clock from here
ISO_MS = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
ON = {"event_timing": True}


@pytest.fixture
def mk(tmp_path):
    rigs = []

    def make(**kw):
        sub = tmp_path / f"r{len(rigs)}"
        sub.mkdir()
        r = HoldRig(sub, **kw)
        r.bridge._wall = lambda: WALL0 + r.clock()
        rigs.append(r)
        return r

    yield make
    for r in rigs:
        r.close()


def frames(conn, typ):
    return [f for f in conn.parsed() if f.get("type") == typ]


def ack(conn, of, ref, outcome):
    conn.send({"type": "iface_ack", "of": of, "ref": ref, "outcome": outcome})


def lines(r, event="event_timing"):
    out = []
    for ln in r.logbuf.getvalue().splitlines():
        rec = json.loads(ln)
        if rec.get("event") == event:
            out.append(rec)
    return out


def h16(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:16]


# ---- config ----------------------------------------------------------------------------------


def _hold_raw(tmp_path, **log):
    tok = tmp_path / "tok"
    tok.write_text("t\n")
    tok.chmod(0o600)
    raw = {
        "transport": "hold",
        "device": {"mode": "companion", "select": {"by_id": "usb-X-*"}},
        "hold": {"base_url": "https://backend.example.test", "token_file": str(tok)},
    }
    if log:
        raw["log"] = log
    return raw


def test_config_default_is_off(tmp_path):
    assert parse(_hold_raw(tmp_path)).event_timing is False
    assert parse(_hold_raw(tmp_path, level="info")).event_timing is False


def test_config_true_turns_it_on(tmp_path):
    assert parse(_hold_raw(tmp_path, event_timing=True)).event_timing is True


@pytest.mark.parametrize("bad", ["true", 1, "yes"])
def test_config_a_non_boolean_is_refused(tmp_path, bad):
    with pytest.raises(ConfigError) as e:
        parse(_hold_raw(tmp_path, event_timing=bad))
    assert "log.event_timing" in " | ".join(e.value.problems)


def test_config_true_with_the_mqtt_transport_is_refused():
    raw = {
        "device": {"mode": "companion", "select": {"by_id": "usb-X-*"}},
        "mqtt": {"client_id": "c1", "topic_root": "a/b", "brokers": [{"host": "h.invalid"}]},
        "log": {"event_timing": True},
    }
    with pytest.raises(ConfigError) as e:
        parse(raw)
    assert "log.event_timing" in " | ".join(e.value.problems)
    raw["log"]["event_timing"] = False
    assert parse(raw).event_timing is False


# ---- off -------------------------------------------------------------------------------------


def test_off_writes_no_timing_line(mk):
    r = mk()
    conn = r.up()
    r.dev.say(r.dev.event("health"))
    r.wait(lambda: len(frames(conn, "iface_event")) == 1)
    ack(conn, "iface_event", frames(conn, "iface_event")[0]["ref"], "kept")
    r.wait(lambda: r.m("hold_acks_total", "accepted") == 1)
    r.jump(60)
    assert lines(r) == []
    assert r.bridge._timing == {}


# ---- on --------------------------------------------------------------------------------------


def test_on_one_line_per_event_with_every_field(mk):
    r = mk(log=ON)
    conn = r.up()
    evs = [r.dev.event("health"), r.dev.event("power_state")]
    r.dev.say(evs[0])
    r.wait(lambda: len(frames(conn, "iface_event")) == 1)
    r.clock.advance(0.25)
    r.dev.say(evs[1])
    r.wait(lambda: len(frames(conn, "iface_event")) == 2)
    refs = [f["ref"] for f in frames(conn, "iface_event")]
    r.clock.advance(1.5)
    ack(conn, "iface_event", refs[0], "kept")
    ack(conn, "iface_event", refs[1], "duplicate")
    r.wait(lambda: len(lines(r)) == 2)
    got = lines(r)
    assert [g["outcome"] for g in got] == ["accepted", "duplicate"]
    for g, ev, stream in zip(got, evs, ["health", "power_state"]):
        assert set(g) == {"ts", "level", "event", "msg_hash", "stream", "epoch", "read_at", "sent_at", "ack_at", "outcome"}
        assert g["level"] == "info"
        assert g["msg_hash"] == h16(ev)  # what a Backend computes from the uploaded `message`
        assert g["stream"] == stream
        assert g["epoch"] == r.dev.epoch
        for k in ("read_at", "sent_at", "ack_at"):
            assert ISO_MS.match(g[k]), (k, g[k])
        assert g["read_at"] <= g["sent_at"] <= g["ack_at"]
    # the ack came 1.5 s after the second event was sent, measured on the host clock
    assert got[1]["ack_at"] > got[1]["sent_at"]
    # the hash is over the exact text the Backend got
    up = frames(conn, "iface_event")
    assert [h16(f["message"].encode()) for f in up] == [g["msg_hash"] for g in got]


def test_on_a_refused_ack_logs_refused_with_the_backend_text(mk):
    r = mk(log=ON)
    conn = r.up()
    r.dev.say(r.dev.event("health"))
    r.wait(lambda: len(frames(conn, "iface_event")) == 1)
    ack(conn, "iface_event", frames(conn, "iface_event")[0]["ref"], "refused: forged or replayed" + "x" * 100)
    r.wait(lambda: len(lines(r)) == 1)
    g = lines(r)[0]
    assert g["outcome"] == "refused" and g["ack_at"] is not None
    assert g["detail"].startswith("refused: forged or replayed") and len(g["detail"]) == 64


def test_on_no_ack_within_the_wait_logs_ack_timeout_and_a_late_ack_is_still_counted(mk):
    r = mk(log=ON)
    conn = r.up()
    r.dev.say(r.dev.event("health"))
    r.wait(lambda: len(frames(conn, "iface_event")) == 1)
    r.jump(29.0)
    assert lines(r) == []
    r.jump(1.5)
    got = lines(r)
    assert len(got) == 1 and got[0]["outcome"] == "ack_timeout"
    assert got[0]["sent_at"] is not None and got[0]["ack_at"] is None
    ack(conn, "iface_event", frames(conn, "iface_event")[0]["ref"], "kept")
    r.wait(lambda: r.m("hold_acks_total", "accepted") == 1)
    r.settle()
    assert len(lines(r)) == 1  # the late ack is counted, and logs no second line


def test_on_a_session_that_ends_before_the_ack_logs_uncertain(mk):
    r = mk(log=ON)
    conn = r.up()
    r.dev.say(r.dev.event("health"))
    r.wait(lambda: len(frames(conn, "iface_event")) == 1)
    conn.close(1011, "")
    r.wait(lambda: r.bridge._state != "connected")
    got = lines(r)
    assert len(got) == 1 and got[0]["outcome"] == "uncertain" and got[0]["ack_at"] is None
    assert r.bridge._timing == {}


def test_on_an_event_while_the_hold_is_down_logs_not_sent(mk):
    r = mk(log=ON)
    r.up()
    r.server.http_status = 503
    r.server.current().close(1011, "")
    r.wait(lambda: r.bridge._state == "idle")
    ev = r.dev.event("health")
    r.dev.say(ev)
    r.wait(lambda: r.m("upstream_dropped_total", "socket_down") == 1)
    got = lines(r)
    assert len(got) == 1
    g = got[0]
    assert g["outcome"] == "not_sent" and g["msg_hash"] == h16(ev)
    assert ISO_MS.match(g["read_at"]) and g["sent_at"] is None and g["ack_at"] is None


def test_on_results_and_the_hello_write_no_timing_line(mk):
    r = mk(log=ON)
    conn = r.up()
    ack(conn, "iface_hello", frames(conn, "iface_hello")[0]["ref"], "recorded")
    r.wait(lambda: r.m("hold_acks_total", "accepted") == 1)
    rid = "r-1"
    r.dev.reply_hook = lambda m: json.dumps(
        {"v": 1, "id": json.loads(json.loads(m)["body"])["id"], "op": "status.get", "status": "ok",
         "usig_boot": r.dev.epoch, "usig_seq": r.dev._next_seq(), "result": {}, "usig": "U1lOVEhFVElD"},
        separators=(",", ":")).encode()
    body = json.dumps({"v": 1, "id": rid, "op": "status.get"}, separators=(",", ":"))
    wire = json.dumps({"mecon_auth": 1, "issuer": "<issuer>", "sig": "<sig>", "body": body}, separators=(",", ":"))
    conn.send({"type": "iface_req", "id": rid, "wire": wire})
    r.wait(lambda: len(frames(conn, "iface_result")) == 1)
    ack(conn, "iface_result", frames(conn, "iface_result")[0]["ref"], "status.get: ok")
    r.wait(lambda: r.m("hold_acks_total", "accepted") == 2)
    r.jump(60)
    assert lines(r) == []


def test_no_line_carries_the_frame_content(mk):
    r = mk(log=ON)
    conn = r.up()
    secret_text = "Meet at the north gate"
    ev = r.dev.event("health", data={"text": secret_text, "note": "plain words here"})
    r.dev.say(ev)
    r.wait(lambda: len(frames(conn, "iface_event")) == 1)
    ack(conn, "iface_event", frames(conn, "iface_event")[0]["ref"], "kept")
    r.wait(lambda: len(lines(r)) == 1)
    r.jump(60)
    log = r.logbuf.getvalue()
    text_hex = secret_text.encode().hex()
    for needle in (secret_text, "north gate", "plain words", text_hex, ev.hex(), "U1lOVEhFVElD", "usig"):
        assert needle not in log, needle
    # no 8-character slice of the message's hex appears either, upper or lower case
    full = ev.hex()
    for i in range(0, len(full) - 8, 2):
        chunk = full[i:i + 8]
        if chunk == h16(ev)[:8]:
            continue
        assert chunk not in log.lower(), chunk


def test_on_the_map_of_unacked_events_is_bounded_like_the_pending_refs(mk, monkeypatch):
    import mecon_connector.hold as hold

    monkeypatch.setattr(hold, "MAX_PENDING_REFS", 3)
    r = mk(log=ON)
    conn = r.up()
    evs = [r.dev.event("health") for _ in range(4)]
    for ev in evs:
        r.dev.say(ev)
    r.wait(lambda: len(frames(conn, "iface_event")) == 4)
    assert len(r.bridge._timing) == 3
    got = lines(r)
    # only events are timed: the fourth pushes the first one's timing out, logged as uncertain
    assert [g["outcome"] for g in got] == ["uncertain"] and got[0]["msg_hash"] == h16(evs[0])
