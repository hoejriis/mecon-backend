"""Secrets the identity module makes and checks. Internal to the module.

- A session credential and a link's approve token are 256 random bits each. Only their sha256 is stored.
- The CSRF token of a session is derived, never stored: an HMAC-SHA256 of the session id under the module's own key,
  which lives in the database and never leaves the core.
- The service token is compared in constant time.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import secrets

TOKEN_BYTES = 32  # 256 bits


def new_secret() -> str:
    """256 random bits, base64url without padding (43 characters)."""
    return secrets.token_urlsafe(TOKEN_BYTES)


def digest(secret: str) -> str:
    """What is stored for a credential or an approve token: its sha256, hex."""
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


def new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(16)}"


def csrf_for(key: bytes, session_id: str) -> str:
    mac = hmac.new(key, b"csrf\x00" + session_id.encode("utf-8"), hashlib.sha256).digest()
    return base64.urlsafe_b64encode(mac).rstrip(b"=").decode("ascii")


def csrf_ok(key: bytes, session_id: str, presented: str | None) -> bool:
    if not presented:
        return False
    return hmac.compare_digest(csrf_for(key, session_id).encode("ascii"), presented.encode("utf-8", "replace"))


def service_token_ok(expected: bytes, authorization: str | None) -> bool:
    """``Authorization: Bearer <token>``, compared in constant time. A missing or malformed header is refused."""
    if not authorization or not authorization.startswith("Bearer "):
        return False
    presented = authorization[len("Bearer "):].strip().encode("utf-8", "replace")
    return hmac.compare_digest(expected, presented)
