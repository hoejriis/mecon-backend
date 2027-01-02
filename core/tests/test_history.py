"""reader-core's conversations on the core (contracts/reader-core/v1, "Conversations"): the history scoped to the
account that holds the device now and held it when the message was recorded, the read mark and its initial value, the
capped unread count and the cursors. The published cases are replayed in reader-backend/tests/test_core_interop.py."""
from __future__ import annotations

import pytest

from devices_helpers import account, assign, device, fleet, member, tx, unassign
from identity_helpers import rig  # noqa: F401
from mecon_core.db import connect
from mecon_core.identity import store as istore
from mecon_core.messaging import api as messaging_api
from mecon_core.messaging import history

LIST = "/reader/conversations/list"
GET = "/reader/conversations/get"
MARK = "/reader/conversations/mark-read"
MESSAGES = "/reader/messages/list"
NOT_FOUND = {"code": "not_found", "retryable": False}
INVALID = {"code": "invalid", "retryable": False}
MALFORMED = {"code": "malformed_request", "retryable": False}


class World:
    """Fleet north: owner nora (holds nothing), members alice, bram and dora. alice holds dev_a, bram dev_b."""

    def __init__(self, rig):  # noqa: F811
        self.rig = rig
        self.c = connect(rig.core.path("core"))
        self.now = int(rig.clock())
        self.id = {n: account(self.c, n) for n in ("alice", "bram", "dora", "nora")}
        north = fleet(self.c, self.id["nora"], "north", self.now)
        for n in ("alice", "bram", "dora"):
            member(self.c, north, self.id[n], now=self.now)
        self.dev = {"a": device(self.c, north, label="a", now=self.now), "b": device(self.c, north, label="b", now=self.now)}
        assign(self.c, self.dev["a"], self.id["alice"], self.now)
        assign(self.c, self.dev["b"], self.id["bram"], self.now)
        self.ref: dict[str, dict] = {}

    def sign_in(self, who: str) -> None:
        s = tx(self.c, istore.create_session, self.id[who], self.now)
        self.ref[who] = {"user_id": self.id[who], "session_ref": s.session_ref}

    def record(self, key: str, text: str, *, target: str = "bob", at: int = 0, **kw) -> str | None:
        args = {"device_id": self.dev[key], "identity_id": f"idn_{key}", "target_kind": "contact", "target_id": target,
                "title": target, "direction": "inbound", "source_path": "backend", "text": text,
                "observed_at": self.now + at, **kw}
        return tx(self.c, messaging_api.record_message, **args)

    def move(self, key: str, to: str) -> None:
        unassign(self.c, self.dev[key], self.now)
        assign(self.c, self.dev[key], self.id[to], self.now)

    def post(self, who: str, path: str, **body):
        return self.rig.post(path, {"caller": self.ref[who], **body})

    def conversations(self, who: str, **body) -> dict:
        r = self.post(who, LIST, **body)
        assert r.status_code == 200, r.text
        return r.json()

    def only(self, who: str) -> dict:
        [c] = self.conversations(who)["items"]
        return c

    def texts(self, who: str, conversation_id: str, **body) -> list[str]:
        r = self.post(who, MESSAGES, conversation_id=conversation_id, **body)
        assert r.status_code == 200, r.text
        return [m["content"]["text"] for m in r.json()["items"]]


@pytest.fixture
def w(rig):  # noqa: F811
    world = World(rig)
    for who in ("alice", "bram", "dora", "nora"):
        world.sign_in(who)
    yield world
    world.c.close()


def hidden(w, who: str, conversation_id: str, message_id: str) -> None:
    """Every operation answers ``who`` as for a conversation that does not exist."""
    assert conversation_id not in [c["id"] for c in w.conversations(who)["items"]]
    for path, body in ((GET, {}), (MESSAGES, {}), (MARK, {"up_to": message_id})):
        r = w.post(who, path, conversation_id=conversation_id, **body)
        assert (r.status_code, r.json()) == (404, NOT_FOUND), (who, path, r.text)


