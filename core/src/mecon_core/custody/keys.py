"""The identity key of ``ic-plaintext`` and ``ic-key-matches``, and the encodings the custody documents use.

The sealed plaintext is 64 bytes: the clamped Ed25519 secret scalar (little-endian), then the 32-byte prefix MeshCore
keeps beside it. ``derive_public`` is the scalar times the Ed25519 base point, encoded as RFC 8032 encodes a point; it
does not hash a seed. ``sign`` signs with the expanded key. Both are plain integer arithmetic, not constant time.
"""
from __future__ import annotations

import base64
import hashlib
import json
import re

P = 2 ** 255 - 19
L = 2 ** 252 + 27742317777372353535851937790883648493
D = (-121665 * pow(121666, P - 2, P)) % P
BASE_Y = 4 * pow(5, P - 2, P) % P
PLAINTEXT_BYTES = 64
B64U = re.compile(r"[A-Za-z0-9_-]*")


def b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def unb64u(text: str) -> bytes:
    """The bytes of unpadded base64url; ``ValueError`` for anything else (a padded or non-canonical text included)."""
    if not isinstance(text, str) or B64U.fullmatch(text) is None or len(text) % 4 == 1:
        raise ValueError("not unpadded base64url")
    raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    if b64u(raw) != text:
        raise ValueError("not canonical base64url")
    return raw


def fingerprint(raw: bytes) -> str:
    """``sha256:`` and the hex SHA-256 of ``raw`` (an identity's public key, or an instance key)."""
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def canonical(doc: object) -> bytes:
    """Sorted keys, no spaces, UTF-8, no ASCII escaping: for the contract's documents (strings, integers, objects)
    this is RFC 8785's form."""
    return json.dumps(doc, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")


def _x(y: int, sign: int) -> int:
    x2 = (y * y - 1) * pow(D * y * y + 1, P - 2, P) % P
    x = pow(x2, (P + 3) // 8, P)
    if (x * x - x2) % P:
        x = x * pow(2, (P - 1) // 4, P) % P
    return P - x if x & 1 != sign else x


_BASE = (_x(BASE_Y, 0), BASE_Y, 1, _x(BASE_Y, 0) * BASE_Y % P)


def _add(p: tuple, q: tuple) -> tuple:
    a = (p[1] - p[0]) * (q[1] - q[0]) % P
    b = (p[1] + p[0]) * (q[1] + q[0]) % P
    c = 2 * p[3] * q[3] * D % P
    d = 2 * p[2] * q[2] % P
    e, f, g, h = b - a, d - c, d + c, b + a
    return (e * f % P, g * h % P, f * g % P, e * h % P)


def _mul(scalar: int, point: tuple) -> tuple:
    out = (0, 1, 1, 0)
    while scalar:
        if scalar & 1:
            out = _add(out, point)
        point = _add(point, point)
        scalar >>= 1
    return out


def clamped(scalar: bytes) -> bool:
    """Bits 0, 1 and 2 of the first byte clear, bit 7 of the last byte clear and bit 6 set (``ic-plaintext``)."""
    return len(scalar) == 32 and scalar[0] & 7 == 0 and scalar[31] & 0x80 == 0 and scalar[31] & 0x40 != 0


def sign(plaintext: bytes, message: bytes) -> bytes:
    """The Ed25519 signature (RFC 8032, 64 bytes) of ``message`` with the 64-byte expanded key: the clamped scalar and
    the prefix the nonce is made from. Integer arithmetic, not constant time."""
    scalar, prefix = int.from_bytes(plaintext[:32], "little"), plaintext[32:]
    public = derive_public(plaintext[:32])
    r = int.from_bytes(hashlib.sha512(prefix + message).digest(), "little") % L
    big_r = _encode(_mul(r, _BASE))
    k = int.from_bytes(hashlib.sha512(big_r + public + message).digest(), "little") % L
    return big_r + ((r + k * scalar) % L).to_bytes(32, "little")


def derive_public(scalar: bytes) -> bytes:
    """The Ed25519 public key (32 bytes) of a clamped scalar: the scalar times the base point."""
    return _encode(_mul(int.from_bytes(scalar, "little"), _BASE))


def _encode(point: tuple) -> bytes:
    x, y, z, _ = point
    zi = pow(z, P - 2, P)
    return ((y * zi % P) | ((x * zi % P & 1) << 255)).to_bytes(32, "little")


def key_matches(plaintext: bytes, public_key: bytes) -> bool:
    """``ic-key-matches``: the plaintext is 64 bytes, its scalar is clamped, and it derives ``public_key``."""
    return (len(plaintext) == PLAINTEXT_BYTES and clamped(plaintext[:32]) and len(public_key) == 32
            and derive_public(plaintext[:32]) == public_key)
