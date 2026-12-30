"""reader-core's listChannels on the core (contracts/reader-core/v1): the channels the caller's own devices carry and
no one else's, one channel on two devices, the one-byte hash and never a key. The published cases are replayed by the
facade's interoperability tests."""
from __future__ import annotations

import sqlite3

import pytest

from devices_helpers import assign, member, tx, unassign
from identity_helpers import rig  # noqa: F401
from mecon_core.messaging import api as messaging_api
from tokens_world import TokenWorld

PATH = "/reader/channels/list"
PUBLIC = ("Public", "public", "11")
OPS = ("Ops", "private", "8f")


@pytest.fixture
def w(rig):  # noqa: F811
    world = TokenWorld(rig)
    yield world
    world.close()


def carried(w, device: str, *channels: tuple[str, str, str | None]) -> list[str]:
    return tx(w.c, messaging_api.record_carried_channels, w.dev[device], list(channels))


def listed(w, who) -> list[dict]:
    r = w.rig.post(PATH, {"caller": who if isinstance(who, dict) else w.ref(who)})
    assert r.status_code == 200, r.text
    assert set(r.json()) == {"items", "next_cursor", "as_of"} and r.json()["next_cursor"] is None
    return r.json()["items"]


def ids(w, who) -> list[str]:
    return [c["id"] for c in listed(w, who)]


def test_two_users_each_see_the_channels_of_their_own_devices(w):
    a = carried(w, "a", PUBLIC, OPS)
    c = carried(w, "c", PUBLIC, OPS)
    assert listed(w, "alice") == [{"id": a[0], "name": "Public", "visibility": "public", "hash": "11"},
                                  {"id": a[1], "name": "Ops", "visibility": "private", "hash": "8f"}]
    assert ids(w, "carol") == c and not set(a) & set(c)  # the same names and hashes in another fleet
    for who in ("nora", "dora", "root", "stella"):  # alice's Fleet Owner, a member, an Instance Admin, a stranger
        assert listed(w, who) == []


def test_a_channel_on_two_devices_of_a_user_is_listed_once(w):
    a = carried(w, "a", PUBLIC, OPS)
    assign(w.c, w.dev["n"], w.id["alice"], w.now)
    n = carried(w, "n", PUBLIC, ("Ops", "private", "8e"), ("Ops", "private", None))
    assert n[0] == a[0] and len({*a, *n}) == 4  # another hash, or none, is another channel
    assert ids(w, "alice") == [*a, *n[1:]]


def test_the_channels_go_with_the_device_and_a_new_reading_replaces_them(w):
    public, _ = carried(w, "a", PUBLIC, OPS)
    assert carried(w, "a", PUBLIC) == [public] and ids(w, "alice") == [public]
    unassign(w.c, w.dev["a"], w.now)
    assert listed(w, "alice") == []
    assign(w.c, w.dev["a"], w.id["dora"], w.now)
    assert ids(w, "dora") == [public] and listed(w, "alice") == []


def test_a_slot_read_twice_is_one_channel_and_an_unknown_hash_is_null(w):
    a = carried(w, "a", ("Quiet", "private", None), ("Quiet", "private", None))
    assert a[0] == a[1] and listed(w, "alice") == [{"id": a[0], "name": "Quiet", "visibility": "private", "hash": None}]


@pytest.mark.parametrize("visibility, key_hash", [("private", "8f0a"), ("private", "8F"), ("private", "8"),
                                                  ("secret", "8f")])
def test_a_channel_outside_the_schema_is_not_stored(w, visibility, key_hash):
    """Above all nothing longer than the one-byte hash: a key does not fit."""
    with pytest.raises(sqlite3.IntegrityError):
        carried(w, "a", ("x", visibility, key_hash))


def test_an_agent_token_reads_the_channels_of_its_accounts_devices(w):
    member(w.c, w.north, w.id["rho"], now=w.now)
    assign(w.c, w.dev["n"], w.id["rho"], w.now)
    n = carried(w, "n", PUBLIC)
    carried(w, "a", OPS)

    def token(**kw) -> dict:
        return w.as_token(w.agent(who="rho", areas=("messaging",), **kw))
    assert ids(w, token()) == n and ids(w, token(fleet_id=w.north)) == n and ids(w, token(fleet_id=w.south)) == []


@pytest.mark.parametrize("extra", [{"limit": 1}, {"cursor": "x"}])
def test_the_list_takes_no_page(w, extra):
    r = w.rig.post(PATH, {"caller": w.ref("alice"), **extra})
    assert (r.status_code, r.json()) == (422, {"code": "malformed_request", "retryable": False})
