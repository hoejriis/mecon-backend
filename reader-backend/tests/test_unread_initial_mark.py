"""The fake world's rule for a caller with no read mark (Reader API draft 25, the initial read mark).

A conversation with no read mark reads as marked up to the newest row that existed at the caller's first sign-in. A
seeded row with no `read` flag predates it; a row with an explicit flag and every row that arrives later are counted
as before; a mark the caller has set always takes precedence. The published cases `unread-01` and `unread-02` replay
the same rule through the facade; these tests pin what the cases leave open.
"""
import pytest

from mecon_reader_backend.fakes import build
from mecon_reader_backend.fakes.push import receive_message
from replay import WORLDS

NEW = "unread-initial-mark"
OLD_WORLDS = [n for n in WORLDS["worlds"] if n != NEW and WORLDS["worlds"][n].get("messages")]


def _channel(w, user="nina"):
    (conv,) = [c for c in w.user_conversations(w.users[user]) if c.key[0] == "channel"]
    return conv


def _arrive(w, text="newer (synthetic)"):
    receive_message(w, "nina_id", text, channel="public", sender_label="Gus (synthetic)")


def test_older_rows_are_not_unread_before_or_after_the_first_sign_in():
    w, _, _ = build(WORLDS["worlds"][NEW])
    conv = _channel(w)
    assert sum(1 for m in w.messages if m.conv_key == conv.key) >= 3  # the world really holds older rows
    assert conv.read_mark == -1  # and no mark
    assert w.unread(conv) == 0
    w.mint_session("nina")
    assert w.unread(conv) == 0


def test_a_row_that_arrives_after_the_first_sign_in_is_unread():
    w, _, _ = build(WORLDS["worlds"][NEW])
    w.mint_session("nina")
    conv = _channel(w)
    _arrive(w)
    assert w.unread(conv) == 1
    _arrive(w, "newer still (synthetic)")
    assert w.unread(conv) == 2


def test_a_later_sign_in_does_not_move_the_initial_mark():
    w, _, _ = build(WORLDS["worlds"][NEW])
    w.mint_session("nina")
    conv = _channel(w)
    _arrive(w)
    w.mint_session("nina")
    assert w.unread(conv) == 1


def test_a_mark_the_caller_set_takes_precedence_over_the_initial_mark():
    w, _, _ = build(WORLDS["worlds"][NEW])
    w.mint_session("nina")
    conv = _channel(w)
    _arrive(w)
    _arrive(w, "newer still (synthetic)")
    rows = sorted((m for m in w.messages if m.conv_key == conv.key), key=lambda m: m.seq)
    conv.read_mark = rows[-2].seq  # read up to the first new row
    assert w.unread(conv) == 1
    conv.read_mark = rows[-1].seq
    assert w.unread(conv) == 0


def test_the_fake_never_caps_so_no_answer_carries_unread_count_capped():
    w, _, core = build(WORLDS["worlds"][NEW])
    w.mint_session("nina")
    for i in range(30):
        _arrive(w, f"newer {i} (synthetic)")
    shape = core._conversation(w.users["nina"], _channel(w))
    assert shape["unread_count"] == 30
    assert "unread_count_capped" not in shape


@pytest.mark.parametrize("name", OLD_WORLDS)
def test_existing_worlds_count_exactly_as_before(name):
    """Their rows carry explicit `read` flags, so the initial mark never covers one: the count is the old rule's."""
    w, _, _ = build(WORLDS["worlds"][name])
    assert not any(m.initial for m in w.messages)

    def legacy(conv):
        return sum(1 for m in w.messages if m.conv_key == conv.key and not m.read and m.seq > conv.read_mark)

    convs = list(w.conversations.values())
    assert any(legacy(c) for c in convs)  # the world has an unread row that a wrong rule could lose
    assert [w.unread(c) for c in convs] == [legacy(c) for c in convs]
    for user in w.users:
        w.mint_session(user)
    assert [w.unread(c) for c in convs] == [legacy(c) for c in convs]
