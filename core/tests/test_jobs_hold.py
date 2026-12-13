"""The hold transport (``mecon_core.jobs.hold``; contracts/connector-hold/v1, sections 2.5, 3 to 6), in process: fake
sockets and agents, the test envelopes, a hand-driven clock and a recording sink.

Covered: one agent per device, never a takeover; nothing sent before ``iface_relay``; presence on arm and on close; the
stored bytes written as they are, one request in flight with the 8 s fallback; no resend without an explicit retry,
and a retry sending the first send's bytes; a close after a send reporting nothing; a revoke refusing and closing 1008;
answers verified, deduplicated and handed to the sink; forged, malformed and unarmed uploads acked ``refused``; events
refused while no event is opened; a hello for another device refused.
"""
from __future__ import annotations

from hold_world import NODE_KEY, HoldWorld
from mecon_core.jobs.hold import ANOTHER_AGENT, REQ_GAP_S, REVOKED

DEV = "dev_1"
ACK = ("dlv_1", "rq-1")


def answer_of(request_id: str) -> dict:
    return {"request_id": request_id, "job_number": 1, "status": "ok"}


def test_second_agent_refused_and_closed_never_a_takeover():
    w = HoldWorld()
    first = w.hold(DEV)
    second = w.hold(DEV)
    assert second.hold_id is None
    assert second.socket.frames == [{"type": "refused", "reason": ANOTHER_AGENT}]
    assert second.socket.closed == (1008, "refused")
    assert first.socket.closed is None
    assert w.transport.route(DEV) == (first.hold_id, None)


def test_a_device_is_free_again_once_its_socket_closes():
    w = HoldWorld()
    w.hold(DEV).close()
    again = w.hold(DEV)
    assert again.hold_id is not None and again.socket.closed is None


def test_nothing_is_routed_or_sent_before_iface_relay():
    w = HoldWorld()
    agent = w.hold(DEV, arm=False)
    assert w.transport.route(DEV) == (None, "no_hold")
    assert w.transport.holds() == []
    assert w.transport.send(DEV, "rq-1", b"{}", ACK) == {"outcome": "refused", "reason": "no_hold"}
    assert agent.requests() == [] and w.sink.of("presence") == []
    agent.upload({"type": "iface_relay"})
    assert w.transport.route(DEV) == (agent.hold_id, None)
    assert w.transport.holds() == [DEV]


def test_presence_online_on_arm_offline_on_close():
    w = HoldWorld()
    agent = w.hold(DEV)
    agent.upload({"type": "iface_relay"})  # idempotent: one presence only
    assert w.sink.of("presence") == [("presence", DEV, True, "connector", "hold")]
    agent.close()
    assert w.sink.of("presence")[-1] == ("presence", DEV, False, "connector", "hold")
    assert w.transport.route(DEV) == (None, "no_hold")


def test_stored_bytes_written_unchanged_and_accepted_once_queued():
    w = HoldWorld()
    agent = w.hold(DEV)
    payload = b'{"mecon_auth":1,"body":"{\\"v\\":1,\\"id\\":\\"rq-1\\"}"}'
    out = w.transport.send(DEV, "rq-1", payload, ACK)
    assert out == {"outcome": "relayed", "hold": agent.hold_id}
    assert agent.requests() == [{"type": "iface_req", "id": "rq-1", "wire": payload.decode()}]
    assert w.sink.of("accepted") == [("accepted", ACK)]
    assert w.sink.of("answer") == []  # acceptance is never a device answer


def test_one_request_in_flight_until_answered_or_8_s():
    w = HoldWorld()
    agent = w.hold(DEV)
    assert w.transport.send(DEV, "rq-1", b"{}", ACK)["outcome"] == "relayed"
    assert w.transport.send(DEV, "rq-2", b"{}", ACK) == {"outcome": "refused", "reason": "hold_busy"}
    w.clock.t += REQ_GAP_S - 1
    assert w.transport.send(DEV, "rq-2", b"{}", ACK)["reason"] == "hold_busy"
    w.clock.t += 1
    assert w.transport.send(DEV, "rq-2", b"{}", ACK)["outcome"] == "relayed"
    # answered: the next goes at once
    assert agent.answer(answer_of("rq-2"))["outcome"] == "recorded"
    assert w.transport.send(DEV, "rq-3", b"{}", ACK)["outcome"] == "relayed"
    assert [r["id"] for r in agent.requests()] == ["rq-1", "rq-2", "rq-3"]


def test_an_answer_to_another_request_does_not_free_the_hold():
    w = HoldWorld()
    agent = w.hold(DEV)
    w.transport.send(DEV, "rq-1", b"{}", ACK)
    agent.answer(answer_of("rq-9"))
    assert w.transport.send(DEV, "rq-2", b"{}", ACK)["reason"] == "hold_busy"


def test_no_resend_without_retry_and_a_retry_sends_the_first_bytes():
    w = HoldWorld()
    agent = w.hold(DEV)
    w.transport.send(DEV, "rq-1", b'{"first":1}', ACK)
    agent.answer(answer_of("rq-1"))
    assert w.transport.send(DEV, "rq-1", b'{"first":1}', ACK) == {"outcome": "refused", "reason": "already_sent"}
    out = w.transport.send(DEV, "rq-1", b'{"other":2}', ACK, retry=True)
    assert out["outcome"] == "relayed"
    assert [r["wire"] for r in agent.requests()] == ['{"first":1}', '{"first":1}']


