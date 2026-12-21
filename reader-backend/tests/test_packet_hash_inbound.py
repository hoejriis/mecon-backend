"""The fake world's rule for the packet hash of an inbound message (Reader API draft 26).

The facade passes `packet_hash` through on a message unchanged; the world models a Backend that received the packet:
a packet heard again is the same message, a different packet is another one, and a message the Backend holds no packet
for has no hash. The published cases `packethash-01` to `packethash-03` replay the rule through the facade.
"""
import asyncio
import json
from pathlib import Path

from mecon_reader_backend.fakes import build
from mecon_reader_backend.fakes.push import receive_message
from replay import WORLDS

VECTORS = json.loads((Path(__file__).resolve().parents[2] / "contracts" / "reader-api" / "v1" / "packet-hash-vectors.json").read_text())
HASHES = [v["packet_hash"] for v in VECTORS["vectors"]]


def _world():
    w, _, core = build(WORLDS["worlds"]["unread-initial-mark"])
    return w, core


def _arrive(w, text, packet_hash):
    receive_message(w, "nina_id", text, channel="public", sender_label="Gus (synthetic)", packet_hash=packet_hash)


def _messages(w):
    return [m for m in w.messages if m.packet_hash is not None]


def test_an_inbound_message_carries_the_hash_of_its_packet():
    w, _ = _world()
    _arrive(w, "one (synthetic)", HASHES[0])
    (m,) = _messages(w)
    assert m.direction == "inbound" and m.packet_hash == HASHES[0]


def test_the_same_packet_heard_again_adds_no_message_and_another_packet_does():
    w, _ = _world()
    before = len(w.messages)
    _arrive(w, "one (synthetic)", HASHES[0])
    _arrive(w, "one (synthetic)", HASHES[0])
    assert len(w.messages) == before + 1
    _arrive(w, "two (synthetic)", HASHES[1])
    assert len(w.messages) == before + 2
    assert [m.packet_hash for m in _messages(w)] == [HASHES[0], HASHES[1]]


def test_a_message_with_no_packet_has_no_hash_and_is_never_merged():
    w, _ = _world()
    before = len(w.messages)
    receive_message(w, "nina_id", "a (synthetic)", channel="public", sender_label="Gus (synthetic)")
    receive_message(w, "nina_id", "a (synthetic)", channel="public", sender_label="Gus (synthetic)")
    assert len(w.messages) == before + 2 and not _messages(w)


def test_the_core_answer_names_the_hash_only_where_there_is_one():
    w, core = _world()
    _arrive(w, "one (synthetic)", HASHES[0])
    u = w.users["nina"]
    answers = [core._message(u, m) for m in w.messages]
    assert [a["packet_hash"] for a in answers if "packet_hash" in a] == [HASHES[0]]
    assert sum(1 for a in answers if "packet_hash" not in a) == len(w.messages) - 1
