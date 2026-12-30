"""reader-core's updateContact on the core (contracts/reader-core/v1): a label and a favourite are the caller's own, on
a contact the caller sees and no other; the revision; the title of the caller's conversation; and the writes switched
off. The published cases are replayed by the facade's interoperability tests."""
from __future__ import annotations

import json

import pytest

from devices_helpers import member, tx, unassign
from identity_helpers import rig  # noqa: F401
from mecon_core.messaging import api as messaging_api
from tokens_world import TokenWorld

UPDATE = "/reader/contacts/update"
LIST = "/reader/contacts/list"
KEY = {n: n * 64 for n in "abc"}
NOT_FOUND = {"code": "not_found", "retryable": False}


@pytest.fixture
def w(rig):  # noqa: F811
    world = TokenWorld(rig)
    rig.identity.contact_channel_writes = True
    yield world
    world.close()


def held(w, device: str, *names: tuple[str, str]) -> list[str]:
    ids = tx(w.c, messaging_api.record_held_contacts, w.dev[device], [(KEY[k], n, "companion") for k, n in names])
    return [ids[KEY[k]] for k, _ in names]


def update(w, who, contact_id: str, **request):
    return w.rig.post(UPDATE, {"caller": who if isinstance(who, dict) else w.ref(who), "contact_id": contact_id,
                               "request": request})


def own(w, who, contact_id: str) -> tuple:
    items = w.rig.post(LIST, {"caller": w.ref(who)}).json()["items"]
    [c] = [c for c in items if c["id"] == contact_id]
    return c["label"], c["favourite"], c["revision"]


def test_two_users_of_a_fleet_each_have_their_own_label_of_the_same_contact(w):
    [bob] = held(w, "a", ("a", "Bob"))
    r = update(w, "alice", bob, label="  Bobby  ", favourite=True)
    assert (r.status_code, r.json()) == (200, {"id": bob, "display_name": "Bob", "public_key_prefix": "a" * 8,
                                               "kind": "companion", "last_heard_at": None, "label": "Bobby",
                                               "favourite": True, "revision": 1})
    assert own(w, "dora", bob) == (None, False, 0)
    assert update(w, "dora", bob, label="Robert").json()["revision"] == 1
    assert own(w, "alice", bob) == ("Bobby", True, 1) and own(w, "dora", bob) == ("Robert", False, 1)


def test_only_a_change_raises_the_revision_and_each_member_changes_alone(w):
    [bob] = held(w, "a", ("a", "Bob"))
    steps = [({"favourite": False}, (None, False, 0)), ({"label": None}, (None, False, 0)),
             ({"favourite": True}, (None, True, 1)), ({"label": "B"}, ("B", True, 2)),
             ({"label": " B "}, ("B", True, 2)), ({"favourite": False}, ("B", False, 3)),
             ({"label": None}, (None, False, 4))]
    for request, after in steps:
        r = update(w, "alice", bob, **request)
        assert (r.status_code, (r.json()["label"], r.json()["favourite"], r.json()["revision"])) == (200, after)
        assert own(w, "alice", bob) == after


def test_a_stale_expected_revision_changes_nothing(w):
    [bob] = held(w, "a", ("a", "Bob"))
    assert update(w, "alice", bob, label="One", expected_revision=0).json()["revision"] == 1
    for stale in (0, 2):
        r = update(w, "alice", bob, label="Late", expected_revision=stale)
        assert (r.status_code, r.json()) == (409, {"code": "revision_conflict", "retryable": False})
    assert own(w, "alice", bob) == ("One", False, 1)
    assert update(w, "alice", bob, label="Two", expected_revision=1).json()["label"] == "Two"


def test_a_contact_the_caller_does_not_see_is_the_same_404_and_gets_no_row(w):
    [bob] = held(w, "a", ("a", "Bob"))
    held(w, "c", ("b", "Erin"))
    for who, contact in (("carol", bob), ("root", bob), ("stella", bob), ("alice", "con_none")):
        r = update(w, who, contact, label="Mine")
        assert (r.status_code, r.json()) == (404, NOT_FOUND), who
    held(w, "a")  # no device holds Bob now
    assert update(w, "alice", bob, label="Mine").status_code == 404
    assert w.c.execute("SELECT count(*) FROM messaging_contact_labels").fetchone() == (0,)


