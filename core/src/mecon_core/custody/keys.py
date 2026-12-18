"""The encodings the custody documents use: unpadded base64url, the fingerprint of a key, and a canonical JSON form."""
from __future__ import annotations

import base64
import hashlib
import json
import re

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
