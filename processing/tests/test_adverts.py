"""The advertisement and path projection the anonymous public map feed reads. All keys, names and positions are
made up."""

import sqlite3
import struct

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from helpers import ListSource, env_cap, make, packet
from mecon_processing.adverts import parse_advert, verified
from mecon_processing.processor import Processor
from mecon_processing.store import CLOCK_RESET_MARGIN_S, supersedes

NODE = Ed25519PrivateKey.from_private_bytes(bytes(range(32)))
NODE2 = Ed25519PrivateKey.from_private_bytes(bytes(range(100, 132)))
ATTACKER = Ed25519PrivateKey.from_private_bytes(bytes(range(200, 232)))


def pub(node):
    return node.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)


KEY = pub(NODE)
KEY2 = pub(NODE2)
SIG = bytes([0xAA]) * 64


def app_data(node_type=2, pos=None, name=None, feat1=False, feat2=False):
    flags = node_type
    out = b""
    if pos is not None:
        flags |= 0x10
        out += struct.pack("<ii", round(pos[0] * 1_000_000), round(pos[1] * 1_000_000))
    if feat1:
        flags |= 0x20
        out += b"\x01\x02"
    if feat2:
        flags |= 0x40
        out += b"\x03\x04"
    if name is not None:
        flags |= 0x80
        out += name.encode() if isinstance(name, str) else name
    return bytes([flags]) + out


def advert(key=KEY, ts=1000, app=None, sig=SIG):
    """An advertisement payload with a given (by default junk) signature."""
    return key + struct.pack("<I", ts) + sig + (app if app is not None else app_data())


def signed(node=NODE, ts=1000, app=None):
    """An advertisement payload the node itself signed."""
    app = app if app is not None else app_data()
    key, ts_b = pub(node), struct.pack("<I", ts)
    return key + ts_b + node.sign(key + ts_b + app) + app


# ---- the decoder ----------------------------------------------------------------------------------------------

def test_a_full_advertisement_decodes_every_field():
    a = parse_advert(advert(app=app_data(2, (55.5, 12.25), "Hill Repeater")))
    assert a.public_key == KEY.hex().upper() and len(a.public_key) == 64
    assert a.advert_timestamp == 1000
    assert a.signature == SIG.hex().upper()
    assert (a.node_type, a.latitude, a.longitude, a.name) == ("repeater", 55.5, 12.25, "Hill Repeater")


def test_the_signed_bytes_are_the_key_the_timestamp_and_the_app_data_without_the_signature():
    app = app_data(1, (1.5, -2.5), "x")
    a = parse_advert(advert(ts=7, app=app))
    assert a.signed == KEY + struct.pack("<I", 7) + app


def test_a_signature_by_the_node_verifies_and_any_other_does_not():
    good = signed(ts=7, app=app_data(2, (55.5, 12.25), "Hill"))
    assert verified(parse_advert(good))
    assert not verified(parse_advert(advert(ts=7)))  # a junk signature
    # A real signature over the same bytes by another key.
    app = app_data(2, (55.5, 12.25), "Hill")
    other = KEY + struct.pack("<I", 7) + ATTACKER.sign(KEY + struct.pack("<I", 7) + app) + app
    assert not verified(parse_advert(other))
    # The node's own signature, with one bit of the timestamp, the app data or the signature changed.
    for i in (33, len(good) - 1, 40):
        bad = bytearray(good)
        bad[i] ^= 0x01
        assert not verified(parse_advert(bytes(bad))), i
    # A key that is not a point on the curve verifies nothing (and raises nothing).
    assert not verified(parse_advert(advert(key=b"\xff" * 32)))


def test_the_clock_reset_margin_is_one_hour_and_exclusive():
    held = "2026-01-01T00:00:00.000Z"
    assert CLOCK_RESET_MARGIN_S == 3600
    assert supersedes(2, "2026-01-01T00:00:00.000Z", 1, held)
    assert not supersedes(1, "2026-01-01T00:00:00.000Z", 1, held)
    assert not supersedes(0, "2026-01-01T01:00:00.000Z", 1, held)  # exactly the margin: not yet
    assert supersedes(0, "2026-01-01T01:00:00.001Z", 1, held)