def test_a_label_is_the_title_of_the_callers_own_conversation(w):
    [bob] = held(w, "a", ("a", "Bob"))

    def record(kind: str, target: str, title: str) -> None:
        tx(w.c, messaging_api.record_message, device_id=w.dev["a"], identity_id="idn_x", target_kind=kind,
           target_id=target, title=title, direction="inbound", source_path="backend", text="x", observed_at=w.now)

    def titles(who: str) -> list[str]:
        items = w.rig.post("/reader/conversations/list", {"caller": w.ref(who)}).json()["items"]
        for c in items:
            got = w.rig.post("/reader/conversations/get", {"caller": w.ref(who), "conversation_id": c["id"]}).json()
            assert got["title"] == c["title"]
        return sorted(c["title"] for c in items)
    record("contact", bob, "as recorded")
    record("contact", "con_unknown", "b0b0b0b0")  # a contact the core has no record of keeps the recorded title
    record("channel", bob, "Ops")  # a channel is never titled as a contact, whatever its id
    assert titles("alice") == ["Bob", "Ops", "b0b0b0b0"]
    update(w, "dora", bob, label="Dora's")
    assert titles("alice") == ["Bob", "Ops", "b0b0b0b0"]
    update(w, "alice", bob, label="Bobby")
    assert titles("alice") == ["Bobby", "Ops", "b0b0b0b0"]
    update(w, "alice", bob, label=None)
    assert titles("alice") == ["Bob", "Ops", "b0b0b0b0"]
    unassign(w.c, w.dev["a"], w.now)
    assert titles("alice") == []


def test_a_label_counts_utf8_bytes_and_is_not_empty_after_trimming(w):
    [bob] = held(w, "a", ("a", "Bob"))
    assert update(w, "alice", bob, label="å" * 32).status_code == 200
    for label in ("å" * 33, "   "):
        r = update(w, "alice", bob, label=label)
        assert (r.status_code, r.json()) == (422, {"code": "invalid", "retryable": False}), repr(label)
    # half of a surrogate pair, which only an escape can carry, is no text
    raw = json.dumps({"caller": w.ref("alice"), "contact_id": bob, "request": {"label": "\ud800"}})
    r = w.rig.client.post(UPDATE, content=raw, headers={"Authorization": f"Bearer {w.rig.token}"})
    assert (r.status_code, r.json()) == (422, {"code": "invalid", "retryable": False})
    assert own(w, "alice", bob) == ("å" * 32, False, 1)


@pytest.mark.parametrize("request_", [
    {}, {"expected_revision": 0}, {"label": ""}, {"label": "x" * 65}, {"label": 1}, {"favourite": 1},
    {"favourite": None}, {"label": "x", "expected_revision": -1}, {"label": "x", "expected_revision": True},
    {"label": "x", "slot": 1}, "x", None])
def test_a_request_outside_the_schema_is_malformed(w, request_):
    [bob] = held(w, "a", ("a", "Bob"))
    r = w.rig.post(UPDATE, {"caller": w.ref("alice"), "contact_id": bob, "request": request_})
    assert (r.status_code, r.json()) == (422, {"code": "malformed_request", "retryable": False})


@pytest.mark.parametrize("switch", [None, False])
def test_with_the_writes_off_nothing_is_written_and_the_new_members_are_absent(w, switch):
    [bob] = held(w, "a", ("a", "Bob"))
    w.rig.identity.contact_channel_writes = switch
    r = update(w, "alice", bob, label="Bobby")
    assert (r.status_code, r.json()) == (404, NOT_FOUND)
    [c] = w.rig.post(LIST, {"caller": w.ref("alice")}).json()["items"]
    assert not {"label", "favourite", "revision"} & set(c)
    assert w.c.execute("SELECT count(*) FROM messaging_contact_labels").fetchone() == (0,)


def test_a_core_reports_no_contact_channel_writes_until_it_serves_them_all(rig):  # noqa: F811
    assert rig.identity.contact_channel_writes is None


def test_an_agent_token_needs_write_access_and_its_fleet(w):
    for f in (w.north, w.south):
        member(w.c, f, w.id["rho"], now=w.now)
    [bob] = held(w, "a", ("a", "Bob"))

    def token(**kw) -> dict:
        return w.as_token(w.agent(who="rho", areas=("messaging",), **kw))
    assert update(w, token(access="read"), bob, label="x").status_code == 404
    assert update(w, token(access="write", fleet_id=w.south), bob, label="x").status_code == 404
    assert update(w, token(access="write", fleet_id=w.north), bob, label="x").json()["label"] == "x"
