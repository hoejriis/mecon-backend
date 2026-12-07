"""MeshCore advertisements, decoded for the anonymous public map feed (contracts/public-map/v1).

An ADVERT payload is, from the public firmware's wire format: the node's 32-byte Ed25519 public key, a 4-byte
little-endian timestamp of the node's own clock, a 64-byte signature, then the app data. The app data opens with
a flags byte: its low four bits are the node type, 0x10 says a position follows (latitude, then longitude, each a
little-endian signed 32-bit integer of millionths of a degree), 0x20 and 0x40 each say two feature bytes follow,
and 0x80 says the rest is the node's name in UTF-8.

The signature covers the public key, the timestamp and the app data. It is kept, with the bytes it signs, so the
feed can verify it before it lists a node: processing has no cryptography dependency and verifies nothing.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass

PUBLIC_KEY_BYTES = 32
TIMESTAMP_BYTES = 4
SIGNATURE_BYTES = 64
HEADER_BYTES = PUBLIC_KEY_BYTES + TIMESTAMP_BYTES + SIGNATURE_BYTES
NODE_TYPES = {1: "companion", 2: "repeater", 3: "room", 4: "sensor"}
HAS_POSITION = 0x10
HAS_FEATURE_1 = 0x20
HAS_FEATURE_2 = 0x40
HAS_NAME = 0x80
NAME_MAX_BYTES = 64


@dataclass(frozen=True)
class Advert:
    public_key: str  # 64 hex digits, uppercase
    advert_timestamp: int
    signature: str  # 128 hex digits, uppercase
    signed_hex: str  # the bytes the signature covers: public key, timestamp, app data
    node_type: str | None  # None for a type the public feed does not know
    latitude: float | None  # None unless the advertisement itself carried a position
    longitude: float | None
    name: str | None


def parse_advert(payload: bytes) -> Advert | None:
    """The advertisement, or None for a payload that is too short, has no app data, or whose app data is cut
    short of what its flags announce, carries a name that is not UTF-8 or longer than 64 bytes, or a position
    outside the globe."""
    if len(payload) < HEADER_BYTES + 1:
        return None
    key = payload[:PUBLIC_KEY_BYTES]
    ts_bytes = payload[PUBLIC_KEY_BYTES:PUBLIC_KEY_BYTES + TIMESTAMP_BYTES]
    signature = payload[PUBLIC_KEY_BYTES + TIMESTAMP_BYTES:HEADER_BYTES]
    app = payload[HEADER_BYTES:]
    flags = app[0]
    offset = 1
    lat = lon = None
    if flags & HAS_POSITION:
        if len(app) < offset + 8:
            return None
        lat_i, lon_i = struct.unpack_from("<ii", app, offset)
        offset += 8
        lat, lon = lat_i / 1_000_000, lon_i / 1_000_000
        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
            return None
    for bit in (HAS_FEATURE_1, HAS_FEATURE_2):
        if flags & bit:
            if len(app) < offset + 2:
                return None
            offset += 2
    name = None
    if flags & HAS_NAME:
        raw = app[offset:].split(b"\x00", 1)[0]
        if len(raw) > NAME_MAX_BYTES:
            return None
        try:
            name = raw.decode("utf-8")
        except UnicodeDecodeError:
            return None
        name = name or None
    return Advert(public_key=key.hex().upper(), advert_timestamp=struct.unpack("<I", ts_bytes)[0],
                  signature=signature.hex().upper(), signed_hex=(key + ts_bytes + app).hex().upper(),
                  node_type=NODE_TYPES.get(flags & 0x0F), latitude=lat, longitude=lon, name=name)
