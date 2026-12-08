"""Judging one item: the native rules (README section 4) and the MeshMapper mapping (section 5.3), with the derived
identifier of section 5.2. Ported rule for rule from the contract's reference model
(``contracts/coverage-ingestion-reference.mjs``); where Python and ECMAScript differ (a missing key and ``null``,
booleans that are ints, ``$`` before a newline, ``\\d`` beyond ASCII) the code says which reading it keeps.
"""
from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from typing import Any

from . import params as P
from .canon import fixed6, is_integer, is_number, js_number, normalize

KINDS = ("tx", "rx", "disc", "trace", "defer", "scopes")
EVIDENCE = {"tx": "coverage", "rx": "coverage", "disc": "coverage", "trace": "coverage",
            "defer": "deferred", "scopes": "repeater_report"}

# Fields that, on any route, mean a message or packet content is being offered. Never stored, never echoed.
CONTENT_KEY = re.compile(r"(?:text|message|msg|content|payload|body|raw|packet|bytes|decrypted|plaintext|ciphertext"
                         r"|route|path|hops?|relay)", re.IGNORECASE)
_HEX = re.compile(r"[0-9A-Fa-f]+")
_PUBKEY = re.compile(r"[0-9A-Fa-f]{64}")
_OBS_ID = re.compile(r"n_[0-9a-f]{32}")
_RADIO = re.compile(r"([0-9]{3,4}(?:\.[0-9]{1,4})?),([0-9]{1,3}(?:\.[0-9]{1,3})?),([0-9]{1,2}),([0-9])")
_HEARD = re.compile(r"([0-9A-Fa-f]+)\((-?[0-9]+(?:\.[0-9]+)?|null)\)")
_POWER = re.compile(r"([0-9]{1,3}(?:\.[0-9])?)w")
_CONTACT = re.compile(r"[0-9A-Fa-f]{8}")
_ZONE = re.compile(r"[A-Za-z0-9]{2,8}")

_ABSENT = object()


def _get(d: dict, k: str) -> Any:
    """ECMAScript's `undefined` for a missing key, kept apart from `null` (None)."""
    return d.get(k, _ABSENT)


def _present(v: Any) -> bool:
    """`v !== undefined && v !== null`."""
    return v is not _ABSENT and v is not None


def _truthy(v: Any) -> bool:
    """ECMAScript truthiness (an empty list or object is true there)."""
    if v is _ABSENT or v is None or v is False:
        return False
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return v != 0 and v == v
    if isinstance(v, str):
        return v != ""
    return True


def _jsstr(v: Any) -> str:
    """ECMAScript `String(v ?? '')`."""
    if v is _ABSENT or v is None:
        return ""
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, (int, float)):
        return js_number(v) if is_number(v) else str(v)
    if isinstance(v, str):
        return v
    return str(v)


def _fm(rx: re.Pattern, v: Any) -> bool:
    return isinstance(v, str) and rx.fullmatch(v) is not None


def _utf16_sorted(keys) -> list[str]:
    return sorted(keys, key=lambda s: list(s.encode("utf-16-be")))


