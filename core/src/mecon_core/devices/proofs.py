"""What a device proves by signing, checked with real Ed25519 (the firmware's authority contract, sections 3.4 and 3.5,
as contracts/device-management/v1 carries them). Internal to the devices module; ``api`` re-exports the two checks.

- **The binding of a device's id to its node key** (``binding_ok``): the node key's signature over the domain
  ``MECON-DEVID-v1``, one 0x00 byte, the device id (16 bytes), the node key (32 bytes) and the nonce's ASCII bytes, with
  no other separator. A signature by another key, over another nonce, id or key, or one that is not 64 bytes of
  standard padded base64, does not verify.
- **A device's signed result** (``open_signed_result``): the firmware's result envelope, as received, ends with its
  ``usig`` member. Exactly that trailing member is stripped, and the signature is verified over the domain
  ``MECON-UPLINK-v1``, 0x00, ``result``, 0x00 and the remaining bytes, with no canonicalisation. Only then is the text
  parsed. Anything else (another key, a byte changed, no trailing ``usig``, text that is not an object) is None.
"""
from __future__ import annotations

import base64
import binascii
import json
import re

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

DEVID_DOMAIN = b"MECON-DEVID-v1"
UPLINK_DOMAIN = b"MECON-UPLINK-v1"
HEX32 = re.compile(r"[0-9a-f]{32}")
HEX64 = re.compile(r"[0-9a-f]{64}")
SIG64 = re.compile(r"[A-Za-z0-9+/]{86}==")
NONCE = re.compile(r"[0-9a-f]{32}")
STREAM_NAME = re.compile(r"[a-z][a-z_]{0,31}")  # connector-hold/v1 section 3.3; also the broker's ev topic names
_USIG_TAIL = re.compile(r',"usig":"([A-Za-z0-9+/]{86}==)"\}\Z')


def _verify(node_key: str, message: bytes, sig_b64: str) -> bool:
    if not isinstance(node_key, str) or not HEX64.fullmatch(node_key):
        return False
    if not isinstance(sig_b64, str) or not SIG64.fullmatch(sig_b64):
        return False
    try:
        sig = base64.b64decode(sig_b64, validate=True)
        Ed25519PublicKey.from_public_bytes(bytes.fromhex(node_key)).verify(sig, message)
    except (InvalidSignature, ValueError, binascii.Error):
        return False
    return True


def binding_message(device_uid: str, node_key: str, nonce: str) -> bytes:
    """The bytes a device signs in ``device_id_sig_nonce`` for ``hello`` with this nonce."""
    return DEVID_DOMAIN + b"\x00" + bytes.fromhex(device_uid) + bytes.fromhex(node_key) + nonce.encode("ascii")


def binding_ok(device_uid: str, node_key: str, nonce: str, sig: str) -> bool:
    """Whether ``sig`` is ``node_key``'s binding of ``device_uid`` for ``nonce``."""
    if not isinstance(device_uid, str) or not HEX32.fullmatch(device_uid):
        return False
    if not isinstance(nonce, str) or not NONCE.fullmatch(nonce):
        return False
    if not isinstance(node_key, str) or not HEX64.fullmatch(node_key):
        return False
    return _verify(node_key, binding_message(device_uid, node_key, nonce), sig)


def event_message(stream: str, text: str) -> bytes:
    """The bytes a device signs for an event of ``stream``: the domain, 0x00, the stream name, 0x00, then the object's
    text without its ``usig`` member (AUTHORITY.md section 3.4: the stream is part of what is signed, so a result cannot
    pass as an event, nor an event of one stream as another's)."""
    return UPLINK_DOMAIN + b"\x00" + stream.encode("ascii") + b"\x00" + text.encode("utf-8")


def result_message(text: str) -> bytes:
    """The bytes a device signs for a result: the domain, 0x00, ``result``, 0x00, then the object's text without its
    ``usig`` member."""
    return UPLINK_DOMAIN + b"\x00result\x00" + text.encode("utf-8")


def open_signed_result(raw: str, node_key: str) -> dict | None:
    """The signed result's object if ``raw`` is one ``node_key`` signed, else None."""
    return _open_signed(raw, node_key, None)


def open_signed_event(raw: str, node_key: str, stream: str) -> dict | None:
    """The signed event's object if ``raw`` is an event of ``stream`` that ``node_key`` signed (its ``ev`` is
    ``stream``), else None. ``stream`` must be a stream name (ASCII, no NUL); anything else is None."""
    if not isinstance(stream, str) or not STREAM_NAME.fullmatch(stream) or stream == "result":
        return None
    return _open_signed(raw, node_key, stream)


def _open_signed(raw: str, node_key: str, stream: str | None) -> dict | None:
    if not isinstance(raw, str):
        return None
    m = _USIG_TAIL.search(raw)
    if m is None:
        return None
    text = raw[:m.start()] + "}"
    message = result_message(text) if stream is None else event_message(stream, text)
    if not _verify(node_key, message, m.group(1)):
        return None
    try:
        obj = json.loads(text)
    except ValueError:
        return None
    if not isinstance(obj, dict):
        return None
    if stream is not None and obj.get("ev") != stream:
        return None
    return obj