def test_a_close_after_a_send_reports_nothing():
    w = HoldWorld()
    agent = w.hold(DEV)
    w.transport.send(DEV, "rq-1", b"{}", ACK)
    before = list(w.sink.calls)
    agent.close()
    after = w.sink.calls[len(before):]
    assert after == [("presence", DEV, False, "connector", "hold")]  # no answer, no failure
    assert w.transport.counts.get("closed_unanswered") == 1
    assert w.transport.send(DEV, "rq-2", b"{}", ACK) == {"outcome": "refused", "reason": "no_hold"}


def test_a_closed_socket_is_refused_hold_closed():
    w = HoldWorld()
    agent = w.hold(DEV)
    agent.socket.closed = (1006, "")
    assert w.transport.send(DEV, "rq-1", b"{}", ACK) == {"outcome": "refused", "reason": "hold_closed"}
    assert w.sink.of("accepted") == []
    # nothing was sent, so the same request may go later without a retry
    agent.close()
    fresh = w.hold(DEV)
    assert w.transport.send(DEV, "rq-1", b"{}", ACK)["outcome"] == "relayed"
    assert fresh.requests()[0]["id"] == "rq-1"


def test_bytes_a_device_link_cannot_carry_are_refused():
    w = HoldWorld()
    w.hold(DEV)
    assert w.transport.send(DEV, "rq-1", b"a\nb", ACK)["reason"] == "bad_bytes"
    assert w.transport.send(DEV, "rq-2", b"x" * 4097, ACK)["reason"] == "bad_bytes"
    assert w.transport.send(DEV, "rq-3", b"\xff", ACK)["reason"] == "bad_bytes"
    assert w.transport.send(DEV, "rq-4", b"x" * 4096, ACK)["outcome"] == "relayed"


def test_revoke_refuses_closes_1008_and_releases():
    w = HoldWorld()
    agent = w.hold(DEV)
    w.transport.revoke(agent.hold_id)
    assert agent.socket.frames[-1] == {"type": "refused", "reason": REVOKED}
    assert agent.socket.closed == (1008, "revoked")
    assert w.transport.route(DEV) == (None, "no_hold")
    assert w.sink.of("presence")[-1][2] is False


def test_answers_are_verified_deduplicated_and_handed_to_the_sink():
    w = HoldWorld()
    agent = w.hold(DEV)
    w.transport.send(DEV, "rq-1", b"{}", ACK)
    ack = agent.answer(answer_of("rq-1"))
    assert ack == {"type": "iface_ack", "of": "iface_result", "ref": 1, "outcome": "recorded"}
    assert w.sink.of("answer") == [("answer", {**answer_of("rq-1"), "signed_by": DEV})]
    assert agent.answer(answer_of("rq-1"))["outcome"] == "duplicate"
    assert len(w.sink.of("answer")) == 1


def test_forged_malformed_and_unarmed_results_are_refused():
    w = HoldWorld()
    agent = w.hold(DEV)
    assert agent.answer(answer_of("rq-1"), key=b"not the device")["outcome"] == "refused: unverified"
    assert agent.upload({"type": "iface_result", "message": ""})["outcome"] == "refused: invalid frame"
    assert agent.upload({"type": "iface_result", "message": "x" * 8193})["outcome"] == "refused: invalid frame"
    assert agent.upload({"type": "iface_result"})["outcome"] == "refused: invalid frame"
    other = HoldWorld()
    idle = other.hold(DEV, arm=False)
    assert idle.answer(answer_of("rq-1"))["outcome"] == "refused: not relaying"
    assert w.sink.of("answer") == [] and other.sink.of("answer") == []


def test_another_devices_answer_is_refused():
    w = HoldWorld()
    agent = w.hold(DEV)
    from broker_world import TestOnlyEnvelopes
    signed = TestOnlyEnvelopes.answer("dev_2", answer_of("rq-1")).decode()
    assert agent.upload({"type": "iface_result", "message": signed})["outcome"] == "refused: unverified"


def test_events_refused_until_events_are_opened():
    w = HoldWorld()
    agent = w.hold(DEV)
    assert agent.upload({"type": "iface_event", "stream": "Bad", "message": "{}"})["outcome"] == "refused: invalid stream"
    assert agent.upload({"type": "iface_event", "stream": "result", "message": "{}"})["outcome"] == "refused: invalid stream"
    assert agent.upload({"type": "iface_event", "stream": "obs", "message": "{}"})["outcome"] == \
        "refused: events are not opened yet"
    assert w.sink.of("event") == []


def test_hello_recorded_for_the_enrolled_key_refused_for_another():
    w = HoldWorld(node_keys={"dev_new": None})
    agent = w.hold(DEV)
    assert agent.upload({"type": "iface_hello", "hello": {"node_key": NODE_KEY.upper()}})["outcome"] == "recorded"
    assert agent.upload({"type": "iface_hello", "hello": {"node_key": "cd" * 32}})["outcome"] == \
        "refused: another device"
    assert agent.upload({"type": "iface_hello", "hello": "x"})["outcome"] == "refused: not a hello"
    unknown = w.hold("dev_new")
    assert unknown.upload({"type": "iface_hello", "hello": {}})["outcome"] == "refused: no v1 device on record"


def test_unknown_and_status_frames_get_no_ack_and_keep_the_socket():
    w = HoldWorld()
    agent = w.hold(DEV)
    assert agent.upload({"type": "heartbeat"}) is None
    assert agent.upload({"type": "status", "online": True}) is None
    assert agent.socket.closed is None
    assert w.transport.counts.get("unknown_type") == 1
