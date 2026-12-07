"""Capture and processing parity: run one input set through the public services, compare with another implementation.

Two commands:

    python scripts/parity.py run INPUT --out public.json
    python scripts/parity.py compare public.json reference.json [--report diff.json]

`run` appends every input message, in `seq` order, to a fresh capture archive (`capture/`'s `Archive`, one message per
batch so a rejection is tied to its message), processes the archive with `processing/`'s `Processor` into a fresh
store, and writes one record per input message. `compare` matches two such files by `seq` and compares every field;
it exits 1 when anything differs and writes every difference to `--report`.

The other implementation (the reference Backend) produces its file on its own side, from the same input, with an
exporter of its own that writes the same record format. Nothing here connects to it.

**Input** (`mecon-parity-input/1`): `sources` maps each source name to its processing adapter (`observer_envelope` or
`raw_hex`), `max_payload_bytes` is the archive's stub limit, and `messages` lists `{seq, source, topic, payload_b64,
retained, received_at}`, each as the capture contract's capture document plus `seq`. Only made-up or approved input
belongs in one; none from a real feed goes into this repository.

**Output** (`mecon-parity-output/1`): `records`, one per input message, sorted by `seq`:

- `outcome`: `reception`, `skipped`, `failed` (processing could not analyse it) or `capture_rejected` (the archive
  refused it), and `reason`: the processing contract's skip reason, or null.
- For a reception: `packet` names the message's packet by the `seq` of that packet's first reception (`p<seq>`), so
  two implementations that group receptions into packets alike agree whatever their packet ids. `packet_id` (the
  processing contract's identity, or null when an implementation does not export it), `packet_type`, `observer`,
  `received_at`, `device_observed_at` (epoch seconds), `rssi`, `snr`, `hop_count` and `route_type`. Every one of these
  is null for a message that is not a reception.

**Comparison.** Field by field, per `seq`: a message one file lacks is a difference; `received_at` is compared as an
instant to the millisecond (so `Z` and `+00:00` agree); numbers are compared as numbers (`-90` equals `-90.0`);
`packet_id` is compared only when both files give one. Everything else must be equal.
"""
from __future__ import annotations

import argparse
import base64
import json
import pathlib
import sys
import tempfile
from datetime import datetime, timezone
from typing import Any

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT.parent / "capture" / "src"))

from mecon_capture.archive import Archive  # noqa: E402
from mecon_processing.documents import ArchiveReader  # noqa: E402
from mecon_processing.processor import Processor  # noqa: E402
from mecon_processing.store import Store  # noqa: E402

INPUT_FORMAT = "mecon-parity-input/1"
OUTPUT_FORMAT = "mecon-parity-output/1"
OUTCOMES = ("reception", "skipped", "failed", "capture_rejected")
RECEPTION_FIELDS = ("packet", "packet_id", "packet_type", "observer", "received_at", "device_observed_at", "rssi",
                    "snr", "hop_count", "route_type")
FIELDS = ("outcome", "reason") + RECEPTION_FIELDS
MESSAGE_KEYS = {"seq", "source", "topic", "payload_b64", "retained", "received_at"}


class ParityError(ValueError):
    """An input or output file that is not what its format says. Never read as agreement."""


# ---- input ----------------------------------------------------------------------------------------------------

def load_input(doc: Any) -> dict[str, Any]:
    if not isinstance(doc, dict) or doc.get("format") != INPUT_FORMAT:
        raise ParityError(f"not a {INPUT_FORMAT} document")
    sources, messages = doc.get("sources"), doc.get("messages")
    if not isinstance(sources, dict) or not sources:
        raise ParityError("sources: a non-empty map of source name to adapter")
    if not isinstance(messages, list) or not messages:
        raise ParityError("messages: a non-empty list")
    seen = set()
    for i, m in enumerate(messages):
        if not isinstance(m, dict) or set(m) != MESSAGE_KEYS:
            raise ParityError(f"messages[{i}]: exactly {sorted(MESSAGE_KEYS)}")
        if not isinstance(m["seq"], int) or isinstance(m["seq"], bool) or m["seq"] < 1 or m["seq"] in seen:
            raise ParityError(f"messages[{i}]: seq must be a unique positive integer")
        seen.add(m["seq"])
    limit = doc.get("max_payload_bytes", 65536)
    if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
        raise ParityError("max_payload_bytes: a positive integer")
    return {"sources": dict(sources), "max_payload_bytes": limit,
            "messages": sorted(messages, key=lambda m: m["seq"])}


# ---- the public run ---------------------------------------------------------------------------------------------

