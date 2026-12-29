"""The public map feed's own rules that the published cases do not pin (synthetic data only)."""
import asyncio
import ipaddress
import pathlib
import re
import sqlite3
from datetime import timedelta
from types import SimpleNamespace

import httpx
import pytest

from mecon_reader_backend import public_map, public_map_store
from mecon_reader_backend.public_map import (PREFIX, CursorExpired, Eligibility, PublicMapConfig, PublicMapFeed,
                                             client_address, create_public_map_app)
import public_map_replay
from public_map_replay import PUBLIC_MAP, PublicMapWorld
from replay import BASE

DESC = PUBLIC_MAP.worlds["worlds"]["public-map"]
TX_ONE = DESC["nodes"]["tx_one"]["key"]
TX_TWO = DESC["nodes"]["tx_two"]["key"]
REP_A = DESC["nodes"]["rep_a"]["key"]
REP_B = DESC["nodes"]["rep_b"]["key"]


@pytest.fixture
def world(tmp_path):
    return PublicMapWorld(DESC, tmp_path)


def get(app, path, *, address="192.0.2.50", headers=None):
    async def go():
        transport = httpx.ASGITransport(app=app, client=(address, 40000))
        async with httpx.AsyncClient(transport=transport, base_url=BASE) as c:
            return await c.get(path, headers=headers or {})
    return asyncio.run(go())


def listed(world):
    return {n["public_node_id"]: n for n in world.feed.nodes()["nodes"]}


def events(world, since=None):
    return world.feed.events(since)["events"]


def pulses(world, key, activity=None):
    return [e for e in events(world) if e.get("public_node_id") == key
            and (activity is None or e.get("activity_class") == activity)]


def repeater(world, name, key, *, lat=56.5, lon=10.5, heard_on=("owned",), position=True, seed=True):
    world.add_node(name, {"key": key, "name": name, "type": "repeater",
                          "position": {"lat": lat, "lon": lon, "advertised": position},
                          "heard_on": list(heard_on)}, seed=seed)


# ---- the catalogue ----

def test_a_node_of_a_type_the_feed_does_not_publish_is_never_listed(world):
    world.add_node("odd", {"key": "e1" * 32, "name": "Odd (synthetic)", "type": None,
                           "position": {"lat": 56.2, "lon": 10.2, "advertised": True}, "heard_on": ["owned"]})
    world.advance(15)
    assert "e1" * 32 not in listed(world)


def test_last_heard_is_the_last_eligible_reception_floored_to_the_minute(world):
    world.now += timedelta(seconds=37)
    world.transmit("tx_one", ["public_obs"], 3)
    world.transmit("tx_one", ["ineligible_obs"], 1)  # newer, but not eligible: it makes the node unheard
    world.advance(15)
    assert TX_ONE not in listed(world)
    world.transmit("tx_one", ["public_obs", "ineligible_obs"], 3)
    world.advance(15)
    assert listed(world)[TX_ONE]["last_heard"] == "2030-03-04T09:00:00Z"


def test_a_reception_with_no_observer_key_is_never_eligible(world):
    e = world.eligibility
    owned = sorted(e.sources)[0]
    assert e.admits(owned, "AB" * 32)
    assert not e.admits(owned, None)
    assert not e.admits(owned, "")
    assert not e.admits("source-name-not-configured", "AB" * 32)


def test_a_receiver_of_another_fleet_is_matched_whatever_the_key_case():
    e = Eligibility(sources=frozenset({"s"}), other_fleet_receivers=frozenset({("s", "abcd")}))
    assert not e.admits("s", "ABCD") and not e.admits("s", "abcd") and e.admits("s", "ABCE")


def test_who_is_eligible_is_read_again_and_a_node_no_longer_heard_eligibly_is_revoked(world):
    first = world.feed.events(None)["cursor"]
    world.eligibility = Eligibility(sources=frozenset({world.sources["owned"]}))
    world.advance(15)
    assert TX_TWO not in listed(world) and TX_ONE in listed(world)
    assert {"kind": "node_revoked", "public_node_id": TX_TWO} in events(world, first)


def test_an_unreadable_store_answers_an_empty_catalogue(tmp_path):
    feed = PublicMapFeed(str(tmp_path / "missing.sqlite"), PublicMapConfig(enabled=True))
    r = get(create_public_map_app(feed), PREFIX + "/nodes")
    assert r.status_code == 200 and r.json()["nodes"] == []


