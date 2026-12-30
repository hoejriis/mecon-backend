"""reader-core's listContacts on the core (contracts/reader-core/v1): contacts shared within a fleet and never across,
the ones held, heard lately or the peer of the caller's own conversation, the cursors, and an agent token bound to a
fleet. The published cases are replayed by the facade's interoperability tests."""
from __future__ import annotations

import sqlite3

import pytest

from devices_helpers import assign, member, tx, unassign
from identity_helpers import rig  # noqa: F401
from mecon_core.devices import store as dstore
from mecon_core.messaging import api as messaging_api
from mecon_core.messaging import directory
from tokens_world import TokenWorld

PATH = "/reader/contacts/list"
KEY = {n: n * 64 for n in "abcdef"}
INVALID = {"code": "invalid", "retryable": False}


@pytest.fixture
def w(rig):  # noqa: F811
    world = TokenWorld(rig)
    yield world
    world.close()


def held(w, device: str, *contacts: tuple[str, str]) -> dict[str, str]:
    ids = tx(w.c, messaging_api.record_held_contacts, w.dev[device], [(KEY[k], n, "companion") for k, n in contacts])
    return {k: ids[KEY[k]] for k, _ in contacts}


def heard(w, fleet: str, key: str, name: str, ago: int = 0) -> str:
    return tx(w.c, messaging_api.record_heard_contact, fleet_id=fleet, public_key=KEY[key], display_name=name,
              kind="repeater", heard_at=w.now - ago)


def page(w, who, **body) -> dict:
    r = w.rig.post(PATH, {"caller": who if isinstance(who, dict) else w.ref(who), **body})
    assert r.status_code == 200, r.text
    assert set(r.json()) == {"items", "next_cursor", "as_of"}
    return r.json()


def names(w, who, **body) -> list[str]:
    return [c["display_name"] for c in page(w, who, **body)["items"]]


def test_a_contact_is_shared_within_its_fleet_and_never_across(w):
    bob = held(w, "a", ("a", "Bob"))["a"]
    held(w, "c", ("b", "Erin"))
    assert page(w, "alice")["items"] == [{"id": bob, "display_name": "Bob", "public_key_prefix": "a" * 8,
                                          "kind": "companion", "last_heard_at": None}]
    for who in ("dora", "nora", "olga"):  # members and owners of north, whoever holds the device
        assert names(w, who) == ["Bob"]
    for who in ("carol", "sam"):
        assert names(w, who) == ["Erin"]
    for who in ("root", "stella"):  # an Instance Admin in no fleet, and a stranger
        assert names(w, who) == []


def test_one_node_known_to_two_fleets_is_two_records_that_share_nothing(w):
    north = held(w, "a", ("a", "Name in north"))["a"]
    south = heard(w, w.south, "a", "Name in south")
    assert north != south
    assert names(w, "alice") == ["Name in north"] and page(w, "alice")["items"][0]["last_heard_at"] is None
    assert names(w, "carol") == ["Name in south"]


def test_an_account_that_leaves_the_fleet_reads_its_contacts_no_more(w):
    held(w, "a", ("a", "Bob"))
    assert names(w, "dora") == ["Bob"]
    tx(w.c, dstore.remove_role, w.north, w.id["dora"], w.now)
    assert names(w, "dora") == []


def test_an_inventory_read_again_replaces_what_the_device_held(w):
    first = held(w, "a", ("a", "Bob"), ("b", "Cara"))
    held(w, "n", ("b", "Cara"))
    assert names(w, "alice") == ["Bob", "Cara"]
    again = held(w, "a", ("c", "Dan"))
    assert names(w, "alice") == ["Cara", "Dan"]  # Cara is still on the other device; Bob on none
    assert held(w, "a", ("c", "Dan"), ("a", "Bob, renamed"))["a"] == first["a"]  # the same record again
    assert names(w, "alice") == ["Bob, renamed", "Cara", "Dan"] and again


def test_a_device_that_left_the_fleet_holds_nothing_for_it(w):
    held(w, "n", ("a", "Bob"))
    assert names(w, "alice") == ["Bob"]
    w.c.execute("UPDATE devices_devices SET fleet_id = ? WHERE device_id = ?", (w.south, w.dev["n"]))
    assert names(w, "alice") == [] and names(w, "carol") == []