def run_public(doc: Any, workdir: pathlib.Path) -> dict[str, Any]:
    """The input through capture's archive and processing's processor; the output document."""
    inp = load_input(doc)
    archive = Archive(str(workdir / "archive.sqlite3"), max_payload_bytes=inp["max_payload_bytes"])
    capture_of: dict[int, int] = {}  # capture_id -> seq
    rejected: dict[int, str] = {}  # seq -> reason
    try:
        last = 0
        for m in inp["messages"]:
            capture = {k: m[k] for k in ("source", "topic", "payload_b64", "retained", "received_at")}
            result = archive.append(f"seq{m['seq']}", [capture])
            if result.get("storage") != "available":
                raise ParityError(f"seq {m['seq']}: the archive was unavailable")
            if result["committed"] == 1:
                [row] = archive.read_committed(after_id=last)
                last = row["capture_id"]
                capture_of[last] = m["seq"]
            else:
                rejected[m["seq"]] = result["rejected"][0]["reason"]
    finally:
        archive.close()
    store = Store(str(workdir / "processing.sqlite3"))
    Processor(store, inp["sources"]).drain(ArchiveReader(str(workdir / "archive.sqlite3")))

    outcomes = {o["capture_id"]: o for o in store.outcomes()}
    receptions = {r["capture_id"]: r for r in store.receptions()}
    types = {p["packet_id"]: p["packet_type"] for p in store.packets()}
    first: dict[str, int] = {}  # packet_id -> seq of its first reception
    for cid in sorted(receptions):
        first.setdefault(receptions[cid]["packet_id"], capture_of[cid])

    records = []
    seq_to_capture = {s: c for c, s in capture_of.items()}
    for m in inp["messages"]:
        seq = m["seq"]
        rec: dict[str, Any] = {"seq": seq, **{f: None for f in FIELDS}}
        if seq in rejected:
            rec.update(outcome="capture_rejected", reason=rejected[seq])
        else:
            cid = seq_to_capture[seq]
            o = outcomes.get(cid)
            if o is None:
                raise ParityError(f"seq {seq}: processing left capture {cid} without an outcome")
            rec.update(outcome=o["outcome"], reason=o.get("reason"))
            r = receptions.get(cid)
            if r is not None:
                rec.update(packet=f"p{first[r['packet_id']]}", packet_id=r["packet_id"],
                           packet_type=types[r["packet_id"]], observer=r["observer_key"],
                           received_at=r["received_at"], device_observed_at=r["device_observed_at"],
                           rssi=r["rssi"], snr=r["snr"], hop_count=r["hop_count"], route_type=r["route_type"])
        records.append(rec)
    return {"format": OUTPUT_FORMAT, "implementation": "public capture and processing", "records": records}


# ---- comparison -----------------------------------------------------------------------------------------------

def load_output(doc: Any) -> dict[int, dict[str, Any]]:
    if not isinstance(doc, dict) or doc.get("format") != OUTPUT_FORMAT or not isinstance(doc.get("records"), list):
        raise ParityError(f"not a {OUTPUT_FORMAT} document")
    out: dict[int, dict[str, Any]] = {}
    for i, r in enumerate(doc["records"]):
        if not isinstance(r, dict) or set(r) != {"seq", *FIELDS}:
            raise ParityError(f"records[{i}]: exactly seq and {list(FIELDS)}")
        if not isinstance(r["seq"], int) or isinstance(r["seq"], bool) or r["seq"] in out:
            raise ParityError(f"records[{i}]: seq must be a unique integer")
        if r["outcome"] not in OUTCOMES:
            raise ParityError(f"records[{i}]: outcome {r['outcome']!r} is not one of {list(OUTCOMES)}")
        if r["outcome"] != "reception" and any(r[f] is not None for f in RECEPTION_FIELDS):
            raise ParityError(f"records[{i}]: a message that is not a reception has no reception fields")
        out[r["seq"]] = r
    return out


def _instant(v: Any) -> Any:
    if not isinstance(v, str):
        return v
    try:
        dt = datetime.fromisoformat(v.replace("Z", "+00:00"))
    except ValueError:
        return v  # compared as written; a malformed time differs from any real one
    if dt.tzinfo is None:
        return v
    return round(dt.astimezone(timezone.utc).timestamp() * 1000)


def _number(v: Any) -> Any:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else v


def same(field: str, a: Any, b: Any) -> bool:
    if field == "packet_id" and (a is None or b is None):
        return True
    if field == "received_at":
        return _instant(a) == _instant(b)
    if field in ("rssi", "snr", "device_observed_at", "hop_count", "route_type"):
        return _number(a) == _number(b) and type(a) is not bool and type(b) is not bool
    return a == b


def compare(left: dict[int, dict[str, Any]], right: dict[int, dict[str, Any]]) -> list[dict[str, Any]]:
    """Every difference, by seq then field order. A record one side lacks is one difference with field null."""
    diffs = []
    for seq in sorted(set(left) | set(right)):
        a, b = left.get(seq), right.get(seq)
        if a is None or b is None:
            diffs.append({"seq": seq, "field": None, "left": None if a is None else a["outcome"],
                          "right": None if b is None else b["outcome"]})
            continue
        for f in FIELDS:
            if not same(f, a[f], b[f]):
                diffs.append({"seq": seq, "field": f, "left": a[f], "right": b[f]})
    return diffs


# ---- command line ---------------------------------------------------------------------------------------------

def _read(path: pathlib.Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="the input through the public capture and processing")
    r.add_argument("input", type=pathlib.Path)
    r.add_argument("--out", type=pathlib.Path, required=True)
    c = sub.add_parser("compare", help="two output files, field by field")
    c.add_argument("left", type=pathlib.Path)
    c.add_argument("right", type=pathlib.Path)
    c.add_argument("--report", type=pathlib.Path)
    args = p.parse_args(argv)
    try:
        if args.cmd == "run":
            with tempfile.TemporaryDirectory(prefix="parity-") as tmp:
                out = run_public(_read(args.input), pathlib.Path(tmp))
            args.out.write_text(json.dumps(out, indent=1) + "\n", encoding="utf-8")
            print(json.dumps({"records": len(out["records"])}))
            return 0
        diffs = compare(load_output(_read(args.left)), load_output(_read(args.right)))
    except ParityError as e:
        print(f"parity: {e}", file=sys.stderr)
        return 2
    if args.report:
        args.report.write_text(json.dumps({"differences": diffs}, indent=1) + "\n", encoding="utf-8")
    for d in diffs:
        print(json.dumps(d))
    print(json.dumps({"differences": len(diffs)}))
    return 1 if diffs else 0


if __name__ == "__main__":
    sys.exit(main())
