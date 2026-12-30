"""Observed messages (``messaging.api.record_observed``): one message per packet hash whatever the order it is heard in,
``heard`` by observer, never a merge by text, and the ``message`` and ``conversation`` events (contracts/reader-api/v1,
``Message.packet_hash`` and ``Message.heard``). Every account, hash and text is made up."""
from __future__ import annotations

import itertools

import pytest

from devices_helpers import tx, unassign
from identity_helpers import rig  # noqa: F401
from mecon_core import migrations as migr
from mecon_core.messaging import api as messaging_api
from mecon_core.messaging import history
from test_history import MESSAGES, World, w  # noqa: F401 (w: a fixture)

H1, H2 = "7513DB074D65C222", "5353B646009147A1"
EVENTS = "/reader/events/read"


def hear(w: World, observer: str, *, key="a", text="hello", packet_hash=H1, at=0, **kw) -> str | None:  # noqa: F811
    args = {"device_id": w.dev[key], "identity_id": f"idn_{key}", "target_kind": "channel", "target_id": "public",
            "title": "Public", "text": text, "packet_hash": packet_hash, "observer_id": observer,
            "observed_at": w.now + at, "now": w.now, "sender_label": "Gus", **kw}
    return tx(w.c, messaging_api.record_observed, **args)


def sent(w: World, attempt="att_1", *, packet_hash=H1, at=0, text="hello", **kw) -> str | None:  # noqa: F811
    return w.record("a", text, target="public", target_kind="channel", title="Public", direction="outbound",
                    attempt_id=attempt, packet_hash=packet_hash, at=at, **kw)


def messages(w: World, who="alice") -> list[dict]:  # noqa: F811
    return w.post(who, MESSAGES, conversation_id=w.only(who)["id"]).json()["items"]


def cursor(w: World, who: str) -> str:  # noqa: F811
    return w.post(who, EVENTS, cursor=None, wait_s=0).json()["cursor"]


def events(w: World, who: str, after: str) -> list[tuple]:  # noqa: F811
    r = w.post(who, EVENTS, cursor=after, wait_s=0)
    assert r.status_code == 200, r.text
    return [(e["kind"], e["resource_id"]) for e in r.json()["events"]]


def kept(w: World) -> list[tuple]:  # noqa: F811
    return w.c.execute("SELECT m.packet_hash, m.direction, m.source_path, m.attempt_id, m.sender_label, m.text, m.observed_at, "
                       "c.last_activity_at, (SELECT group_concat(observer_id || '@' || observed_at) FROM (SELECT * FROM "
                       "messaging_observations o WHERE o.message_seq = m.seq ORDER BY observer_id)) FROM messaging_messages m "
                       "JOIN messaging_conversations c USING (conversation_id) ORDER BY m.packet_hash").fetchall()


# -- one message per hash ---------------------------------------------------------------------------------------------------

def test_a_packet_two_observers_heard_is_one_message(w):  # noqa: F811
    first = hear(w, "obs_1")
    assert hear(w, "obs_2") == first
    [m] = messages(w)
    assert (m["message_id"], m["packet_hash"], m["direction"], m["sender_label"]) == (first, H1, "inbound", "Gus")
    assert "heard" not in m  # the contract gives it to a message the Backend transmitted and to no other
    assert w.c.execute("SELECT count(*) FROM messaging_observations").fetchone() == (2,)


def test_the_same_text_under_another_hash_is_another_message(w):  # noqa: F811
    assert hear(w, "obs_1") != hear(w, "obs_1", packet_hash=H2)
    assert [m["packet_hash"] for m in messages(w)] == [H2, H1]


def test_a_message_with_no_packet_is_never_merged_by_its_text(w):  # noqa: F811
    held = w.record("a", "hello", target="public", target_kind="channel", title="Public")
    assert hear(w, "obs_1") != held and len(messages(w)) == 2


def test_a_hash_in_lowercase_is_the_same_packet_and_what_is_no_hash_is_refused(w):  # noqa: F811
    first = hear(w, "obs_1", packet_hash=H1.lower())
    assert hear(w, "obs_2") == first and sent(w, packet_hash=H1.lower()) == first
    assert [m["packet_hash"] for m in messages(w)] == [H1]
    for bad in ("", H1[:-1], H1 + "0", "G" * 16, H1 + "\n"):
        with pytest.raises(ValueError):
            hear(w, "obs_1", packet_hash=bad)


# -- any order --------------------------------------------------------------------------------------------------------------

def test_the_order_of_the_hearings_does_not_change_the_result(w):  # noqa: F811
    """Three hearings and the Backend's own transmission of the packet, in all 24 orders, each into its own hash."""
    steps = [lambda h: hear(w, "obs_1", packet_hash=h, at=5), lambda h: hear(w, "obs_2", packet_hash=h, at=3),
             lambda h: hear(w, "obs_1", packet_hash=h, at=4), lambda h: sent(w, "att_1", packet_hash=h, at=2)]
    outcomes = set()
    for n, order in enumerate(itertools.permutations(steps)):
        w.c.execute("DELETE FROM messaging_conversations")
        ids = {step(f"{n:016X}") for step in order}
        assert len(ids) == 1
        [row] = kept(w)
        outcomes.add(row[1:])
        assert messages(w)[0]["heard"]["count"] == 2
    assert outcomes == {("outbound", "backend", "att_1", None, "hello", w.now + 2, w.now + 2,
                         f"obs_1@{w.now + 4},obs_2@{w.now + 3}")}