@pytest.mark.parametrize("t,name", [(1, "companion"), (2, "repeater"), (3, "room"), (4, "sensor"), (0, None), (5, None), (15, None)])
def test_node_types(t, name):
    assert parse_advert(advert(app=app_data(t))).node_type == name


def test_no_position_flag_means_no_position_even_when_bytes_follow():
    a = parse_advert(advert(app=bytes([0x02]) + struct.pack("<ii", 55_000_000, 12_000_000)))
    assert a.latitude is None and a.longitude is None


def test_negative_positions_and_the_feature_bytes_before_the_name():
    a = parse_advert(advert(app=app_data(3, (-33.75, -70.125), "Room", feat1=True, feat2=True)))
    assert (a.latitude, a.longitude, a.name) == (-33.75, -70.125, "Room")


def test_one_feature_flag_skips_two_bytes_only():
    a = parse_advert(advert(app=app_data(2, None, "AB", feat2=True)))
    assert a.name == "AB"


def test_a_name_stops_at_a_nul_and_an_empty_name_is_none():
    assert parse_advert(advert(app=app_data(2, None, b"Name\x00junk"))).name == "Name"
    assert parse_advert(advert(app=app_data(2, None, b""))).name is None
    assert parse_advert(advert(app=app_data(2))).name is None


@pytest.mark.parametrize("payload,why", [
    (KEY + struct.pack("<I", 1) + SIG, "no app data"),
    (KEY + struct.pack("<I", 1) + SIG[:63], "a short signature"),
    (advert(app=bytes([0x12]) + b"\x00" * 7), "a position cut short"),
    (advert(app=bytes([0x22])), "a feature cut short"),
    (advert(app=bytes([0x42, 0x01])), "the second feature cut short"),
    (advert(app=app_data(2, None, b"\xff\xfe")), "a name that is not UTF-8"),
    (advert(app=app_data(2, None, "n" * 65)), "a name over 64 bytes"),
    (advert(app=bytes([0x12]) + struct.pack("<ii", 91_000_000, 0)), "a latitude past the pole"),
    (advert(app=bytes([0x12]) + struct.pack("<ii", 0, -181_000_000)), "a longitude past the antimeridian"),
])
def test_refused(payload, why):
    assert parse_advert(payload) is None, why


def test_the_limits_themselves_are_accepted():
    assert parse_advert(advert(app=app_data(2, None, "n" * 64))).name == "n" * 64
    a = parse_advert(advert(app=bytes([0x12]) + struct.pack("<ii", 90_000_000, -180_000_000)))
    assert (a.latitude, a.longitude) == (90.0, -180.0)


# ---- the projection in the processor ---------------------------------------------------------------------------

def adv_cap(cid, node=NODE, ts=1000, app=None, at="2026-01-01T00:00:00.000Z", source="own-broker", path=b"",
            hash_mode=0, observer="obs-1", payload=None):
    payload = payload if payload is not None else signed(node, ts, app)
    return env_cap(cid, packet(ptype=4, payload=payload, path=path, hash_mode=hash_mode).hex(), at=at, source=source,
                   topic=f"meshcore/AB12/{observer}/packets")


def H(node=NODE):
    return pub(node).hex().upper()


def test_an_advertisement_reception_records_the_node_and_who_heard_it(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([adv_cap(1, app=app_data(2, (55.5, 12.25), "Hill"))]))
    [a] = store.adverts()
    assert (a["public_key"], a["node_type"], a["latitude"], a["longitude"], a["name"], a["rank"]) == (
        H(), "repeater", 55.5, 12.25, "Hill", 1)
    assert a["packet_id"] == store.receptions()[0]["packet_id"]
    assert a["first_heard_at"] == "2026-01-01T00:00:00.000Z"
    assert store.advert_hearings() == [{"public_key": H(), "source": "own-broker", "observer_key": "obs-1",
                                        "last_heard_at": "2026-01-01T00:00:00.000Z"}]
    assert store.advert_hearers(a["packet_id"]) == [{"source": "own-broker", "observer_key": "obs-1"}]


