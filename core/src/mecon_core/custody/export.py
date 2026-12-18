"""The export of an identity (``schemas/export.schema.json``): its strict shape, and the bytes the node key signs.

``parse_export`` returns an ``Export`` or None; there is no partial answer, and no error text, so nothing of a
malformed export is echoed. It checks what the schema checks (every field and its pattern, no other field, the
sealed value's suite and lengths) and that each base64url field decodes to the exact number of bytes.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

from .keys import canonical, unb64u

CONTRACT = "mecon-identity-custody/1.0.0-draft.1"
SUITE = "hpke-base-x25519-hkdfsha256-chacha20poly1305"
SIGN_DOMAIN = b"MECON-IC-EXPORT-v1\x00"
FIELDS = {"contract", "deployment_id", "device_id", "job_id", "assignment", "identity_public_key", "recipient",
          "sealed_key", "nonce", "created_at", "signature"}
DEPLOYMENT = re.compile(r"dep_[0-9a-f]{32}")
ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
JOB = re.compile(r"job-[0-9]+")
EVENT = re.compile(r"[A-Za-z0-9_-]{1,64}:[1-9][0-9]*")
FINGERPRINT = re.compile(r"sha256:[0-9a-f]{64}")
NONCE = re.compile(r"[A-Za-z0-9_-]{22,64}")


@dataclass(frozen=True)
class Export:
    raw: dict
    deployment_id: str
    device_id: str
    job_id: str
    event_id: str
    lamport: int
    identity_public_key: bytes
    identity_public_key_text: str
    instance_id: str
    instance_key_fingerprint: str
    enc: bytes
    ciphertext: bytes
    nonce: str
    signature: bytes

    def stamp(self) -> dict:
        return {"event_id": self.event_id, "lamport": self.lamport}


def _text(v: object, pattern: re.Pattern) -> bool:
    return isinstance(v, str) and pattern.fullmatch(v) is not None


def _int(v: object, low: int) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and v >= low


def _bytes(v: object, n: int) -> bytes | None:
    try:
        raw = unb64u(v)  # type: ignore[arg-type]
    except ValueError:
        return None
    return raw if len(raw) == n else None


def _sealed_bytes(v: object) -> bytes | None:
    """The ciphertext of a seal: 80 bytes for a 64-byte key, but any length from a bare tag to 128 bytes is a shape the
    core opens, so that a key of another length is ``key_mismatch`` (``ic-plaintext``, case exp-16) and not
    ``malformed``; the schema's exact 80 would make that code unreachable for a real seal."""
    try:
        raw = unb64u(v)  # type: ignore[arg-type]
    except ValueError:
        return None
    return raw if 16 <= len(raw) <= 128 else None


def _decodes(v: str) -> bool:
    try:
        unb64u(v)
    except ValueError:
        return False
    return True


def parse_export(doc: object, *, any_seal_length: bool = False) -> Export | None:
    """The export, or None when it does not fit its schema. ``any_seal_length`` lets a sealed key of another length
    than the schema's 80 bytes through, for the acceptance to refuse it as ``key_mismatch`` once opened (exp-16)."""
    if not isinstance(doc, dict) or set(doc) != FIELDS or doc["contract"] != CONTRACT:
        return None
    a, r, s = doc["assignment"], doc["recipient"], doc["sealed_key"]
    if not (isinstance(a, dict) and set(a) == {"event_id", "lamport"} and _text(a["event_id"], EVENT)
            and _int(a["lamport"], 1)):
        return None
    if not (isinstance(r, dict) and set(r) == {"instance_id", "instance_key_fingerprint"}
            and _text(r["instance_id"], ID) and _text(r["instance_key_fingerprint"], FINGERPRINT)):
        return None
    if not (isinstance(s, dict) and set(s) == {"suite", "enc", "ciphertext"} and s["suite"] == SUITE):
        return None
    public, enc = _bytes(doc["identity_public_key"], 32), _bytes(s["enc"], 32)
    ciphertext = _sealed_bytes(s["ciphertext"]) if any_seal_length else _bytes(s["ciphertext"], 80)
    signature = _bytes(doc["signature"], 64)
    if None in (public, enc, ciphertext, signature):
        return None
    if not (_text(doc["deployment_id"], DEPLOYMENT) and _text(doc["device_id"], ID) and _text(doc["job_id"], JOB)
            and _text(doc["nonce"], NONCE) and _decodes(doc["nonce"]) and _int(doc["created_at"], 0)):
        return None
    return Export(doc, doc["deployment_id"], doc["device_id"], doc["job_id"], a["event_id"], a["lamport"],
                  public, doc["identity_public_key"], r["instance_id"],  # type: ignore[arg-type]
                  r["instance_key_fingerprint"], enc, ciphertext, doc["nonce"], signature)  # type: ignore[arg-type]


def signed_bytes(doc: dict) -> bytes:
    """What the device's node key signs: the domain, then the canonical form of every field but the signature."""
    return SIGN_DOMAIN + canonical({k: v for k, v in doc.items() if k != "signature"})