def test_an_inbound_message_has_the_time_it_was_first_heard_in_either_order(w):  # noqa: F811
    hear(w, "obs_1", at=9), hear(w, "obs_2", at=1)
    hear(w, "obs_1", packet_hash=H2, at=1), hear(w, "obs_2", packet_hash=H2, at=9)
    assert [r[6:8] for r in kept(w)] == [(w.now + 1, w.now + 1)] * 2


# -- heard ------------------------------------------------------------------------------------------------------------------

def test_a_transmitted_message_says_how_many_observers_heard_it(w):  # noqa: F811
    sent(w)
    assert messages(w)[0]["heard"] == {"count": 0, "first_heard_at": None}
    hear(w, "obs_1", at=7), hear(w, "obs_2", at=5), hear(w, "obs_1", at=8)  # obs_1 hears it twice and is one observer
    heard = messages(w)[0]["heard"]
    assert heard["count"] == 2 and heard["first_heard_at"].endswith("Z")
    assert w.c.execute("SELECT min(observed_at) FROM messaging_observations").fetchone() == (w.now + 5,)


@pytest.mark.parametrize("kw", [{"attempt": None}, {"source_path": "ble"}])
def test_an_outbound_message_the_backend_did_not_transmit_has_no_heard(w, kw):  # noqa: F811
    sent(w, **kw)
    hear(w, "obs_1")
    assert "heard" not in messages(w)[0] and messages(w)[0]["packet_hash"] == H1


def test_a_message_that_has_an_attempt_keeps_it(w):  # noqa: F811
    assert sent(w, "att_1") == sent(w, "att_2")
    assert [m["attempt_id"] for m in messages(w)] == ["att_1"]


# -- whose it is ------------------------------------------------------------------------------------------------------------

def test_a_packet_two_users_devices_received_is_a_message_of_each(w):  # noqa: F811
    assert hear(w, "obs_1") != hear(w, "obs_1", key="b")
    assert len(messages(w, "alice")) == len(messages(w, "bram")) == 1


def test_a_hearing_after_a_reassignment_is_the_new_holders_and_changes_nothing_of_the_former_ones(w):  # noqa: F811
    old = hear(w, "obs_1", at=9)
    w.move("a", "dora")
    new = hear(w, "obs_2", at=1)
    assert new != old and [m["message_id"] for m in messages(w, "dora")] == [new]
    assert [(r[6], r[8]) for r in kept(w)] in ([(w.now + 9, f"obs_1@{w.now + 9}"), (w.now + 1, f"obs_2@{w.now + 1}")],
                                              [(w.now + 1, f"obs_2@{w.now + 1}"), (w.now + 9, f"obs_1@{w.now + 9}")])


def test_a_device_no_one_holds_records_nothing(w):  # noqa: F811
    unassign(w.c, w.dev["a"], w.now)
    assert hear(w, "obs_1") is None and kept(w) == []
    assert w.c.execute("SELECT count(*) FROM messaging_events WHERE kind IN ('message', 'conversation')").fetchone() == (0,)


# -- events -----------------------------------------------------------------------------------------------------------------

def test_a_new_message_is_told_to_its_holder_alone_and_a_hearing_that_shows_nothing_new_to_no_one(w):  # noqa: F811
    at = {who: cursor(w, who) for who in w.ref}
    hear(w, "obs_1", at=5)
    cid = w.only("alice")["id"]
    assert events(w, "alice", at["alice"]) == [("message", cid), ("conversation", cid)]
    assert [events(w, who, at[who]) for who in ("bram", "dora", "nora")] == [[], [], []]
    then = cursor(w, "alice")
    hear(w, "obs_2", at=6), hear(w, "obs_1", at=5)
    assert events(w, "alice", then) == []
    hear(w, "obs_3", at=1)  # heard earlier than was known: the message's time changes
    assert events(w, "alice", then) == [("message", cid), ("conversation", cid)]


def test_an_echo_of_a_transmitted_message_is_a_message_event(w):  # noqa: F811
    sent(w)
    cid, then = w.only("alice")["id"], cursor(w, "alice")
    hear(w, "obs_1")
    assert events(w, "alice", then) == [("message", cid)]


def test_the_events_of_a_device_stay_with_the_period_it_was_held_in(w):  # noqa: F811
    old, new = cursor(w, "alice"), cursor(w, "dora")
    hear(w, "obs_1")
    w.move("a", "dora")
    kinds = lambda who, after: [k for k, _ in events(w, who, after) if k in ("message", "conversation")]  # noqa: E731
    assert kinds("alice", old) == [] and kinds("dora", new) == []


# -- the schema -------------------------------------------------------------------------------------------------------------

def test_the_step_down_and_up_again_keeps_the_log_and_its_positions(w):  # noqa: F811
    messaging_api.append(w.c, "authorization_changed", None, "account", w.id["alice"], w.now)
    hear(w, "obs_1")
    messaging_api.append(w.c, "device_status", w.dev["a"], "device", w.dev["a"], w.now, holder_id=w.id["alice"])
    rows = "SELECT * FROM messaging_events WHERE kind IN ('device_status', 'authorization_changed') ORDER BY seq"
    schema = "SELECT name, sql FROM sqlite_master WHERE name LIKE 'messaging_events%' OR name LIKE 'messaging_obs%' ORDER BY name"
    log, before = w.c.execute(rows).fetchall(), w.c.execute(schema).fetchall()
    assert migr.down(w.c, messaging_api.MODULE, 7) == [8]
    assert w.c.execute("SELECT * FROM messaging_events ORDER BY seq").fetchall() == log
    unassign(w.c, w.dev["a"], w.now)  # another module's trigger still writes to the log
    assert len(w.c.execute(rows).fetchall()) > len(log)
    migr.up(w.c, messaging_api.MODULE)
    assert w.c.execute(schema).fetchall() == before