def test_the_newest_advertisement_by_the_nodes_own_clock_wins(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([
        adv_cap(1, ts=2000, app=app_data(2, (10.0, 10.0), "New"), at="2026-01-01T00:00:00.000Z"),
        adv_cap(2, ts=1000, app=app_data(2, (20.0, 20.0), "Old"), at="2026-01-01T00:01:00.000Z"),
    ]))
    [cur] = store.current_adverts()
    assert (cur["name"], cur["latitude"], cur["advert_timestamp"], cur["rank"]) == ("New", 10.0, 2000, 1)
    # The older one is kept, never current, so a replay of it is recognised.
    assert [(a["name"], a["rank"]) for a in store.adverts()] == [("New", 1), ("Old", None)]
    # The older advertisement was still heard: the hearing's last-heard time moves.
    assert store.advert_hearings()[0]["last_heard_at"] == "2026-01-01T00:01:00.000Z"


def test_an_equal_timestamp_keeps_the_advertisement_already_held(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([adv_cap(1, ts=5, app=app_data(2, None, "First")), adv_cap(2, ts=5, app=app_data(2, None, "Second"))]))
    assert store.current_adverts()[0]["name"] == "First"


def test_a_newer_advertisement_without_a_position_withdraws_the_position(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([adv_cap(1, ts=1, app=app_data(2, (55.5, 12.25), "Hill")), adv_cap(2, ts=2, app=app_data(2, None, "Hill"))]))
    [a] = store.current_adverts()
    assert a["latitude"] is None and a["longitude"] is None and a["rank"] == 2


# ---- forged advertisements -------------------------------------------------------------------------------------

def test_a_forged_far_future_advertisement_does_not_displace_the_genuine_one(tmp_path):
    """A real node's key, timestamp 0xFFFFFFFF and a junk signature (and one signed by another key): still a
    reception, but no advertisement and no hearing; the genuine one stays current and a later genuine one wins."""
    store, p = make(tmp_path)
    forged = advert(ts=0xFFFFFFFF, app=app_data(2, (1.5, 1.5), "Fake"))
    app = app_data(2, (2.5, 2.5), "Fake2")
    ts_b = struct.pack("<I", 0xFFFFFFFF)
    forged2 = KEY + ts_b + ATTACKER.sign(KEY + ts_b + app) + app
    p.drain(ListSource([
        adv_cap(1, ts=1000, app=app_data(2, (55.5, 12.25), "Hill"), at="2026-01-01T00:00:00.000Z"),
        adv_cap(2, payload=forged, at="2026-01-01T00:01:00.000Z", observer="obs-2"),
        adv_cap(3, payload=forged2, at="2026-01-01T03:00:00.000Z", observer="obs-2"),
    ]))
    assert [o["outcome"] for o in store.outcomes()] == ["reception"] * 3
    [cur] = store.current_adverts()
    assert (cur["name"], cur["advert_timestamp"]) == ("Hill", 1000)
    assert len(store.adverts()) == 1
    # The forgeries are no hearing of the node, even from another observer.
    assert [h["observer_key"] for h in store.advert_hearings()] == ["obs-1"]
    p.drain(ListSource([adv_cap(4, ts=1001, app=app_data(2, (56.0, 12.0), "Hill"), at="2026-01-01T00:02:00.000Z")]))
    [cur] = store.current_adverts()
    assert (cur["advert_timestamp"], cur["latitude"], cur["rank"]) == (1001, 56.0, 2)


def test_a_forged_advertisement_of_an_unknown_node_records_nothing(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([adv_cap(1, payload=advert(key=KEY2, ts=5))]))
    assert store.adverts() == [] and store.advert_hearings() == []


