"""One Web Push message: its encryption (RFC 8291, ``aes128gcm`` of RFC 8188), the VAPID signature (RFC 8292) and the
HTTPS request to the push service. Internal to the identity module.

The payload is encrypted for the browser's own key, so the push service reads none of it. Each push has a new key pair
and salt. ``post`` follows no redirect, uses no proxy, checks the server's certificate, and never raises: no answer is
status 0. The caller has already checked the host against the allowlist.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import http.client
import json
import os
import ssl

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from ..config import ConfigError
from ..keyfile import read_seed_file, write_seed_file

WHAT = "web_push.key_file"
CURVE = ec.SECP256R1()
FIELD = 2**256 - 2**224 + 2**192 + 2**96 - 1
RECORD_SIZE = 4096
PAYLOAD_MAX = 3000  # the contract's limit, in UTF-8 bytes
TTL_S = 86400
TOKEN_LIFE_S = 12 * 3600  # RFC 8292: at most 24 hours
TIMEOUT_S = 5.0


def b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def unb64u(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _point(public: ec.EllipticCurvePublicKey) -> bytes:
    return public.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


def is_p256_point(p256dh: str) -> bool:
    """``p256dh`` (87 base64url characters) is an uncompressed point of P-256: the prefix 0x04, both coordinates below
    the field prime, on the curve."""
    raw = unb64u(p256dh)
    if len(raw) != 65 or raw[0] != 4:
        return False
    x, y = int.from_bytes(raw[1:33], "big"), int.from_bytes(raw[33:], "big")
    return x < FIELD and y < FIELD and (y * y - (x * x * x - 3 * x + _B)) % FIELD == 0


_B = 0x5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604B


class VapidKey:
    """The core's VAPID key pair. ``key_id`` names it by its public half."""

    def __init__(self, private: ec.EllipticCurvePrivateKey) -> None:
        self.private = private
        point = _point(private.public_key())
        self.public_key = b64u(point)
        self.key_id = "vapid_" + hashlib.sha256(point).hexdigest()[:32]

    def __repr__(self) -> str:
        return f"VapidKey({self.key_id})"


def load_key(path: str) -> VapidKey:
    """The key in ``path``, or ``ConfigError`` that names neither the path nor the content."""
    raw = read_seed_file(path, what=WHAT, holds="a P-256 private key")
    try:
        return VapidKey(ec.derive_private_key(int.from_bytes(raw, "big"), CURVE))
    except ValueError:
        raise ConfigError(f"{WHAT}: the file does not hold a P-256 private key") from None


def generate_key_file(path: str) -> VapidKey:
    """A new key in a new file, mode 0600. ``FileExistsError`` when anything is at ``path``."""
    private = ec.generate_private_key(CURVE)
    write_seed_file(path, private.private_numbers().private_value.to_bytes(32, "big"))
    return VapidKey(private)


def _hkdf(salt: bytes, secret: bytes, info: bytes, length: int) -> bytes:
    """HKDF-SHA-256 (RFC 5869) for at most one block of output."""
    prk = hmac.new(salt, secret, hashlib.sha256).digest()
    return hmac.new(prk, info + b"\x01", hashlib.sha256).digest()[:length]


def encrypt(payload: bytes, p256dh: str, auth: str, *, salt: bytes | None = None,
            private: ec.EllipticCurvePrivateKey | None = None) -> bytes:
    """The ``aes128gcm`` body for a browser's keys. ``salt`` and ``private`` are for the RFC's test vector only."""
    salt = os.urandom(16) if salt is None else salt
    private = ec.generate_private_key(CURVE) if private is None else private
    theirs, ours = unb64u(p256dh), _point(private.public_key())
    shared = private.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(CURVE, theirs))
    ikm = _hkdf(unb64u(auth), shared, b"WebPush: info\x00" + theirs + ours, 32)
    key = _hkdf(salt, ikm, b"Content-Encoding: aes128gcm\x00", 16)
    nonce = _hkdf(salt, ikm, b"Content-Encoding: nonce\x00", 12)
    header = salt + RECORD_SIZE.to_bytes(4, "big") + bytes([len(ours)]) + ours
    return header + AESGCM(key).encrypt(nonce, payload + b"\x02", None)  # 0x02: the last record


def vapid_header(key: VapidKey, origin: str, subject: str, now: int) -> str:
    """The ``Authorization`` value: a JWT (ES256) for this push service only, and the public key."""
    head = b64u(b'{"alg":"ES256","typ":"JWT"}')
    claims = b64u(json.dumps({"aud": origin, "exp": now + TOKEN_LIFE_S, "sub": subject},
                             separators=(",", ":")).encode())
    signed = f"{head}.{claims}"
    r, s = decode_dss_signature(key.private.sign(signed.encode("ascii"), ec.ECDSA(hashes.SHA256())))
    return f"vapid t={signed}.{b64u(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}, k={key.public_key}"


def push_request(key: VapidKey, subject: str, host: str, p256dh: str, auth: str, payload: dict, *, now: int,
                 urgency: str, topic: str | None = None) -> tuple[dict[str, str], bytes]:
    """The headers and the encrypted body of one push."""
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(raw) > PAYLOAD_MAX:
        raise ValueError("a push payload is at most 3000 bytes")
    headers = {"Authorization": vapid_header(key, f"https://{host}", subject, now), "TTL": str(TTL_S),
               "Urgency": urgency, "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream"}
    if topic is not None:
        headers["Topic"] = topic
    return headers, encrypt(raw, p256dh, auth)


def post(host: str, target: str, headers: dict[str, str], body: bytes, *, port: int = 443,
         context: ssl.SSLContext | None = None) -> int:
    """POST the push. Answers the status, or 0 when there was no answer (no connection, no trust, a timeout)."""
    conn = http.client.HTTPSConnection(host, port, timeout=TIMEOUT_S, context=context or ssl.create_default_context())
    try:
        conn.request("POST", target, body=body, headers=headers)
        return conn.getresponse().status
    except (OSError, http.client.HTTPException, ValueError):
        return 0
    finally:
        conn.close()
