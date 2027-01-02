"""reader-core's listIdentities on the core (contracts/reader-core/v1): the caller's own identities and no one else's,
their Companion only while the caller holds it, ``can_send``, and an agent token bound to a fleet. The published cases
are replayed by the facade's interoperability tests."""
from __future__ import annotations

import sqlite3

import pytest

from devices_helpers import assign, member, tx, unassign
from identity_helpers import rig  # noqa: F401
from mecon_core import access
from mecon_core.messaging import api as messaging_api
from tokens_world import TokenWorld

PATH = "/reader/identities/list"
KEY = {n: n * 64 for n in "abcdef"}


@pytest.fixture
def w(rig):  # noqa: F811
    world = TokenWorld(rig)
    yield world
    world.close()


def record(w, who: str, key: str, name: str, device: str | None = None, may_send: bool = True) -> str:
    return tx(w.c, messaging_api.record_identity, account_id=w.id[who], public_key=KEY[key], display_name=name,
              device_id=None if device is None else w.dev[device], may_send=may_send)


def listed(w, who: str) -> list[dict]:
    return listed_for(w, w.ref(who))


def listed_for(w, caller: dict) -> list[dict]:
    r = w.rig.post(PATH, {"caller": caller})
    assert r.status_code == 200, r.text
    assert set(r.json()) == {"items", "next_cursor", "as_of"} and r.json()["next_cursor"] is None
    return r.json()["items"]


def test_two_users_each_see_only_their_own_identities(w):
    a, c = record(w, "alice", "a", "Alice", "a"), record(w, "carol", "c", "Carol", "c")
    assert listed(w, "alice") == [{"id": a, "display_name": "Alice", "public_key_prefix": "a" * 8,
                                   "device_id": w.dev["a"], "can_send": False}]
    assert [i["id"] for i in listed(w, "carol")] == [c]
    for who in ("nora", "dora", "root"):  # the Fleet Owner of alice's device, a member and an Instance Admin
        assert listed(w, who) == []


def test_a_companion_that_changes_hands_takes_no_identity_with_it(w):
    a = record(w, "alice", "a", "Alice", "a")
    unassign(w.c, w.dev["a"], w.now)
    assign(w.c, w.dev["a"], w.id["dora"], w.now)
    assert [(i["id"], i["device_id"]) for i in listed(w, "alice")] == [(a, None)]
    assert listed(w, "dora") == []
    # the same key recorded for the new holder is an identity of theirs, and takes the Companion's place
    d = record(w, "dora", "a", "Dora", "a")
    assert d != a and [(i["id"], i["device_id"]) for i in listed(w, "dora")] == [(d, w.dev["a"])]
    assert w.c.execute("SELECT device_id FROM messaging_identities WHERE identity_id = ?", (a,)).fetchone() == (None,)
    assert [(i["id"], i["display_name"], i["device_id"]) for i in listed(w, "alice")] == [(a, "Alice", None)]


def test_the_first_recorded_identity_is_first_and_a_record_again_keeps_its_id(w):
    first, second = record(w, "alice", "b", "One", "a"), record(w, "alice", "a", "Two")
    assert record(w, "alice", "b", "One, renamed", "a", may_send=False) == first
    assert [(i["id"], i["display_name"]) for i in listed(w, "alice")] == [(first, "One, renamed"), (second, "Two")]


def test_a_companion_carries_one_identity_that_may_send_and_others_that_only_receive(w):
    first = record(w, "alice", "a", "First", "a")
    delegate = record(w, "alice", "b", "Delegate", "a", may_send=False)
    assert [i["device_id"] for i in listed(w, "alice")] == [w.dev["a"]] * 2
    second = record(w, "alice", "c", "Second", "a")
    assert {i["id"]: i["device_id"] for i in listed(w, "alice")} == {first: None, delegate: w.dev["a"],
                                                                      second: w.dev["a"]}
    with pytest.raises(sqlite3.IntegrityError):
        w.c.execute("UPDATE messaging_identities SET device_id = ? WHERE identity_id = ?", (w.dev["a"], first))


def test_can_send_needs_the_right_the_companion_and_a_core_that_sends(w, monkeypatch):
    for key, name, device, may_send in (("a", "sends", "a", True), ("b", "receives", "a", False),
                                        ("c", "no device", None, True), ("d", "another's device", "c", True)):
        record(w, "alice", key, name, device, may_send)
    assert [i["can_send"] for i in listed(w, "alice")] == [False] * 4  # this core serves no send
    monkeypatch.setitem(access.AREAS, "send", "messaging.read")
    assert {i["display_name"]: i["can_send"] for i in listed(w, "alice")} == {
        "sends": True, "receives": False, "no device": False, "another's device": False}


def test_an_agent_token_reads_its_accounts_identities_within_its_areas_and_fleet(w, monkeypatch):
    monkeypatch.setitem(access.AREAS, "send", "messaging.read")
    member(w.c, w.north, w.id["rho"], now=w.now)
    assign(w.c, w.dev["n"], w.id["rho"], w.now)
    record(w, "rho", "a", "north", "n")
    record(w, "rho", "b", "deviceless")
    record(w, "alice", "c", "Alice", "a")

    def names(**kw) -> dict[str, bool]:
        items = listed_for(w, w.as_token(w.agent(who="rho", **kw)))
        return {i["display_name"]: i["can_send"] for i in items}
    assert names(areas=("messaging", "send")) == {"north": True, "deviceless": False}
    assert names(areas=("messaging",)) == {"north": False, "deviceless": False}  # its ``send`` area is forbidden
    assert names(areas=("messaging", "send"), fleet_id=w.north) == {"north": True}
    assert names(areas=("messaging", "send"), fleet_id=w.south) == {}
    r = w.rig.post(PATH, {"caller": w.as_token(w.agent(who="rho", areas=("devices",)))})
    assert (r.status_code, r.json()["code"]) == (404, "not_found")  # as any refusal


@pytest.mark.parametrize("key", ["A" * 64, "a" * 63, "g" * 64])
def test_a_key_that_is_not_64_lowercase_hex_digits_is_not_stored(w, key):
    with pytest.raises(sqlite3.IntegrityError):
        tx(w.c, messaging_api.record_identity, account_id=w.id["alice"], public_key=key, display_name="x",
           device_id=None, may_send=True)


@pytest.mark.parametrize("extra", [{"limit": 1}, {"cursor": "x"}])
def test_the_list_takes_no_page(w, extra):
    r = w.rig.post(PATH, {"caller": w.ref("alice"), **extra})
    assert (r.status_code, r.json()) == (422, {"code": "malformed_request", "retryable": False})