def repeater_id(s: Any) -> dict | None:
    """A short repeater identifier: 2, 4, 6 or 8 hex characters, kept upper-case with its length in bytes."""
    if not _fm(_HEX, s) or len(s) % 2 != 0 or len(s) < 2 or len(s) > 8:
        return None
    return {"repeater_id": s.upper(), "id_bytes": len(s) // 2}


def parse_radio_freq(s: Any) -> dict | None:
    if not isinstance(s, str):
        return None
    m = _RADIO.fullmatch(s)
    if not m:
        return None
    r = {"frequency_mhz": normalize(float(m[1])), "bandwidth_khz": normalize(float(m[2])),
         "spreading_factor": int(m[3]), "coding_rate": int(m[4])}
    if (r["frequency_mhz"] < 100 or r["frequency_mhz"] > 2500 or r["bandwidth_khz"] <= 0
            or r["spreading_factor"] < 5 or r["spreading_factor"] > 12 or r["coding_rate"] < 5 or r["coding_rate"] > 8):
        return None
    return r


def _snr_ok(v: Any) -> bool:
    return is_number(v) and -60 <= v <= 60


def _rssi_ok(v: Any) -> bool:
    return is_integer(v) and -200 <= v <= 0


def _scope_name(n: Any) -> bool:
    if not isinstance(n, str):
        return False
    if n == "*":
        return True
    b = len(n.encode("utf-8"))
    return 1 <= b <= P.SCOPE_NAME_MAX_BYTES and not n.startswith("#")


def adapter_observation_id(source_id: str, item: dict) -> str:
    """Section 5.2: `a_` and the first 32 hex digits of SHA-256 over eight fields joined with `|`."""
    t = _jsstr(_get(item, "type"))
    if t in ("TX", "RX"):
        disc = _jsstr(_get(item, "heard_repeats")).upper()
    elif t == "DISC":
        disc = f"{_jsstr(_get(item, 'repeater_id')).upper()}:{_jsstr(_get(item, 'public_key')).upper()}"
    elif t == "TRACE":
        disc = _jsstr(_get(item, "repeater_id")).upper()
    elif t == "DEFER":
        disc = _jsstr(_get(item, "held"))
    elif t == "SCOPES":
        disc = _jsstr(_get(item, "public_key")).upper()
    else:
        disc = ""
    text = "|".join(["coverage-adapter-v1", source_id, t, _jsstr(_get(item, "timestamp")),
                     fixed6(item["lat"]), fixed6(item["lon"]), _jsstr(_get(item, "radio_freq")), disc])
    return "a_" + hashlib.sha256(text.encode("utf-8")).hexdigest()[:32]


# ---- the compatibility route: one forwarded item -----------------------------------------------------------------

_COMMON = ["type", "lat", "lon", "timestamp", "radio_freq", "contact", "iata"]
_MEASURED = ["external_antenna", "noisefloor", "power", "altitude", "altitude_ref", "altitude_acc"]
READ = {
    "TX": _COMMON + _MEASURED + ["heard_repeats"],
    "RX": _COMMON + _MEASURED + ["heard_repeats"],
    "DISC": _COMMON + _MEASURED + ["repeater_id", "node_type", "local_snr", "local_rssi", "remote_snr", "public_key"],
    "TRACE": _COMMON + _MEASURED + ["repeater_id", "local_snr", "local_rssi", "remote_snr"],
    "DEFER": _COMMON + ["held"],
    "SCOPES": _COMMON + ["public_key", "scopes"],
}
# Read and deliberately not stored (README section 5.3): reported as dropped, not ignored.
DROPPED = ["wire_tag", "ping_counter", "auto_mode"]


@dataclass
class Judged:
    """One item's verdict before storage: a record to store, a rejection, or an unsupported type."""
    record: dict | None = None
    rejected: str | None = None
    ignored_type: str | None = None
    ignored_fields: list[str] = field(default_factory=list)
    dropped_fields: list[str] = field(default_factory=list)


def map_meshmapper_item(item: Any, *, source_id: str, now: int, contact_opt_in: bool) -> Judged:
    if not isinstance(item, dict):
        return Judged(rejected="not_an_object")
    t = _get(item, "type")
    if not isinstance(t, str) or t not in READ:
        return Judged(ignored_type="unsupported_type")

    def reject(reason: str) -> Judged:
        return Judged(rejected=reason)

    kind = t.lower()
    lat, lon, ts = _get(item, "lat"), _get(item, "lon"), _get(item, "timestamp")
    if not is_number(lat) or lat < -90 or lat > 90 or not is_number(lon) or lon < -180 or lon > 180:
        return reject("bad_position")
    if lat == 0 and lon == 0:
        return reject("bad_position")
    if not is_integer(ts) or ts < P.MIN_CAPTURED_AT:
        return reject("bad_time")
    if ts > now + P.MAX_FUTURE_SKEW_S:
        return reject("time_in_future")
    rec: dict = {"observation_id": adapter_observation_id(source_id, item), "source_id": source_id,
                 "origin": "meshmapper_forward", "kind": kind, "evidence": EVIDENCE[kind],
                 "captured_at": int(ts), "position": {"lat": normalize(lat), "lon": normalize(lon)}}

    rf = _get(item, "radio_freq")
    if rf is not _ABSENT:
        radio = parse_radio_freq(rf)
        if not radio:
            return reject("bad_radio_preset")
        rec["radio"] = radio
    # The contact key identifies a person's device: stored only when the source has opted in.
    contact = _get(item, "contact")
    if contact_opt_in and _fm(_CONTACT, contact):
        rec["contact_prefix"] = contact.upper()
    iata = _get(item, "iata")
    if _fm(_ZONE, iata):
        rec["zone_code"] = iata.upper()

    altitude = _get(item, "altitude")
    if kind not in ("defer", "scopes"):
        ant = _get(item, "external_antenna")
        if _present(ant):
            if not isinstance(ant, bool):
                return reject("bad_external_antenna")
            rec["external_antenna"] = ant
        nf = _get(item, "noisefloor")
        if _present(nf):
            if not is_integer(nf) or nf > 0 or nf < -200:
                return reject("bad_noise_floor")
            rec["noise_floor_dbm"] = int(nf)
        pw = _get(item, "power")
        if _present(pw):
            m = _POWER.fullmatch(_jsstr(pw))
            if not m:
                return reject("bad_power")
            rec["tx_power_w"] = normalize(float(m[1]))
        # An altitude is stored only with a known vertical reference; one without is dropped, the item kept.
        ref = _get(item, "altitude_ref")
        if _present(altitude) and ref in ("msl", "ellipsoid"):
            if not is_integer(altitude) or altitude < -1000 or altitude > 20000:
                return reject("bad_altitude")
            rec["altitude"] = {"meters": int(altitude), "reference": ref}
            acc = _get(item, "altitude_acc")
            if _present(acc):
                if not is_integer(acc) or acc < 0:
                    return reject("bad_altitude")
                rec["altitude"]["accuracy_m"] = int(acc)

    if kind in ("tx", "rx"):
        hr = _get(item, "heard_repeats")
        if not isinstance(hr, str):
            return reject("bad_heard_repeats")
        if hr == "None":
            if kind == "rx":
                return reject("bad_heard_repeats")
            rec["heard"] = []
        else:
            heard = []
            for part in hr.split(","):
                m = _HEARD.fullmatch(part)
                rid = repeater_id(m[1]) if m else None
                if not rid:
                    return reject("bad_heard_repeats")
                entry = dict(rid)
                if m[2] != "null":
                    snr = normalize(float(m[2]))
                    if not _snr_ok(snr):
                        return reject("bad_snr")
                    entry["snr_db"] = snr
                heard.append(entry)
            if kind == "rx" and len(heard) != 1:
                return reject("bad_heard_repeats")
            rec["heard"] = heard
    elif kind == "disc":
        if _get(item, "repeater_id") == "None":
            rec["none_heard"] = True
        else:
            rid = repeater_id(_get(item, "repeater_id"))
            if not rid:
                return reject("bad_repeater_id")
            if _get(item, "node_type") not in ("REPEATER", "ROOM"):
                return reject("bad_node_type")
            pk = _get(item, "public_key")
            if not _fm(_PUBKEY, pk):
                return reject("bad_public_key")
            if not pk.upper().startswith(rid["repeater_id"]):
                return reject("repeater_id_key_mismatch")
            node = {**rid, "node_type": item["node_type"], "public_key": pk.upper()}
            if not _measure(node, item):
                return reject("bad_measurement")
            rec["node"] = node
    elif kind == "trace":
        rid = repeater_id(_get(item, "repeater_id"))
        if not rid:
            return reject("bad_repeater_id")
        node = dict(rid)
        if not _measure(node, item):
            return reject("bad_measurement")
        rec["node"] = node
    elif kind == "defer":
        held = _get(item, "held")
        if held not in ("tx", "disc"):
            return reject("bad_held")
        rec["held"] = held
    elif kind == "scopes":
        pk = _get(item, "public_key")
        if not _fm(_PUBKEY, pk):
            return reject("bad_public_key")
        sc = _get(item, "scopes")
        if not isinstance(sc, list) or len(sc) > P.SCOPES_MAX_ENTRIES or not all(_scope_name(n) for n in sc):
            return reject("bad_scopes")
        rec["scopes"] = {"public_key": pk.upper(), "names": list(sc)}

    read = set(READ[t])
    ignored = _utf16_sorted(k for k in item if k not in read and k not in DROPPED)
    dropped = [k for k in DROPPED if k in item]
    if not contact_opt_in and "contact" in item:
        dropped.append("contact")
    if _present(altitude) and "altitude" not in rec and kind not in ("defer", "scopes"):
        dropped.append("altitude")
    return Judged(record=rec, ignored_fields=ignored, dropped_fields=_utf16_sorted(dropped))


def _measure(node: dict, item: dict) -> bool:
    """A DISC or TRACE's readings. An RSSI of 0 is not a reading (it is negative); an SNR of 0 is kept as sent."""
    ls, rs, lr = _get(item, "local_snr"), _get(item, "remote_snr"), _get(item, "local_rssi")
    if _present(ls):
        if not _snr_ok(ls):
            return False
        node["local_snr_db"] = normalize(ls)
    if _present(rs):
        if not _snr_ok(rs):
            return False
        node["remote_snr_db"] = normalize(rs)
    if _present(lr) and not (is_number(lr) and lr == 0):
        if not _rssi_ok(lr):
            return False
        node["local_rssi_dbm"] = int(lr)
    return True


# ---- the native route: one item -----------------------------------------------------------------------------------

_NATIVE_COMMON = ["observation_id", "kind", "captured_at", "position", "radio", "contact_prefix", "zone_code"]
_NATIVE_MEASURED = ["external_antenna", "noise_floor_dbm", "tx_power_w", "altitude"]
_NATIVE_KIND = {"tx": ["heard"], "rx": ["heard"], "disc": ["node", "none_heard"], "trace": ["node"],
                "defer": ["held"], "scopes": ["scopes"]}


def _heard_ok(h: Any) -> bool:
    if not isinstance(h, dict):
        return False
    rid = repeater_id(_get(h, "repeater_id"))
    ib = _get(h, "id_bytes")
    snr = _get(h, "snr_db")
    return (rid is not None and rid["repeater_id"] == h["repeater_id"] and is_number(ib) and ib == len(h["repeater_id"]) / 2
            and (snr is _ABSENT or _snr_ok(snr)))


def validate_native(item: Any, *, now: int) -> str | None:
    """A rejection reason, or None. A native item is the stored record minus what the credential decides."""
    if not isinstance(item, dict):
        return "not_an_object"
    for k in item:
        if CONTENT_KEY.fullmatch(k):
            return "content_not_accepted"
    kind = _get(item, "kind")
    if kind not in KINDS:
        return "bad_kind"
    allowed = set(_NATIVE_COMMON + ([] if kind in ("defer", "scopes") else _NATIVE_MEASURED) + _NATIVE_KIND[kind])
    for k in item:
        if k not in allowed:
            return "unknown_field"
    if not _fm(_OBS_ID, _get(item, "observation_id")):
        return "bad_observation_id"
    p = _get(item, "position")
    if not isinstance(p, dict):
        return "bad_position"
    lat, lon = _get(p, "lat"), _get(p, "lon")
    if (not is_number(lat) or not is_number(lon) or lat < -90 or lat > 90 or lon < -180 or lon > 180
            or (lat == 0 and lon == 0)):
        return "bad_position"
    ca = _get(item, "captured_at")
    if not is_integer(ca) or ca < P.MIN_CAPTURED_AT:
        return "bad_time"
    if ca > now + P.MAX_FUTURE_SKEW_S:
        return "time_in_future"
    r = _get(item, "radio")
    if r is not _ABSENT:
        if (not isinstance(r, dict) or not is_number(_get(r, "frequency_mhz")) or not is_number(_get(r, "bandwidth_khz"))
                or not is_integer(_get(r, "spreading_factor")) or not is_integer(_get(r, "coding_rate"))
                or r["spreading_factor"] < 5 or r["spreading_factor"] > 12 or r["coding_rate"] < 5 or r["coding_rate"] > 8):
            return "bad_radio_preset"
    alt = _get(item, "altitude")
    if alt is not _ABSENT and (not isinstance(alt, dict) or not is_integer(_get(alt, "meters"))
                               or _get(alt, "reference") not in ("msl", "ellipsoid")):
        return "altitude_without_reference"
    nf = _get(item, "noise_floor_dbm")
    if nf is not _ABSENT and (not is_integer(nf) or nf > 0 or nf < -200):
        return "bad_noise_floor"
    heard = _get(item, "heard")
    if kind == "tx" and not (isinstance(heard, list) and all(_heard_ok(h) for h in heard)):
        return "bad_heard_repeats"
    if kind == "rx" and not (isinstance(heard, list) and len(heard) == 1 and _heard_ok(heard[0])):
        return "bad_heard_repeats"
    node = _get(item, "node")
    if kind == "disc" and not _truthy(_get(item, "none_heard")) and not (
            isinstance(node, dict) and _heard_ok(node) and _fm(_PUBKEY, node.get("public_key"))):
        return "bad_node"
    if kind == "trace" and not (isinstance(node, dict) and _heard_ok(node)):
        return "bad_node"
    if kind == "defer" and _get(item, "held") not in ("tx", "disc"):
        return "bad_held"
    if kind == "scopes":
        sc = _get(item, "scopes")
        if not (isinstance(sc, dict) and _fm(_PUBKEY, sc.get("public_key")) and isinstance(sc.get("names"), list)
                and len(sc["names"]) <= P.SCOPES_MAX_ENTRIES and all(_scope_name(n) for n in sc["names"])):
            return "bad_scopes"
    return None


def judge_native(item: Any, *, source_id: str, now: int, contact_opt_in: bool) -> Judged:
    reason = validate_native(item, now=now)
    if reason:
        return Judged(rejected=reason)
    own = normalize(dict(item))
    dropped = []
    if "contact_prefix" in own and contact_opt_in is not True:
        del own["contact_prefix"]
        dropped.append("contact_prefix")
    return Judged(record={**own, "source_id": source_id, "origin": "native", "evidence": EVIDENCE[item["kind"]]},
                  dropped_fields=dropped)
