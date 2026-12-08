"""The capture and processing parity harness (scripts/parity.py), on the synthetic input set in tests/parity/.

The public run is pinned to a golden output, so a change in what capture or processing produce shows here before
it shows in a comparison with the reference. A fake "reference" output with one planted difference of each kind
shows that every kind is reported, on the right message and field, and that the equivalences the comparison allows
(an instant written another way, an integer for a float, no packet id) are the only ones.
"""
import copy
import importlib.util
import json
import pathlib

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("parity", ROOT / "scripts" / "parity.py")
parity = importlib.util.module_from_spec(spec)
spec.loader.exec_module(parity)

DATA = pathlib.Path(__file__).resolve().parent / "parity"
INPUT = json.loads((DATA / "input.json").read_text(encoding="utf-8"))
GOLDEN = json.loads((DATA / "expected-public.json").read_text(encoding="utf-8"))


def rec(doc, seq):
    return next(r for r in doc["records"] if r["seq"] == seq)


def test_the_input_set_is_what_its_generator_writes():
    import sys
    sys.path.insert(0, str(DATA))
    import make_input
    assert make_input.DOC == INPUT


def test_the_public_run_equals_the_golden_output(tmp_path):
    assert parity.run_public(INPUT, tmp_path) == GOLDEN


def test_the_golden_output_covers_every_outcome_and_the_rules_it_should():
    records = GOLDEN["records"]
    assert {r["outcome"] for r in records} == set(parity.OUTCOMES) - {"failed"}
    reasons = {r["reason"] for r in records if r["reason"]}
    assert {"duplicate_report", "retained", "not_a_packet", "stub", "malformed", "origin_mismatch",
            "unparseable"} <= reasons
    # One packet heard by two observers of one source, by another source and again later: one group, p1.
    assert [r["seq"] for r in records if r["packet"] == "p1"] == [1, 2, 4, 16]
    assert rec(GOLDEN, 12)["rssi"] is None and rec(GOLDEN, 13)["device_observed_at"] is None
    assert {r["route_type"] for r in records if r["outcome"] == "reception"} == {0, 1, 2}


def test_an_output_compared_with_itself_has_no_difference():
    out = parity.load_output(GOLDEN)
    assert parity.compare(out, out) == []


PLANTED = [
    # (seq, field, new value): one difference of each kind
    (3, "outcome", "reception"),  # deduplication: a duplicate report kept
    (3, "reason", None),
    (2, "packet", "p2"),  # grouping: one packet split in two
    (5, "packet_id", "0000000000000000"),
    (5, "packet_type", "ADVERT"),
    (2, "observer", "obs-1"),
    (1, "received_at", "2026-01-01T00:00:01.001Z"),  # a millisecond off
    (1, "device_observed_at", 1767225601),
    (1, "rssi", -91),
    (2, "snr", -3.5),
    (5, "hop_count", 1),
    (14, "route_type", 1),
    (9, "reason", "unparseable"),
    (18, "reason", "rejected"),
]


@pytest.mark.parametrize("seq,field,value", PLANTED, ids=[f"{s}-{f}" for s, f, _ in PLANTED])
def test_each_planted_difference_is_reported_on_its_message_and_field(seq, field, value):
    ref = copy.deepcopy(GOLDEN)
    r = rec(ref, seq)
    r[field] = value
    if field == "outcome" and value == "reception":
        r.update(rec(GOLDEN, 1) | {"seq": seq, "outcome": "reception", "reason": None})
        assert [(d["seq"], d["field"]) for d in parity.compare(parity.load_output(GOLDEN), parity.load_output(ref))] \
            == [(3, f) for f in parity.FIELDS if f not in ("packet_id",)]
        return
    diffs = parity.compare(parity.load_output(GOLDEN), parity.load_output(ref))
    assert diffs == [{"seq": seq, "field": field, "left": rec(GOLDEN, seq)[field], "right": value}]