# ---- eligibility: hearings per source and observer, advertisements tied to their receptions --------------------

def test_hearings_are_kept_per_source_and_observer(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([
        adv_cap(1, ts=1, at="2026-01-01T00:05:00.000Z", observer="obs-1"),
        adv_cap(2, ts=2, at="2026-01-01T00:01:00.000Z", observer="obs-1"),
        adv_cap(3, ts=3, at="2026-01-01T00:02:00.000Z", observer="obs-2"),
        adv_cap(4, ts=4, at="2026-01-01T00:03:00.000Z", source="second-broker", observer="obs-1"),
        env_cap(5, packet(ptype=4, payload=signed(ts=5)).hex(), at="2026-01-01T00:04:00.000Z", topic="x/packets"),
    ]))
    assert [(h["source"], h["observer_key"], h["last_heard_at"]) for h in store.advert_hearings()] == [
        ("own-broker", "", "2026-01-01T00:04:00.000Z"),  # a reception that names no observer
        ("own-broker", "obs-1", "2026-01-01T00:05:00.000Z"),  # never moves back
        ("own-broker", "obs-2", "2026-01-01T00:02:00.000Z"),
        ("second-broker", "obs-1", "2026-01-01T00:03:00.000Z"),
    ]


def test_the_data_shows_a_newer_advertisement_was_heard_only_privately(tmp_path):
    """An eligible source heard an older advertisement; a private source alone heard a newer one with a new
    position. The newer one is current, and its receptions show only the private source, so a feed can refuse
    its position; the older one's show the eligible source."""
    store, p = make(tmp_path, sources={"own-broker": "observer_envelope", "private-broker": "observer_envelope"})
    p.drain(ListSource([
        adv_cap(1, ts=1000, app=app_data(2, (55.5, 12.25), "Hill"), source="own-broker", observer="obs-1"),
        adv_cap(2, ts=2000, app=app_data(2, (40.0, 8.0), "Hill"), source="private-broker", observer="obs-9",
                at="2026-01-01T00:10:00.000Z"),
    ]))
    old, new = store.adverts()
    assert (old["rank"], old["latitude"], new["rank"], new["latitude"]) == (1, 55.5, 2, 40.0)
    assert store.current_adverts()[0]["packet_id"] == new["packet_id"]
    assert store.advert_hearers(old["packet_id"]) == [{"source": "own-broker", "observer_key": "obs-1"}]
    assert store.advert_hearers(new["packet_id"]) == [{"source": "private-broker", "observer_key": "obs-9"}]
    # The same through SQL alone: the newest advertisement an eligible receiver heard is the older one.
    conn = sqlite3.connect(store.path)
    row = conn.execute(
        "SELECT a.latitude, a.rank FROM adverts a JOIN receptions r ON r.packet_id = a.packet_id"
        " WHERE a.public_key = ? AND a.rank IS NOT NULL AND r.source = 'own-broker' AND r.observer_key = 'obs-1'"
        " ORDER BY a.rank DESC LIMIT 1", (H(),)).fetchone()
    conn.close()
    assert row == (55.5, 1)


# ---- clock reset ------------------------------------------------------------------------------------------------

def test_a_withdrawal_after_a_clock_reset_is_accepted_after_the_margin(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([
        adv_cap(1, ts=500_000, app=app_data(2, (55.5, 12.25), "Hill"), at="2026-01-01T00:00:00.000Z"),
        # Within the margin an older timestamp is not a reset: kept, not current.
        adv_cap(2, ts=100, app=app_data(2, None, "Hill"), at="2026-01-01T00:59:00.000Z"),
        # After the margin it is: the node's clock went back, and it no longer shares its position.
        adv_cap(3, ts=120, app=app_data(2, None, "Hill"), at="2026-01-01T01:00:00.001Z"),
    ]))
    assert [a["rank"] for a in store.adverts()] == [1, 2, None]
    [cur] = store.current_adverts()
    assert (cur["advert_timestamp"], cur["latitude"], cur["longitude"]) == (120, None, None)
    # From there the node's clock runs on: its next advertisement wins by timestamp.
    p.drain(ListSource([adv_cap(4, ts=121, app=app_data(2, None, "Hill2"), at="2026-01-01T01:01:00.000Z")]))
    assert store.current_adverts()[0]["name"] == "Hill2"


