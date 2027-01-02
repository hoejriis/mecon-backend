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


def result_message(text: str) -> bytes:
    """The bytes a device signs for a result: the domain, 0x00, ``result``, 0x00, then the object's text without its
    ``usig`` member."""
    return UPLINK_DOMAIN + b"\x00result\x00" + text.encode("utf-8")


def open_signed_result(raw: str, node_key: str) -> dict | None:
    """The signed result's object if ``raw`` is one ``node_key`` signed, else None."""
    if not isinstance(raw, str):
        return None
    m = _USIG_TAIL.search(raw)
    if m is None:
        return None
    text = raw[:m.start()] + "}"
    if not _verify(node_key, result_message(text), m.group(1)):
        return None
    try:
        obj = json.loads(text)
    except ValueError:
        return None
    return obj if isinstance(obj, dict) else None


def deployment_record(result: object) -> dict | None:
    """The device's Deployment record from a signed result (the firmware's AUTHORITY.md, section 6.3): ``state`` alone
    (``none`` or ``corrupt``), or ``provisioned`` with the ``deployment_id``, ``authority_epoch`` and
    ``authority_revision`` it holds. None when the result gives no well-formed one."""
    state = result.get("state") if isinstance(result, dict) else None
    if state in ("none", "corrupt"):
        return {"state": state}
    if state != "provisioned":
        return None
    dep, epoch, revision = (result.get(k) for k in ("deployment_id", "authority_epoch", "authority_revision"))
    if not isinstance(dep, str) or not HEX32.fullmatch(dep) \
            or not all(isinstance(n, int) and not isinstance(n, bool) and 1 <= n <= 0xFFFFFFFF for n in (epoch, revision)):
        return None
    return {"state": state, "deployment_id": dep, "authority_epoch": epoch, "authority_revision": revision}