def test_a_message_one_side_lacks_is_a_difference():
    ref = copy.deepcopy(GOLDEN)
    ref["records"] = [r for r in ref["records"] if r["seq"] != 7]
    ref["records"].append({**rec(GOLDEN, 7), "seq": 99})
    diffs = parity.compare(parity.load_output(GOLDEN), parity.load_output(ref))
    assert diffs == [{"seq": 7, "field": None, "left": "skipped", "right": None},
                     {"seq": 99, "field": None, "left": None, "right": "skipped"}]


def test_only_the_stated_equivalences_hold():
    ref = copy.deepcopy(GOLDEN)
    rec(ref, 1).update(received_at="2026-01-01T00:00:01+00:00", rssi=-90, snr=7.5)  # same instant, int for float
    rec(ref, 5)["packet_id"] = None  # an implementation that does not export packet ids
    assert parity.compare(parity.load_output(GOLDEN), parity.load_output(ref)) == []
    for field, value in (("received_at", "2026-01-01T01:00:01+01:00"), ("received_at", "2026-01-01T00:00:01")):
        r2 = copy.deepcopy(GOLDEN)
        rec(r2, 1)[field] = value
        same = parity.compare(parity.load_output(GOLDEN), parity.load_output(r2)) == []
        assert same == value.endswith("+01:00"), value  # another offset is the same instant; no offset is not
    r3 = copy.deepcopy(GOLDEN)
    rec(r3, 1)["hop_count"] = False  # a boolean is never the number 0
    assert parity.compare(parity.load_output(GOLDEN), parity.load_output(r3)) != []


@pytest.mark.parametrize("damage", [
    lambda d: d.update(format="mecon-parity-output/2"),
    lambda d: d["records"].append(copy.deepcopy(d["records"][0])),  # a seq twice
    lambda d: d["records"][0].pop("snr"),
    lambda d: d["records"][0].update(extra=1),
    lambda d: d["records"][2].update(outcome="dropped"),
    lambda d: d["records"][2].update(rssi=-90),  # a skipped message with a reception field
    lambda d: d["records"][0].update(seq=True),
])
def test_a_damaged_output_is_refused_never_read_as_agreement(damage):
    doc = copy.deepcopy(GOLDEN)
    damage(doc)
    with pytest.raises(parity.ParityError):
        parity.load_output(doc)


@pytest.mark.parametrize("damage", [
    lambda d: d.update(format="x"),
    lambda d: d.update(sources={}),
    lambda d: d.update(messages=[]),
    lambda d: d["messages"].append(copy.deepcopy(d["messages"][0])),
    lambda d: d["messages"][0].pop("retained"),
    lambda d: d["messages"][0].update(seq=0),
    lambda d: d.update(max_payload_bytes=0),
])
def test_a_damaged_input_is_refused(damage, tmp_path):
    doc = copy.deepcopy(INPUT)
    damage(doc)
    with pytest.raises(parity.ParityError):
        parity.run_public(doc, tmp_path)


def test_messages_are_taken_in_seq_order_whatever_the_file_order(tmp_path):
    doc = copy.deepcopy(INPUT)
    doc["messages"].reverse()
    assert parity.run_public(doc, tmp_path) == GOLDEN


def test_the_command_line_runs_compares_and_reports(tmp_path, capsys):
    out, ref, report = tmp_path / "public.json", tmp_path / "reference.json", tmp_path / "diff.json"
    assert parity.main(["run", str(DATA / "input.json"), "--out", str(out)]) == 0
    assert json.loads(out.read_text(encoding="utf-8")) == GOLDEN
    assert parity.main(["compare", str(out), str(DATA / "expected-public.json")]) == 0
    planted = copy.deepcopy(GOLDEN)
    rec(planted, 2)["snr"] = 0
    ref.write_text(json.dumps(planted), encoding="utf-8")
    assert parity.main(["compare", str(out), str(ref), "--report", str(report)]) == 1
    assert json.loads(report.read_text(encoding="utf-8")) == {
        "differences": [{"seq": 2, "field": "snr", "left": -3.25, "right": 0}]}
    ref.write_text(json.dumps({"format": "nope"}), encoding="utf-8")
    assert parity.main(["compare", str(out), str(ref)]) == 2
    assert "parity:" in capsys.readouterr().err