def test_a_replay_of_a_stored_advertisement_after_the_margin_changes_nothing(tmp_path):
    store, p = make(tmp_path)
    old = signed(ts=1, app=app_data(2, (55.5, 12.25), "Hill"))
    p.drain(ListSource([
        adv_cap(1, payload=old, at="2026-01-01T00:00:00.000Z"),
        adv_cap(2, ts=2, app=app_data(2, None, "Hill"), at="2026-01-01T00:01:00.000Z"),
        adv_cap(3, payload=old, at="2026-01-01T05:00:00.000Z", observer="obs-2"),
    ]))
    assert [o["outcome"] for o in store.outcomes()] == ["reception"] * 3
    [cur] = store.current_adverts()
    assert (cur["advert_timestamp"], cur["latitude"]) == (2, None)
    assert [(a["advert_timestamp"], a["rank"], a["first_heard_at"]) for a in store.adverts()] == [
        (1, 1, "2026-01-01T00:00:00.000Z"), (2, 2, "2026-01-01T00:01:00.000Z")]
    # The replay is still a hearing by the observer that heard it.
    assert [h["observer_key"] for h in store.advert_hearings()] == ["obs-1", "obs-2"]


def test_a_forged_old_advertisement_after_the_margin_is_no_reset(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([
        adv_cap(1, ts=500_000, app=app_data(2, None, "Hill"), at="2026-01-01T00:00:00.000Z"),
        adv_cap(2, payload=advert(ts=1, app=app_data(2, (1.5, 1.5), "Fake")), at="2026-01-01T09:00:00.000Z"),
    ]))
    [cur] = store.current_adverts()
    assert (cur["advert_timestamp"], cur["latitude"]) == (500_000, None)
    assert len(store.adverts()) == 1


# ---- receptions, duplicates, other types ------------------------------------------------------------------------

def test_an_advertisement_that_does_not_decode_is_still_a_reception_and_records_no_node(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([env_cap(1, packet(ptype=4, payload=KEY + b"\x00" * 10).hex())]))
    assert [o["outcome"] for o in store.outcomes()] == ["reception"]
    assert len(store.receptions()) == 1
    assert store.adverts() == [] and store.advert_hearings() == []


def test_a_packet_of_another_type_records_no_node(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([env_cap(1, packet(ptype=2, payload=signed()).hex())]))
    assert store.adverts() == []


def test_a_duplicate_report_records_nothing_new(tmp_path):
    store, p = make(tmp_path)
    hexs = packet(ptype=4, payload=signed(ts=1)).hex()
    c1 = env_cap(1, hexs, env_ts=1767225600, at="2026-01-01T00:00:00.000Z")
    c2 = env_cap(2, hexs, env_ts=1767225600, at="2026-01-01T00:09:00.000Z")
    p.drain(ListSource([c1, c2]))
    assert [o.get("reason") for o in store.outcomes()] == [None, "duplicate_report"]
    # The duplicate report is not a hearing: the last-heard time stays at the first report.
    assert store.advert_hearings()[0]["last_heard_at"] == "2026-01-01T00:00:00.000Z"
    assert len(store.adverts()) == 1


# ---- paths -------------------------------------------------------------------------------------------------------

def test_paths_are_kept_with_their_hash_size_and_none_for_a_direct_packet(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([
        adv_cap(1, path=b"", hash_mode=0),
        env_cap(2, packet(ptype=2, path=bytes([0xA1, 0xB2]), hash_mode=0).hex()),
        env_cap(3, packet(ptype=2, path=bytes([0xA1, 0xB2, 0xC3, 0xD4]), hash_mode=1).hex()),
        env_cap(4, packet(ptype=2, path=bytes(range(6)), hash_mode=2).hex()),
    ]))
    assert store.reception_paths() == [
        {"capture_id": 2, "hash_size": 1, "path_hex": "A1B2"},
        {"capture_id": 3, "hash_size": 2, "path_hex": "A1B2C3D4"},
        {"capture_id": 4, "hash_size": 3, "path_hex": "000102030405"},
    ]