def test_two_users_each_see_only_their_own_conversations(w):
    mine, theirs = w.record("a", "for alice"), w.record("b", "for bram")
    a, b = w.only("alice"), w.only("bram")
    assert a["id"] != b["id"]
    assert w.texts("alice", a["id"]) == ["for alice"] and w.texts("bram", b["id"]) == ["for bram"]
    hidden(w, "alice", b["id"], theirs)
    hidden(w, "bram", a["id"], mine)
    for who in ("nora", "dora"):  # a Fleet Owner and a member who holds nothing
        assert w.conversations(who)["items"] == []
        hidden(w, who, a["id"], mine)


def test_a_user_the_device_was_taken_from_sees_nothing_and_the_new_holder_gets_nothing_of_it(w):
    old = w.record("a", "alice's own")
    cid = w.only("alice")["id"]
    unassign(w.c, w.dev["a"], w.now)
    assert w.conversations("alice")["items"] == []
    hidden(w, "alice", cid, old)
    assign(w.c, w.dev["a"], w.id["dora"], w.now)
    assert w.conversations("dora")["items"] == []
    hidden(w, "dora", cid, old)
    w.record("a", "dora's own")
    d = w.only("dora")
    assert d["id"] != cid and w.texts("dora", d["id"]) == ["dora's own"]
    hidden(w, "alice", d["id"], old)


def test_a_device_no_one_holds_records_nothing(w):
    unassign(w.c, w.dev["a"], w.now)
    assert w.record("a", "nobody's") is None
    assert w.c.execute("SELECT count(*) FROM messaging_messages").fetchone()[0] == 0


def test_a_new_accounts_older_rows_are_not_unread_and_later_ones_are(rig):  # noqa: F811
    w = World(rig)
    for n in range(3):
        w.record("a", f"older {n}")
    w.sign_in("alice")
    c = w.only("alice")
    assert c["unread_count"] == 0 and "unread_count_capped" not in c
    w.record("a", "newer")  # in the same second as the sign-in: the order decides, not the clock
    assert w.only("alice")["unread_count"] == 1
    w.sign_in("alice")  # a later sign-in does not move the initial mark
    assert w.only("alice")["unread_count"] == 1
    w.c.close()


def test_a_mark_the_caller_set_takes_precedence_over_the_initial_mark(rig):  # noqa: F811
    w = World(rig)
    first, _ = w.record("a", "older 1"), w.record("a", "older 2")
    w.sign_in("alice")
    cid = w.only("alice")["id"]
    assert w.post("alice", MARK, conversation_id=cid, up_to=first).status_code == 204
    assert w.only("alice")["unread_count"] == 1
    w.c.close()


def test_the_mark_moves_forward_only_and_only_for_its_own_conversation(w):
    one, two, _ = (w.record("a", t) for t in ("one", "two", "three"))
    other = w.record("a", "elsewhere", target="erin", at=1)
    cid = next(c["id"] for c in w.conversations("alice")["items"] if c["title"] == "bob")
    r = w.post("alice", MARK, conversation_id=cid, up_to=two)
    assert r.status_code == 204 and r.content == b"" and r.headers["cache-control"] == "no-store"
    assert {c["title"]: c["unread_count"] for c in w.conversations("alice")["items"]} == {"bob": 1, "erin": 1}
    assert w.post("alice", MARK, conversation_id=cid, up_to=one).status_code == 204  # older: a no-op
    assert w.post("alice", GET, conversation_id=cid).json()["unread_count"] == 1
    for up_to in (other, "msg_never"):
        r = w.post("alice", MARK, conversation_id=cid, up_to=up_to)
        assert (r.status_code, r.json()) == (422, {"code": "validation_failed", "retryable": False})


def test_another_accounts_read_mark_does_not_apply(w):
    w.record("a", "one")
    cid = w.only("alice")["id"]
    w.c.execute("INSERT INTO messaging_read_marks (conversation_id, account_id, up_to_seq) VALUES (?, ?, 999)",
                (cid, w.id["bram"]))
    assert w.only("alice")["unread_count"] == 1


