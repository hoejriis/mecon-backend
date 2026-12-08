"""The Meshat feed's shape (synthetic: made-up keys and bytes, laid out as the public MeshCore observer packet logger
documents it) through the observer_envelope adapter and the processor."""
import json

from helpers import ListSource, cap, make, packet

from mecon_processing.adapters import extract, observer_key

KEY = "A1B2C3D4" * 8  # an observer public key as the broker spells it: 64 upper-case hex digits
TOPIC = f"meshcore/STO/{KEY}/packets"
RAW = packet(route=1, ptype=4, payload=b"meshat").hex().upper()
AT = "2026-12-08T12:00:00.000Z"


def body(**kw):
    env = {"origin": "an observer", "origin_id": KEY, "timestamp": "2026-12-08T12:00:00.191561", "type": "PACKET",
           "direction": "rx", "time": "12:00:00", "date": "8/12/2026", "len": "12", "packet_type": "4",
           "route": "F", "payload_len": "8", "raw": RAW, "SNR": "4", "RSSI": "-93", "score": "1000",
           "hash": "AC9D2DDDD8395712"}
    env.update(kw)
    return json.dumps(env).encode()


def test_the_observer_is_the_64_hex_key_in_the_topic():
    k = observer_key("observer_envelope", TOPIC)
    assert k == KEY and len(k) == 64 and int(k, 16) >= 0


def test_a_packets_message_gives_bytes_and_string_readings():
    x = extract("observer_envelope", TOPIC, body(), AT)
    assert x.skip is None and x.data == bytes.fromhex(RAW)
    assert (x.rssi, x.snr) == (-93.0, 4.0)
    assert x.device_observed_at is None  # the feed's "timestamp" is an ISO string, not an epoch the adapter trusts


def test_other_subtopics_and_own_transmissions_are_not_packets():
    for sub in ("status", "neighbors", "error"):
        assert extract("observer_envelope", f"meshcore/STO/{KEY}/{sub}", body(), AT).skip == "not_a_packet"
    assert extract("observer_envelope", TOPIC, body(direction="tx"), AT).skip == "not_a_packet"


def test_origin_id_must_name_the_topic_key_whatever_its_case():
    assert extract("observer_envelope", TOPIC, body(origin_id=KEY.lower()), AT).skip is None
    assert extract("observer_envelope", TOPIC, body(origin_id="F" * 64), AT).skip == "origin_mismatch"


def test_the_processor_makes_a_reception_per_observer(tmp_path):
    other = "0F" * 32
    store, proc = make(tmp_path, sources={"meshat": "observer_envelope"})
    proc.drain(ListSource([
        cap(1, body(), source="meshat", topic=TOPIC, at=AT),
        cap(2, body(origin_id=other), source="meshat", topic=f"meshcore/GOT/{other}/packets", at=AT),
        cap(3, body(), source="meshat", topic=f"meshcore/STO/{KEY}/status", at=AT)]))
    rows = store.receptions()
    assert [(r["source"], r["observer_key"]) for r in rows] == [("meshat", KEY), ("meshat", other)]
    assert rows[0]["packet_id"] == rows[1]["packet_id"]  # one packet heard by two observers
    assert [o.get("reason", "reception") for o in store.outcomes()] == ["reception", "reception", "not_a_packet"]
    assert all(len(r["observer_key"]) == 64 for r in rows)