def test_a_trace_packets_path_of_snr_bytes_is_never_stored_as_hashes(tmp_path):
    """A forwarding node appends its measured SNR (times four, as a signed byte) to a TRACE packet's path; the hop
    hashes are in the payload. The same path bytes on another packet type are hashes and are kept."""
    snr = bytes([0x28, 0xF4, 0x1C])  # +10.0, -3.0, +7.0 dB
    trace_payload = b"\x01\x02\x03\x04" + b"\x00" * 4 + b"\x00" + bytes([0xA1, 0xB2, 0xC3, 0xD4])
    store, p = make(tmp_path)
    p.drain(ListSource([
        env_cap(1, packet(route=2, ptype=9, path=snr, payload=trace_payload).hex()),
        env_cap(2, packet(ptype=2, path=snr).hex()),
    ]))
    assert [o["outcome"] for o in store.outcomes()] == ["reception", "reception"]
    assert store.reception_paths() == [{"capture_id": 2, "hash_size": 1, "path_hex": "28F41C"}]


# ---- backfill ---------------------------------------------------------------------------------------------------

def _no_projection(monkeypatch):
    import mecon_processing.processor as proc
    monkeypatch.setattr(proc.Processor, "_project_advert", staticmethod(lambda b, r, parsed: False))


def test_backfill_replays_processed_advertisements_once(tmp_path, monkeypatch):
    caps = [
        adv_cap(1, ts=1, app=app_data(2, (55.5, 12.25), "Hill"), at="2026-01-01T00:00:00.000Z"),
        adv_cap(2, payload=advert(ts=0xFFFFFFFF), at="2026-01-01T00:00:30.000Z"),  # forged
        adv_cap(3, ts=2, app=app_data(2, None, "Hill"), at="2026-01-01T00:01:00.000Z", observer="obs-2"),
        env_cap(4, packet(ptype=4, payload=signed(ts=2, app=app_data(2, None, "Hill"))).hex(),
                env_ts=1767225600, at="2026-01-01T00:02:00.000Z", topic="meshcore/AB12/obs-3/packets"),
        env_cap(5, packet(ptype=4, payload=signed(ts=2, app=app_data(2, None, "Hill"))).hex(),
                env_ts=1767225600, at="2026-01-01T00:03:00.000Z", topic="meshcore/AB12/obs-3/packets"),  # duplicate
        adv_cap(6, node=NODE2, ts=7, app=app_data(3, (40.0, 8.0), "Room"), at="2026-01-01T00:04:00.000Z"),
        adv_cap(7, node=NODE2, ts=8, app=app_data(3, (41.0, 8.0), "Room"), at="2026-01-01T00:05:00.000Z"),
    ]
    live, lp = make(tmp_path, name="live.sqlite3")
    lp.drain(ListSource(caps))
    # A store that processed the first six before the projection existed; it is backfilled before the new version
    # processes the seventh (the order the README gives).
    store, p = make(tmp_path, name="old.sqlite3")
    with monkeypatch.context() as m:
        _no_projection(m)
        p.drain(ListSource(caps[:6]))
    assert store.adverts() == []
    src = ListSource(caps)
    # Captures 1, 3, 4 and 6: not the forgery (2), the duplicate report (5), or 7 (past the progress mark).
    assert p.backfill_adverts(src) == 4
    p.drain(src)
    projection = (store.adverts(), store.current_adverts(), store.advert_hearings())
    assert projection == (live.adverts(), live.current_adverts(), live.advert_hearings())
    assert [a["rank"] for a in store.adverts()] == [1, 2, 1, 2]
    # A rerun replays 1, 3, 4, 6 and 7 (7 was projected live) and changes nothing.
    assert p.backfill_adverts(src) == 5
    assert (store.adverts(), store.current_adverts(), store.advert_hearings()) == projection
    # The contract outputs are untouched by the backfill.
    for read in ("packets", "receptions", "outcomes", "hours"):
        assert getattr(store, read)() == getattr(live, read)(), read
    assert store.progress() == 7