# ---- relays ----

def test_a_hash_two_known_nodes_share_names_no_relay_and_no_line_crosses_it(world):
    # Shares rep_a's first two bytes but not its third; a listed repeater itself.
    twin = REP_A[:4] + "99" * 30
    repeater(world, "twin", twin)
    world.advance(15)
    assert twin in listed(world) and REP_A in listed(world)
    world.transmit("tx_one", ["public_obs"], 3, path=["rep_a", "rep_b"], hash_size=2)
    assert pulses(world, REP_A) == [] and pulses(world, twin) == []
    relay_b = pulses(world, REP_B, "relay")
    assert len(relay_b) == 1 and relay_b[0]["links"] == []
    world.advance(50)
    world.transmit("tx_one", ["public_obs"], 3, path=["rep_a", "rep_b"], hash_size=3)  # three bytes tell them apart
    assert len(pulses(world, REP_A, "relay")) == 1 and pulses(world, twin) == []


def test_an_unlocated_node_sharing_a_hash_still_makes_the_hop_ambiguous(world):
    repeater(world, "twin", REP_A[:4] + "88" * 30, position=False)  # known, never located, never listed
    world.advance(15)
    world.transmit("tx_one", ["public_obs"], 3, path=["rep_a", "rep_b"], hash_size=2)
    assert pulses(world, REP_A) == []


def test_an_unknown_hop_names_no_relay_and_breaks_the_line(world):
    world.nodes["ghost"] = {"key": "77" * 32}  # never advertised: unknown to the feed
    world.transmit("tx_one", ["public_obs"], 3, path=["rep_a", "ghost", "rep_b"], hash_size=2)
    a, b = pulses(world, REP_A, "relay"), pulses(world, REP_B, "relay")
    assert len(a) == 1 and len(b) == 1
    assert a[0]["links"] == [] and b[0]["links"] == []


def test_a_direct_routed_path_names_no_relay(world):
    world.transmit("tx_one", ["public_obs"], 3, path=["rep_a", "rep_b"], hash_size=2, route_type=2)
    assert pulses(world, REP_A) == [] and pulses(world, REP_B) == []
    assert len(pulses(world, TX_ONE, "advert")) == 1


def test_a_path_heard_only_through_an_ineligible_receiver_names_no_relay(world):
    world.transmit("tx_one", ["ineligible_obs", "other_party_obs"], 3, path=["rep_a", "rep_b"], hash_size=2)
    assert events(world) == []


# ---- lines, lifetime, cursors ----

def test_a_line_ref_is_never_extended_by_reuse(world):
    world.transmit("tx_one", ["public_obs"], 3)
    ref = pulses(world, TX_ONE)[0]["links"][0]["ref"]
    world.advance(30)
    world.transmit("tx_one", ["public_obs"], 3)
    assert [e["links"][0]["ref"] for e in pulses(world, TX_ONE)][-1] == ref
    world.advance(20)  # 50 s after first use, 20 s after the last
    world.transmit("tx_one", ["public_obs"], 3)
    assert pulses(world, TX_ONE)[-1]["links"][0]["ref"] != ref


def test_a_line_goes_neither_to_the_transmitter_itself_nor_twice_to_one_observer(world):
    world.transmit("public_obs", ["public_obs", "public_obs2", "public_obs2"], 3)
    (e,) = pulses(world, DESC["nodes"]["public_obs"]["key"])
    assert [(ln["lat"], ln["lon"]) for ln in e["links"]] == [(55.7, 10.5)]


def test_a_cursor_of_another_process_or_past_the_head_is_refused(world):
    other = PublicMapFeed(world.path, PublicMapConfig(eligibility=world.eligibility), clock=lambda: world.now)
    with pytest.raises(CursorExpired):
        world.feed.events(other.events(None)["cursor"])
    with pytest.raises(CursorExpired):
        world.feed.events(world.feed._cursor(world.feed._seq + 1, world.now))
    world.feed.events(world.feed._cursor(world.feed._seq, world.now))


def test_a_cursor_behind_what_the_log_still_holds_is_refused(world, monkeypatch):
    monkeypatch.setattr(public_map, "MAX_HELD", 3)
    start = world.feed.events(None)["cursor"]
    for _ in range(4):
        world.transmit("tx_one", ["public_obs"], 3)
    with pytest.raises(CursorExpired):
        world.feed.events(start)