def test_a_heard_contact_is_listed_while_it_was_heard_recently(w):
    heard(w, w.north, "a", "Fay", ago=directory.HEARD_S - 60)
    heard(w, w.north, "b", "Old", ago=directory.HEARD_S)
    assert names(w, "alice") == ["Fay"] and names(w, "carol") == []
    held(w, "a", ("b", "Old"))  # held, at any age
    assert names(w, "alice") == ["Fay", "Old"]


def test_the_name_a_node_advertised_stays_and_an_older_advertisement_changes_nothing(w):
    held(w, "a", ("a", "Given"))
    heard(w, w.north, "a", "Advertised", ago=60)
    held(w, "a", ("a", "Given"))
    heard(w, w.north, "a", "Earlier", ago=120)
    [c] = page(w, "alice")["items"]
    assert (c["display_name"], c["kind"]) == ("Advertised", "repeater") and c["last_heard_at"] is not None
    heard(w, w.north, "a", "Later")
    assert names(w, "alice") == ["Later"]


def test_the_peer_of_the_callers_own_conversation_stays_listed_and_only_for_the_caller(w):
    bob = held(w, "a", ("a", "Bob"))["a"]

    def record(kind: str) -> None:
        tx(w.c, messaging_api.record_message, device_id=w.dev["a"], identity_id="idn_x", target_kind=kind,
           target_id=bob, title="Bob", direction="inbound", source_path="backend", text="x", observed_at=w.now)
    record("channel")  # a channel's conversation makes no contact visible
    held(w, "a")
    assert names(w, "alice") == []
    record("contact")
    assert names(w, "alice") == ["Bob"] and names(w, "dora") == [] and names(w, "nora") == []
    # with the Companion gone the conversation is not the caller's to read, and its new holder has none
    unassign(w.c, w.dev["a"], w.now)
    assign(w.c, w.dev["a"], w.id["dora"], w.now)
    assert names(w, "alice") == [] and names(w, "dora") == []


def test_the_list_pages_in_order_and_a_cursor_is_this_lists_and_this_callers(w):
    held(w, "a", ("a", "one"), ("b", "two"), ("c", "three"))
    assert page(w, "alice", limit=3)["next_cursor"] is None
    first = page(w, "alice", limit=2)
    held(w, "n", ("d", "four"))
    assert [c["display_name"] for c in first["items"]] == ["one", "two"]
    second = page(w, "alice", limit=2, cursor=first["next_cursor"])
    assert [c["display_name"] for c in second["items"]] == ["three", "four"] and second["next_cursor"] is None
    ref = w.ref("alice")
    device_cursor = w.rig.post("/reader/devices/list", {"caller": ref, "limit": 1}).json()["next_cursor"]
    for who, cursor in (("dora", first["next_cursor"]), ("alice", "synthetic_cursor_never_issued"),
                        ("alice", device_cursor)):
        if cursor is not None:
            r = w.rig.post(PATH, {"caller": w.ref(who), "cursor": cursor})
            assert (r.status_code, r.json()) == (422, INVALID), r.text


def test_an_agent_token_reads_the_contacts_of_its_accounts_fleets_and_of_one_when_bound(w):
    for f in (w.north, w.south):
        member(w.c, f, w.id["rho"], now=w.now)
    held(w, "a", ("a", "Bob"))
    held(w, "c", ("b", "Erin"))

    def token(**kw) -> dict:
        return w.as_token(w.agent(who="rho", **kw))
    assert names(w, token(areas=("messaging",))) == ["Bob", "Erin"]
    assert names(w, token(areas=("messaging",), fleet_id=w.south)) == ["Erin"]
    r = w.rig.post(PATH, {"caller": token(areas=("devices",))})
    assert (r.status_code, r.json()["code"]) == (404, "not_found")  # as any refusal


@pytest.mark.parametrize("key, kind", [("A" * 64, "companion"), ("a" * 63, "companion"), ("a" * 64, "phone")])
def test_a_contact_outside_the_schema_is_not_stored(w, key, kind):
    with pytest.raises(sqlite3.IntegrityError):
        tx(w.c, messaging_api.record_held_contacts, w.dev["a"], [(key, "x", kind)])


@pytest.mark.parametrize("extra", [{"limit": 0}, {"limit": 201}, {"cursor": ""}, {"contact_id": "x"}])
def test_a_body_outside_the_schema_is_malformed(w, extra):
    r = w.rig.post(PATH, {"caller": w.ref("alice"), **extra})
    assert (r.status_code, r.json()) == (422, {"code": "malformed_request", "retryable": False})
