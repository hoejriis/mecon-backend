"""Writes input.json, the synthetic parity input set: every observer, key, packet and time here is made up.

One message per rule the comparison should see agree or differ: packet grouping across observers and sources,
duplicate reports, device time inside and outside its window, RSSI 0, stubs, retained messages, payloads that are not
packets, malformed envelopes, an origin mismatch, unparseable bytes, the route types and TRACE, and a capture the
archive refuses. Run it from processing/: `python tests/parity/make_input.py`.
"""
import base64
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "src"))
from helpers import packet  # noqa: E402

A = packet(route=1, ptype=4, payload=bytes(range(40)))  # an advertisement, flood-routed, no hops
B = packet(route=1, ptype=2, payload=b"\x10\x20synthetic text", path=bytes([0xA1, 0xB2, 0xC3, 0xD4]), hash_mode=1)
TRACE = packet(route=2, ptype=9, payload=b"\x01\x02\x03\x04", path=bytes([0x11, 0x22]))
TRANSPORT = packet(route=0, ptype=5, payload=b"\x05\x06", transport=b"\x01\x02\x03\x04")
RESERVED = bytes([0x05, 0xC1, 0x00, 0x01, 0x02])  # hash mode 3 is reserved
TS = 1767225600  # 2026-01-01T00:00:00Z


def env(**kw):
    return json.dumps(kw).encode()


def msg(seq, source, topic, payload, at, retained=False):
    return {"seq": seq, "source": source, "topic": topic, "payload_b64": base64.b64encode(payload).decode(),
            "retained": retained, "received_at": at}


def t(s):
    return f"2026-01-01T00:00:{s:06.3f}Z"


OBS1, OBS2, STATUS = "meshcore/AB12/obs-1/packets", "meshcore/AB12/obs-2/packets", "meshcore/AB12/obs-1/status"
MESSAGES = [
    msg(1, "own-broker", OBS1, env(data=A.hex(), RSSI=-90, SNR=7.5, ts=TS), t(1)),
    msg(2, "own-broker", OBS2, env(data=A.hex(), RSSI=-101, SNR=-3.25, ts=TS), t(1.2)),
    msg(3, "own-broker", OBS1, env(data=A.hex(), RSSI=-90, SNR=7.5, ts=TS), t(2)),  # a duplicate report of 1
    msg(4, "open-feed", "packets/obs-9", A.hex().encode(), t(2.5)),
    msg(5, "own-broker", OBS1, env(data=B.hex(), RSSI=-70, SNR=11, ts=TS + 3), t(3)),
    msg(6, "own-broker", OBS1, env(data=B.hex(), RSSI=-70, SNR=11), t(4), retained=True),
    msg(7, "own-broker", STATUS, env(status="online"), t(5)),
    msg(8, "own-broker", OBS1, b"x" * 600, t(6)),  # over the archive's stub limit
    msg(9, "own-broker", OBS1, b"{not json", t(7)),
    msg(10, "own-broker", OBS1, env(data=B.hex(), origin_id="obs-7"), t(8)),
    msg(11, "own-broker", OBS1, env(data=""), t(9)),  # zero bytes: no packet
    msg(12, "own-broker", OBS2, env(data=B.hex(), RSSI=0, SNR=2.5), t(10)),  # RSSI 0 is no reading
    msg(13, "own-broker", OBS2, env(data=TRACE.hex(), RSSI=-88, SNR=1, ts=1600000000), t(11)),  # device time too old
    msg(14, "own-broker", OBS1, env(data=TRANSPORT.hex(), RSSI=-95, SNR=-1, ts=TS + 12), t(12)),
    msg(15, "own-broker", OBS1, env(data=RESERVED.hex()), t(13)),
    msg(16, "own-broker", OBS1, env(data=A.hex(), RSSI=-90, SNR=7.5, ts=TS + 14), t(14)),  # same packet, new report
    msg(17, "open-feed", "packets/obs-9", b"zz-not-hex", t(15)),
    msg(18, "own-broker", OBS1, env(data=A.hex()), "2026-01-01 00:00:16"),  # not an RFC 3339 time: refused
]

DOC = {"format": "mecon-parity-input/1", "sources": {"own-broker": "observer_envelope", "open-feed": "raw_hex"},
       "max_payload_bytes": 512, "messages": MESSAGES}

if __name__ == "__main__":
    out = pathlib.Path(__file__).with_name("input.json")
    out.write_text(json.dumps(DOC, indent=1) + "\n", encoding="utf-8")
    print(out)