def test_a_cursor_is_accepted_up_to_sixty_seconds(world):
    c = world.feed.events(None)["cursor"]
    world.advance(60)
    world.feed.events(c)
    world.now += timedelta(milliseconds=1)
    with pytest.raises(CursorExpired):
        world.feed.events(c)


def test_a_response_carries_at_most_two_hundred_events_by_default(world):
    assert world.feed.max_events == 200
    for _ in range(201):
        world.transmit("tx_one", ["public_obs"], 3)
    first = world.feed.events(None)
    assert len(first["events"]) == 200
    assert len(events(world, first["cursor"])) == 1


# ---- the request limit, addresses, credentials ----

def test_the_limit_resets_with_its_window_and_retry_after_is_whole_seconds(world):
    world.feed.rate_limit = 2
    world.now = world.now.replace(second=20)
    for _ in range(2):
        assert get(world.app, PREFIX + "/events").status_code == 200
    r = get(world.app, PREFIX + "/events")
    assert r.status_code == 429 and r.headers["Retry-After"] == "40"
    assert r.headers["Cache-Control"] == "no-store"
    world.now += timedelta(seconds=40)
    assert get(world.app, PREFIX + "/nodes").status_code == 200


def test_x_forwarded_for_is_believed_only_from_a_trusted_proxy():
    trusted = (ipaddress.ip_network("10.0.0.0/8"),)
    assert client_address("203.0.113.5", "198.51.100.1", trusted) == "203.0.113.5"
    assert client_address("10.0.0.2", "198.51.100.1, 10.0.0.9", trusted) == "198.51.100.1"
    assert client_address("10.0.0.2", "junk, 198.51.100.1", trusted) == "198.51.100.1"
    assert client_address(None, "198.51.100.1", trusted) == "0.0.0.0"


def test_the_limit_reads_the_forwarded_address_behind_a_trusted_proxy(tmp_path):
    cfg = PublicMapConfig(enabled=True, trusted_proxies=("10.0.0.0/8",), rate_limit=1)
    world = PublicMapWorld(DESC, tmp_path, config=cfg)
    hdr = {"X-Forwarded-For": "198.51.100.1"}
    assert get(world.app, PREFIX + "/nodes", address="10.0.0.2", headers=hdr).status_code == 200
    assert get(world.app, PREFIX + "/nodes", address="10.0.0.3", headers=hdr).status_code == 429
    other = {"X-Forwarded-For": "198.51.100.2"}
    assert get(world.app, PREFIX + "/nodes", address="10.0.0.3", headers=other).status_code == 200


def test_the_feed_reads_no_credential_and_sets_no_cookie():
    here = pathlib.Path(public_map.__file__).parent
    code = {f: re.sub(r'"""[\s\S]*?"""', "", (here / f).read_text()) for f in ("public_map.py", "public_map_store.py")}
    assert set(re.findall(r'headers\.get\("([^"]+)"', code["public_map.py"])) == {"x-forwarded-for"}
    for text in code.values():
        assert not re.search(r"cookie|authorization|\.headers\[|scope\[\"headers\"\]", text, re.I)
    # Nothing of the facade (sessions, cookies) is imported: the feed's only own import is its store reads.
    assert re.findall(r"^from \.\S* import .*$", code["public_map.py"], re.M) == ["from . import public_map_store as store"]
    assert "from ." not in code["public_map_store.py"]


# ---- the store's cost ----

# The catalogue reads as they were before they were driven from the advert index: the rows they return are the rows
# the feed's rules were written against.
_BY_SCAN = "a.rank = (SELECT MAX(b.rank) FROM adverts b WHERE b.public_key = a.public_key)"
_BEFORE = (
    "SELECT a.public_key, a.node_type, a.latitude, a.longitude, a.name, a.first_heard_at FROM adverts a WHERE "
    + _BY_SCAN,
    "SELECT a.public_key, r.source, r.observer_key, r.received_at FROM adverts a"
    " JOIN receptions r ON r.packet_id = a.packet_id WHERE " + _BY_SCAN,
    "SELECT a.public_key, a.first_heard_at, r.source, r.observer_key FROM adverts a"
    " JOIN receptions r ON r.packet_id = a.packet_id WHERE a.rank IS NULL",
)


