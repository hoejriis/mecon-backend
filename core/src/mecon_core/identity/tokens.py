"""Secrets the identity module makes and checks. Internal to the module.

- A session credential and a link's approve token are 256 random bits each. Only their sha256 is stored.
- A session's ``session_ref`` (what the revocation feed and the caller carry) is 128 random bits of its own, apart
  from the credential and its hash.
- A login's confirmation code is 8 characters from ``CODE_ALPHABET`` (about 39.6 bits), made when its link is
  confirmed. It is stored only as an HMAC-SHA256 under the code key, bound to its request id.
- The CSRF token of a session is derived, never stored: an HMAC-SHA256 of the session id under the CSRF key.
- Both keys are derived from the one key in ``identity.hmac_key_file`` (``derive_keys``); neither is in the database.
- The service token, a CSRF token and a code are compared in constant time.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import secrets

TOKEN_BYTES = 32  # 256 bits
CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"  # no 0, O, 1, I or L
CODE_LENGTH = 8


def new_secret() -> str:
    """256 random bits, base64url without padding (43 characters)."""
    return secrets.token_urlsafe(TOKEN_BYTES)


def digest(secret: str) -> str:
    """What is stored for a credential or an approve token: its sha256, hex."""
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


def new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(16)}"


def derive_keys(master: bytes) -> tuple[bytes, bytes]:
    """(CSRF key, code key) from the configured key: one file, two keys that never sign each other's values."""
    return (hmac.new(master, b"mecon-core identity csrf", hashlib.sha256).digest(),
            hmac.new(master, b"mecon-core identity code", hashlib.sha256).digest())


def csrf_for(key: bytes, session_id: str) -> str:
    mac = hmac.new(key, b"csrf\x00" + session_id.encode("utf-8"), hashlib.sha256).digest()
    return base64.urlsafe_b64encode(mac).rstrip(b"=").decode("ascii")


def csrf_ok(key: bytes, session_id: str, presented: str | None) -> bool:
    if not presented:
        return False
    return hmac.compare_digest(csrf_for(key, session_id).encode("ascii"), presented.encode("utf-8", "replace"))


def new_code() -> str:
    return "".join(secrets.choice(CODE_ALPHABET) for _ in range(CODE_LENGTH))


def code_mac(key: bytes, request_id: str, code: str) -> str:
    """What is stored for a code: an HMAC of the request id and the code as typed, trimmed and upper-cased."""
    typed = code.strip().upper()
    return hmac.new(key, b"code\x00" + request_id.encode("utf-8") + b"\x00" + typed.encode("utf-8", "replace"),
                    hashlib.sha256).hexdigest()


def code_ok(key: bytes, request_id: str, presented: str, stored: str | None) -> bool:
    if not stored:
        return False
    return hmac.compare_digest(code_mac(key, request_id, presented).encode("ascii"), stored.encode("ascii"))


def service_token_ok(expected: bytes, authorization: str | None) -> bool:
    """``Authorization: Bearer <token>``, compared in constant time. A missing or malformed header is refused."""
    if not authorization or not authorization.startswith("Bearer "):
        return False
    presented = authorization[len("Bearer "):].strip().encode("utf-8", "replace")
    return hmac.compare_digest(expected, presented)