@pytest.mark.parametrize("rows, count, capped", [(3, 3, False), (4, 3, True)])
def test_the_unread_count_is_capped_and_says_so(w, monkeypatch, rows, count, capped):
    monkeypatch.setattr(history, "UNREAD_CAP", 3)
    for n in range(rows):
        w.record("a", f"row {n}")
    c = w.only("alice")
    assert c["unread_count"] == count and c.get("unread_count_capped", False) is capped


def test_a_packet_heard_twice_is_one_message(w):
    first = w.record("a", "packet", packet_hash="7513DB074D65C222")
    assert w.record("a", "packet", packet_hash="7513DB074D65C222") == first
    assert w.texts("alice", w.only("alice")["id"]) == ["packet"]


def test_conversations_page_by_newest_activity(w):
    empty = w.conversations("alice")
    assert empty["items"] == [] and empty["next_cursor"] is None
    for n, target in enumerate(("t1", "t2", "t3")):
        w.record("a", "x", target=target, at=n)
    exact = w.conversations("alice", limit=3)
    assert [c["title"] for c in exact["items"]] == ["t3", "t2", "t1"] and exact["next_cursor"] is None
    first = w.conversations("alice", limit=2)
    second = w.conversations("alice", limit=2, cursor=first["next_cursor"])
    assert [c["title"] for c in first["items"] + second["items"]] == ["t3", "t2", "t1"]
    assert second["next_cursor"] is None
    # a cursor of another account, and one never issued
    for who, cursor in (("bram", first["next_cursor"]), ("alice", "synthetic_cursor_never_issued")):
        r = w.post(who, LIST, cursor=cursor)
        assert (r.status_code, r.json()) == (422, INVALID), r.text


def test_conversations_with_the_same_activity_time_page_without_loss(w):
    for target in ("t1", "t2", "t3"):
        w.record("a", "x", target=target)
    seen, cursor = [], {}
    for _ in range(3):
        page = w.conversations("alice", limit=1, **cursor)
        seen += [c["title"] for c in page["items"]]
        cursor = {"cursor": page["next_cursor"]}
    assert seen == ["t3", "t2", "t1"] and page["next_cursor"] is None


def test_messages_page_newest_first_and_a_cursor_stays_in_its_conversation(w):
    for n in range(3):
        w.record("a", f"m{n}")
    w.record("a", "y", target="erin", at=1)
    ids = {c["title"]: c["id"] for c in w.conversations("alice")["items"]}
    assert w.texts("alice", ids["bob"], limit=3) == ["m2", "m1", "m0"]
    assert w.post("alice", MESSAGES, conversation_id=ids["bob"], limit=3).json()["next_cursor"] is None
    first = w.post("alice", MESSAGES, conversation_id=ids["bob"], limit=2).json()
    assert w.texts("alice", ids["bob"], limit=2, cursor=first["next_cursor"]) == ["m0"]
    w.record("a", "m3")  # a row that arrives in between moves no later page
    assert w.texts("alice", ids["bob"], limit=2, cursor=first["next_cursor"]) == ["m0"]
    for conversation_id, cursor in ((ids["erin"], first["next_cursor"]), (ids["bob"], "never_issued")):
        r = w.post("alice", MESSAGES, conversation_id=conversation_id, cursor=cursor)
        assert (r.status_code, r.json()) == (422, INVALID), r.text


@pytest.mark.parametrize("path, body", [
    (LIST, {"limit": 0}), (LIST, {"limit": 201}), (LIST, {"conversation_id": "x"}), (GET, {}),
    (GET, {"conversation_id": ""}), (GET, {"conversation_id": "x", "limit": 1}), (MARK, {"conversation_id": "x"}),
    (MARK, {"conversation_id": "x", "up_to": "y" * 129}), (MESSAGES, {"conversation_id": "x", "cursor": ""}),
])
def test_a_body_outside_the_schema_is_malformed(w, path, body):
    r = w.post("alice", path, **body)
    assert (r.status_code, r.json()) == (422, MALFORMED), r.text