def _store_with_history(world):
    """Current, passed-over and superseded advertisements, heard by eligible and ineligible receivers."""
    world.transmit("tx_one", ["public_obs", "ineligible_obs"], 30)
    world.transmit("tx_one", ["ineligible_obs"], 20, advert=SimpleNamespace(
        **{**vars(world.advert("tx_one")), "advert_timestamp": 1}))  # older timestamp: passed over
    world.transmit("tx_two", ["public_obs"], 10)
    world.transmit("tx_two", ["public_obs"], 5, advert=SimpleNamespace(
        **{**vars(world.advert("tx_two")), "advert_timestamp": 2}))
    return sqlite3.connect(world.path)


def test_the_catalogue_reads_return_the_rows_the_full_scans_returned(world):
    conn = _store_with_history(world)
    try:
        assert conn.execute("SELECT count(*) FROM adverts WHERE rank IS NULL").fetchone()[0] >= 1
        assert conn.execute("SELECT count(*) FROM adverts WHERE rank IS NOT NULL").fetchone()[0] >= 2
        for before, now in zip(_BEFORE, public_map_store.CATALOGUE_SQL, strict=True):
            old, new = sorted(conn.execute(before).fetchall()), sorted(conn.execute(now).fetchall())
            assert old and new == old, now
    finally:
        conn.close()


def test_no_catalogue_read_scans_the_receptions(world):
    # The receptions are the store's history and grow without bound; a catalogue reload that scans them stopped
    # the feed answering on a 3 GB store. Each read reaches a reception only by its packet, through an index.
    conn = _store_with_history(world)
    try:
        for sql in public_map_store.CATALOGUE_SQL:
            plan = [row[-1] for row in conn.execute("EXPLAIN QUERY PLAN " + sql)]
            assert not [step for step in plan if re.match(r"SCAN (r|receptions)\b", step)], (sql, plan)
            assert not [step for step in plan if re.fullmatch(r"SCAN (a|adverts)", step)], (sql, plan)
            if "receptions" in sql:
                assert any(re.match(r"SEARCH r USING (COVERING )?INDEX \w+ \(packet_id=\?", step) for step in plan), plan
    finally:
        conn.close()


def test_unknown_paths_and_methods_answer_the_error_body_without_a_cookie(world):
    r = get(world.app, PREFIX + "/observers", headers={"Cookie": "__Host-mecon_session=s_x"})
    assert r.status_code == 404 and r.json()["code"] == "not_found" and "set-cookie" not in r.headers


def test_an_empty_or_over_long_cursor_is_refused(world):
    for since in ("", "pmc_", "pmc_" + "A" * 300):
        with pytest.raises(CursorExpired):
            world.feed.events(since)


# ---- what the store cannot be trusted to say ----

def test_a_node_whose_clock_went_back_is_left_out_until_its_new_advertisement_is_current(world):
    # The current advertisement carries a timestamp far ahead; the node's clock then goes back and it advertises
    # with no position. The store keeps the older-clock advertisement from becoming current for its reset margin,
    # so the current row still holds the position the node withdrew: the node is left out.
    receivers = [world.observers["public_obs"]]
    ahead = SimpleNamespace(**{**vars(world.advert("tx_one")), "advert_timestamp": 0xFFFFFFFF})
    world.advertise("tx_one", receivers, world.now - timedelta(seconds=300), advert=ahead)
    world.advance(15)
    assert TX_ONE in listed(world)
    world.advertises_position["tx_one"] = False
    world.transmit("tx_one", ["public_obs"], 3)  # an older timestamp: not current yet
    world.advance(15)
    assert TX_ONE not in listed(world)
    assert pulses(world, TX_ONE) == []


def test_a_late_copy_of_the_current_advertisement_inside_the_margin_does_not_hide_the_node(world):
    world.transmit("tx_one", ["public_obs"], 3)
    world.advance(15)
    assert TX_ONE in listed(world)
    # The same advertisement heard again much later (a repeat, or a replay) is one row: nothing passed over.
    pid = world.advertise("tx_one", [world.observers["public_obs2"]], world.now - timedelta(seconds=3))
    world.advertise("tx_one", [world.observers["private_obs"]], world.now + timedelta(seconds=600),
                    packet_id=pid, advert=SimpleNamespace(**{**vars(world.advert("tx_one")), "advert_timestamp": 1}))
    world.advance(15)
    assert TX_ONE in listed(world)


