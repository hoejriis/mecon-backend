"""The advertisement and path projection the anonymous public map feed reads. All keys, names and positions are
made up."""

import struct

import pytest

from helpers import ListSource, env_cap, make, packet
from mecon_processing.adverts import parse_advert

KEY = bytes(range(32))
KEY2 = bytes(range(100, 132))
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


def advert(key=KEY, ts=1000, app=None):
    return key + struct.pack("<I", ts) + SIG + (app if app is not None else app_data())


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
    assert bytes.fromhex(a.signed_hex) == KEY + struct.pack("<I", 7) + app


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

def adv_cap(cid, key=KEY, ts=1000, app=None, at="2026-01-01T00:00:00.000Z", source="own-broker", path=b"", hash_mode=0):
    return env_cap(cid, packet(ptype=4, payload=advert(key, ts, app), path=path, hash_mode=hash_mode).hex(), at=at, source=source)


def test_an_advertisement_reception_records_the_node_and_who_heard_it(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([adv_cap(1, app=app_data(2, (55.5, 12.25), "Hill"))]))
    [a] = store.adverts()
    assert (a["public_key"], a["node_type"], a["latitude"], a["longitude"], a["name"]) == (KEY.hex().upper(), "repeater", 55.5, 12.25, "Hill")
    assert a["packet_id"] == store.receptions()[0]["packet_id"]
    assert store.advert_sources() == [{"public_key": KEY.hex().upper(), "source": "own-broker", "last_heard_at": "2026-01-01T00:00:00.000Z"}]


def test_the_newest_advertisement_by_the_nodes_own_clock_wins(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([
        adv_cap(1, ts=2000, app=app_data(2, (10.0, 10.0), "New"), at="2026-01-01T00:00:00.000Z"),
        adv_cap(2, ts=1000, app=app_data(2, (20.0, 20.0), "Old"), at="2026-01-01T00:01:00.000Z"),
    ]))
    [a] = store.adverts()
    assert (a["name"], a["latitude"], a["advert_timestamp"]) == ("New", 10.0, 2000)
    # The older advertisement was still heard: the source's last-heard time moves.
    assert store.advert_sources()[0]["last_heard_at"] == "2026-01-01T00:01:00.000Z"


def test_an_equal_timestamp_keeps_the_advertisement_already_held(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([adv_cap(1, ts=5, app=app_data(2, None, "First")), adv_cap(2, ts=5, app=app_data(2, None, "Second"))]))
    assert store.adverts()[0]["name"] == "First"


def test_a_newer_advertisement_without_a_position_withdraws_the_position(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([adv_cap(1, ts=1, app=app_data(2, (55.5, 12.25), "Hill")), adv_cap(2, ts=2, app=app_data(2, None, "Hill"))]))
    [a] = store.adverts()
    assert a["latitude"] is None and a["longitude"] is None


def test_last_heard_is_kept_per_source_and_never_moves_back(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([
        adv_cap(1, ts=1, at="2026-01-01T00:05:00.000Z", source="own-broker"),
        adv_cap(2, ts=2, at="2026-01-01T00:01:00.000Z", source="own-broker"),
        adv_cap(3, ts=3, at="2026-01-01T00:02:00.000Z", source="second-broker"),
    ]))
    rows = {r["source"]: r["last_heard_at"] for r in store.advert_sources()}
    assert rows == {"own-broker": "2026-01-01T00:05:00.000Z", "second-broker": "2026-01-01T00:02:00.000Z"}


def test_an_advertisement_that_does_not_decode_is_still_a_reception_and_records_no_node(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([env_cap(1, packet(ptype=4, payload=KEY + b"\x00" * 10).hex())]))
    assert [o["outcome"] for o in store.outcomes()] == ["reception"]
    assert store.adverts() == [] and store.advert_sources() == []


def test_a_packet_of_another_type_records_no_node(tmp_path):
    store, p = make(tmp_path)
    p.drain(ListSource([env_cap(1, packet(ptype=2, payload=advert()).hex())]))
    assert store.adverts() == []


def test_a_duplicate_report_records_nothing_new(tmp_path):
    store, p = make(tmp_path)
    hexs = packet(ptype=4, payload=advert(ts=1)).hex()
    c1 = env_cap(1, hexs, env_ts=1767225600, at="2026-01-01T00:00:00.000Z")
    c2 = env_cap(2, hexs, env_ts=1767225600, at="2026-01-01T00:09:00.000Z")
    p.drain(ListSource([c1, c2]))
    assert [o.get("reason") for o in store.outcomes()] == [None, "duplicate_report"]
    # The duplicate report is not a hearing: the last-heard time stays at the first report.
    assert store.advert_sources()[0]["last_heard_at"] == "2026-01-01T00:00:00.000Z"
    assert len(store.adverts()) == 1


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


def test_the_projection_leaves_the_contract_outputs_unchanged(tmp_path):
    """Two stores fed the same captures, one through a processor whose projection writes are disabled: the
    packets, receptions, outcomes and hours the processing contract fixes are equal."""
    caps = [adv_cap(1, app=app_data(2, (55.5, 12.25), "Hill")), env_cap(2, packet(ptype=2, path=b"\x01\x02").hex())]
    s1, p1 = make(tmp_path, name="a.sqlite3")
    p1.drain(ListSource(caps))
    s2, p2 = make(tmp_path, name="b.sqlite3")
    import mecon_processing.processor as proc
    orig = proc.parse_advert
    proc.parse_advert = lambda payload: None
    try:
        p2.drain(ListSource(caps))
    finally:
        proc.parse_advert = orig
    for read in ("packets", "receptions", "outcomes", "hours"):
        assert getattr(s1, read)() == getattr(s2, read)(), read
    assert s1.adverts() and not s2.adverts()