def test_backfill_stops_at_the_progress_mark_and_passes_over_unconfigured_sources(tmp_path, monkeypatch):
    caps = [adv_cap(1, ts=1), adv_cap(2, node=NODE2, ts=1)]
    store, p = make(tmp_path)
    with monkeypatch.context() as m:
        _no_projection(m)
        p.drain(ListSource(caps[:1]))
    assert p.backfill_adverts(ListSource(caps)) == 1  # capture 2 is pending, not processed: left to live
    assert [a["public_key"] for a in store.adverts()] == [H()]
    # The same captures, backfilled by a processor that no longer has their source configured.
    other, full = make(tmp_path, name="b.sqlite3")
    with monkeypatch.context() as m:
        _no_projection(m)
        full.drain(ListSource(caps))
    narrow = Processor(other, {"second-broker": "observer_envelope"})
    assert narrow.backfill_adverts(ListSource(caps)) == 0
    assert other.adverts() == []


def test_backfill_from_the_command_line(tmp_path, monkeypatch, capsys):
    from test_main import write_config
    from mecon_processing.__main__ import main
    from mecon_processing.store import Store
    from test_archive_e2e import SHAPE

    conn = sqlite3.connect(tmp_path / "archive.sqlite3")
    conn.execute(SHAPE)
    for i, (ts, at) in enumerate([(1, "2026-01-01T00:00:00.000Z"), (2, "2026-01-01T00:01:00.000Z")]):
        payload = adv_cap(i + 1, ts=ts, app=app_data(2, (55.5 + i, 12.25), "Hill"), at=at)["payload"]
        conn.execute("INSERT INTO captures (source, topic, payload, payload_size, content_hash, stub, retained,"
                     " received_at) VALUES (?,?,?,?,?,?,?,?)",
                     ("own-broker", "meshcore/AB12/obs-1/packets", payload, len(payload), "0" * 64, 0, 0, at))
    conn.commit()
    conn.close()
    cfg = write_config(tmp_path)
    with monkeypatch.context() as m:
        _no_projection(m)
        assert main(["--config", cfg, "--once"]) == 0
    s = Store(str(tmp_path / "out.sqlite3"))
    assert s.adverts() == []
    assert main(["--config", cfg, "--backfill-adverts"]) == 0
    assert main(["--config", cfg, "--backfill-adverts"]) == 0
    assert capsys.readouterr().out.count("backfill: 2 advertisement receptions replayed") == 2
    assert [(a["advert_timestamp"], a["rank"]) for a in s.adverts()] == [(1, 1), (2, 2)]
    assert s.current_adverts()[0]["latitude"] == 56.5


def test_the_projection_leaves_the_contract_outputs_unchanged(tmp_path, monkeypatch):
    """Two stores fed the same captures, one through a processor whose projection writes are disabled: the
    packets, receptions, outcomes and hours the processing contract fixes are equal."""
    caps = [adv_cap(1, app=app_data(2, (55.5, 12.25), "Hill")), env_cap(2, packet(ptype=2, path=b"\x01\x02").hex())]
    s1, p1 = make(tmp_path, name="a.sqlite3")
    p1.drain(ListSource(caps))
    s2, p2 = make(tmp_path, name="b.sqlite3")
    with monkeypatch.context() as m:
        _no_projection(m)
        p2.drain(ListSource(caps))
    for read in ("packets", "receptions", "outcomes", "hours"):
        assert getattr(s1, read)() == getattr(s2, read)(), read
    assert s1.adverts() and not s2.adverts()