def test_a_replay_of_an_advertisement_first_heard_long_ago_gives_no_pulse(world):
    pid = world.advertise("tx_one", [world.observers["public_obs"]], world.now - timedelta(seconds=3))
    world.feed.refresh(force=True)
    assert len(pulses(world, TX_ONE)) == 1
    world.advance(120)
    world.advertise("tx_one", [world.observers["public_obs"]], world.now - timedelta(seconds=3), packet_id=pid)
    world.feed.refresh(force=True)
    assert pulses(world, TX_ONE) == []
    world.transmit("tx_one", ["public_obs"], 3)  # a new advertisement still gives one
    assert len(pulses(world, TX_ONE)) == 1


def test_an_advertisement_passed_over_but_heard_only_through_an_ineligible_receiver_does_not_hide_a_node(world):
    world.transmit("tx_one", ["ineligible_obs"], 3, advert=SimpleNamespace(
        **{**vars(world.advert("tx_one")), "advert_timestamp": 1}))  # older timestamp: not taken
    world.advance(15)
    assert TX_ONE in listed(world)


def test_a_trace_path_is_never_read_as_hop_hashes(world):
    # A TRACE packet's path bytes are signal readings; here they happen to equal two repeaters' key prefixes.
    path = bytes.fromhex(REP_A[:4] + REP_B[:4])
    source, key = world.observers["public_obs"]
    at = public_map_replay.stamp(world.now - timedelta(seconds=3))
    world.capture += 1
    with world.store.batch() as b:
        b.see_packet("7ACE000000000001", "TRACE", at)
        b.add_reception({"capture_id": world.capture, "packet_id": "7ACE000000000001", "source": source,
                         "observer_key": key, "received_at": at, "device_observed_at": None, "rssi": -90.0,
                         "snr": 5.0, "hop_count": 2, "route_type": 1})
        b.add_path(world.capture, 2, path)
    world.feed.refresh(force=True)
    assert events(world) == []


def test_an_advertisement_that_never_became_current_gives_no_pulse(world):
    world.transmit("tx_one", ["public_obs"], 3)
    older = SimpleNamespace(**{**vars(world.advert("tx_one")), "advert_timestamp": 1})  # passed over by the store
    world.transmit("tx_one", ["public_obs"], 3, advert=older)
    assert TX_ONE in listed(world)
    assert len(pulses(world, TX_ONE)) == 1


def test_an_eligibility_provider_that_raises_publishes_nothing_and_revokes_everything(world, caplog):
    first = world.feed.events(None)["cursor"]
    assert TX_ONE in listed(world) and TX_TWO in listed(world)
    good = world.eligibility

    class FleetMembershipUnreadable(Exception):
        pass

    def broken():
        raise FleetMembershipUnreadable("synthetic detail that must not be logged")
    world.feed._eligibility = broken
    world.now += timedelta(seconds=1)
    world.feed.refresh(force=True)  # does not raise, and does not wait for the catalogue's next re-read
    assert listed(world) == {}
    revoked = {e["public_node_id"] for e in events(world, first) if e["kind"] == "node_revoked"}
    assert {TX_ONE, TX_TWO} <= revoked
    world.transmit("tx_one", ["public_obs"], 3)
    assert events(world) == []
    assert "FleetMembershipUnreadable" in caplog.text and "synthetic detail" not in caplog.text
    world.feed._eligibility = lambda: good
    world.advance(15)
    assert TX_ONE in listed(world)


@pytest.mark.parametrize("after_s, shown", [(60, True), (61, False)])
def test_the_stale_margin_is_sixty_seconds_exactly(world, after_s, shown):
    current_at = world.now - timedelta(seconds=3)
    world.advertise("tx_one", [world.observers["public_obs"]], current_at)
    passed_over = SimpleNamespace(**{**vars(world.advert("tx_one")), "advert_timestamp": 1})
    world.now += timedelta(seconds=after_s + 3)
    world.advertise("tx_one", [world.observers["public_obs"]], current_at + timedelta(seconds=after_s),
                    advert=passed_over)
    world.advance(15)
    assert (TX_ONE in listed(world)) is shown
