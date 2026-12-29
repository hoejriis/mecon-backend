"""What the contract states beyond its cases (contracts/coverage-ingestion/v1/README.md): pinned identifiers and digests,
the presets it refuses, its bounds, and convergence. These values were computed by a second implementation, so a change
here is a change of the contract, not of this service."""
import random

import pytest

from contract import World, generate
from mecon_coverage import params as P
from mecon_coverage.canon import canonical, digest, js_number
from mecon_coverage.federation import serve
from mecon_coverage.items import adapter_observation_id, map_meshmapper_item, parse_radio_freq, repeater_id, validate_native

SRC = "src_aaaa000000000002"
RX = {"type": "RX", "lat": 11.5, "lon": 21.5, "heard_repeats": "4E(5.00)", "timestamp": 1768762843}
TX = {"type": "TX", "lat": -0.0078125, "lon": 45.26974, "timestamp": 1768762843, "radio_freq": "910.525,62.5,7,5",
      "heard_repeats": "4E(12.25),77(8.50)"}


@pytest.mark.parametrize("item, want", [
    # printf '%s' 'coverage-adapter-v1|src_aaaa000000000002|RX|1768762843|11.500000|21.500000||4E(5.00)' | shasum -a 256
    (RX, "a_941473070c905631db742cd3b0c6adfe"),
    ({**RX, "lat": 0.0078125, "lon": 0.0234375}, "a_e64f0eda8bd1dab028b64ec35036a3d1"),  # ties, to even
    ({**RX, "lat": 0.007812, "lon": 0.023438}, "a_e64f0eda8bd1dab028b64ec35036a3d1"),  # the same six decimals
    (TX, "a_071e938017d1238a5e1ac5630c5b672d"),
    ({**RX, "lat": -1e-7}, "a_b59496d4a49845e2c1b404fa8018e11a"),  # rounds to zero, without a sign
    ({**RX, "lat": 0}, "a_b59496d4a49845e2c1b404fa8018e11a"),
])
def test_the_identifier_of_a_forwarded_item_is_pinned(item, want):
    assert adapter_observation_id(SRC, item) == want


def test_what_identifies_an_item_changes_its_identifier_and_attribution_does_not():
    base = adapter_observation_id(SRC, RX)
    for same in ({"contact": "AAAAAAAA", "iata": "ZZ", "power": "1.0w"}, {"heard_repeats": "4e(5.00)"}):
        assert adapter_observation_id(SRC, {**RX, **same}) == base, same
    for other in ({"heard_repeats": "77(5.00)"}, {"timestamp": 1768762844}, {"lat": 11.500001}, {"lon": 21.500001},
                  {"radio_freq": "910.525,62.5,7,5"}, {"type": "TX"}):
        assert adapter_observation_id(SRC, {**RX, **other}) != base, other
    assert adapter_observation_id("src_aaaa000000000003", RX) != base
    # the preset is the text as sent: another spelling of the same preset is another item
    assert adapter_observation_id(SRC, {**TX, "radio_freq": "910.5250,62.5,7,5"}) != adapter_observation_id(SRC, TX)


def test_the_digest_and_the_canonical_form_are_pinned():
    for v, text in [(333333333.33333329, "333333333.3333333"), (1e30, "1e+30"), (4.5, "4.5"), (0.002, "0.002"),
                    (1e-27, "1e-27")]:  # RFC 8785's samples; test_canon.py has the others
        assert js_number(v) == text
    assert canonical({"b": 1, "a": [2, {"d": 1, "c": 5.0}]}) == '{"a":[2,{"c":5,"d":1}],"b":1}'
    assert digest({"observation_id": "n_00000000000000000000000000000001", "kind": "rx", "captured_at": 1768762843,
                   "position": {"lat": 10.3, "lon": 20.3},
                   "heard": [{"repeater_id": "4E", "id_bytes": 1, "snr_db": 5.0},
                             {"repeater_id": "77", "id_bytes": 1, "snr_db": 12.25}],
                   "tx_power_w": 0.3, "noise_floor_dbm": -103}
                  ) == "bbfb999e86c0df414f2634514771af902569eb5a56fc98924b3b6e962aa2d3a6"


def test_repeater_identifiers_and_presets_that_are_not_well_formed_are_refused():
    assert repeater_id("4e") == {"repeater_id": "4E", "id_bytes": 1}
    assert [repeater_id(x) for x in ("4", "4E2F4E2F4E", "ZZ")] == [None] * 3
    assert parse_radio_freq("910.525,62.5,7,5") == {"frequency_mhz": 910.525, "bandwidth_khz": 62.5,
                                                    "spreading_factor": 7, "coding_rate": 5}
    assert [parse_radio_freq(x) for x in ("910.525,62.5,13,5", "910.525,62.5,7,9", "50,62.5,7,5")] == [None] * 3


def test_the_bounds_are_the_ones_the_contract_states():
    assert (P.NATIVE_MAX_BATCH, P.ADAPTER_MAX_BATCH, P.MAX_BODY_BYTES, P.CATCHUP_MAX_LIMIT) == (200, 50, 262144, 500)


def test_a_forwarded_item_carries_the_fields_of_a_native_one():
    judged = map_meshmapper_item({**RX, "noisefloor": -100}, source_id=SRC, now=1768800000, contact_opt_in=False)
    rec = dict(judged.record)
    assert rec.pop("evidence") == "coverage"
    for k in ("observation_id", "source_id", "origin"):
        rec.pop(k)
    assert validate_native({"observation_id": f"n_{0:032x}", **rec}, now=1768800000) is None


def test_the_same_events_in_any_order_and_repeated_give_every_peer_one_state(tmp_path):
    """Convergence is a property, not a few cases: 25 random orders, each with repeats, and a tombstone is never undone by
    a later copy of the record."""
    def upload(world, credential, items):
        r = world.peers["a1"][2].post("/api/coverage/v1/observations", json={"observations": items},
                                      headers={"authorization": f"Bearer {credential}"})
        assert r.status_code == 200 and r.json()["accepted"] == len(items), r.text

    source = World(tmp_path / "source")
    try:
        dep, store, _ = source.peers["a1"]
        items = generate({"count": 12, "template": "native_rx", "id_base": 5000})
        upload(source, "cred-native-1", items)
        upload(source, "cred-native-9", generate({"count": 3, "template": "native_rx", "id_base": 6000}))
        early = serve(store, None, 500)["events"]
        with store.transaction() as tx:
            tx.tombstone(items[3]["observation_id"])
            tx.tombstone(items[7]["observation_id"])
            tx.retire("src_aaaa000000000009")
        late = [e for e in serve(store, None, 500)["events"] if e["type"] != "observation"]
        assert len(early) == 15 and [e["type"] for e in late] == ["tombstone", "tombstone", "source_retired"]
        want = store.state_digest()
    finally:
        source.close()
    events = early + late
    for seed in range(1, 26):
        rng = random.Random(seed)
        order = events + [e for e in events if rng.random() < 0.4]
        rng.shuffle(order)
        world = World(tmp_path / f"order-{seed}")
        try:
            peer = world.peers["a2"][1]
            for e in order:  # one commit each: in one transaction every deletion would run last, whatever the order
                with peer.transaction() as tx:
                    tx.apply(e)
            assert peer.state_digest() == want, f"order {seed}"
            assert peer.count_all() == 10, f"order {seed}: a deleted record is still held"
        finally:
            world.close()
