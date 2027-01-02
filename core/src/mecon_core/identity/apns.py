"""The APNs client of the native push sender: one request per push, over HTTP/2 with a provider token. Internal to the
identity module.

**The request.** ``POST /3/device/<token>`` with ``apns-topic`` (the app's bundle id), ``apns-push-type: background``
and ``apns-priority: 5``. The body is exactly ``{"aps":{"content-available":1},"conversation_id":"<id>"}`` (``payload``):
no alert, no text, no sender, no count. The app fetches the conversation itself.

**The provider token.** An ES256 JWT over the key id and the team id, signed with the owner's ``.p8`` key and used again
for 50 minutes: APNs refuses one older than an hour, and refuses a provider that makes a new one more often than every
20 minutes. The key, its id and the team id are read once at start, from the files ``[native_push]`` names.

**What is never logged.** The device token is in the request's URL and the provider token in its headers. httpx logs a
request's URL at INFO and httpcore and hpack log headers at DEBUG, so their loggers are held at WARNING here, and an
exception of theirs is reported by its type only.
"""
from __future__ import annotations

import base64
import json
import logging
import re
import ssl
from collections.abc import Callable
from dataclasses import dataclass

import httpx
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

from ..config import ConfigError, NativePushConfig, read_secret_file

HOSTS = {"production": "https://api.push.apple.com", "sandbox": "https://api.sandbox.push.apple.com"}
TIMEOUT_S = 10.0
TOKEN_REUSE_S = 50 * 60
TOKEN_MIN_AGE_S = 20 * 60  # APNs: a provider token is made at most once per 20 minutes
CONVERSATION_ID_MAX = 128
ID_SHAPE = re.compile(rb"[A-Z0-9]{10}")  # Apple's key ids and team ids
REASON_SHAPE = re.compile(r"[A-Za-z]{1,64}")  # an APNs reason; anything else is not logged

for _name in ("httpx", "httpcore", "hpack", "h2"):
    logging.getLogger(_name).setLevel(logging.WARNING)


def payload(conversation_id: str) -> bytes:
    """The whole body of a push. Nothing else is ever sent."""
    return json.dumps({"aps": {"content-available": 1}, "conversation_id": conversation_id},
                      separators=(",", ":")).encode("utf-8")


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


class ProviderKey:
    """The ``.p8`` key with its key id and team id. Its ``repr`` shows none of them."""

    __slots__ = ("_key", "_key_id", "_team_id", "_token", "_issued_at")

    def __init__(self, key: ec.EllipticCurvePrivateKey, key_id: str, team_id: str) -> None:
        self._key, self._key_id, self._team_id = key, key_id, team_id
        self._token: str | None = None
        self._issued_at = 0

    def __repr__(self) -> str:
        return "ProviderKey(...)"

    def token(self, now: int) -> str:
        """The provider token: the one in use while it is under 50 minutes old (and not from the future, after a clock
        set back), else a new one."""
        if self._token is None or not 0 <= now - self._issued_at < TOKEN_REUSE_S:
            head = _b64(json.dumps({"alg": "ES256", "kid": self._key_id}, separators=(",", ":")).encode())
            claims = _b64(json.dumps({"iss": self._team_id, "iat": now}, separators=(",", ":")).encode())
            signed = f"{head}.{claims}"
            r, s = decode_dss_signature(self._key.sign(signed.encode("ascii"), ec.ECDSA(hashes.SHA256())))
            self._token = f"{signed}.{_b64(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}"
            self._issued_at = now
        return self._token

    def refused(self, now: int) -> None:
        """APNs called the token expired: the next one is new, unless this one is too young to be replaced."""
        if now - self._issued_at >= TOKEN_MIN_AGE_S:
            self._token = None


def load_key(cfg: NativePushConfig) -> ProviderKey:
    """The provider key from its three files. ``ConfigError`` names the config key, never a path or a value."""
    pem = read_secret_file(cfg.key_file, what="native_push.key_file")
    try:
        key = serialization.load_pem_private_key(pem, password=None)
    except (ValueError, TypeError, UnsupportedAlgorithm):
        raise ConfigError("native_push.key_file: the file does not hold an unencrypted PEM private key") from None
    if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
        raise ConfigError("native_push.key_file: the key is not a P-256 key, as an APNs .p8 key is")
    ids = []
    for what, path in (("native_push.key_id_file", cfg.key_id_file), ("native_push.team_id_file", cfg.team_id_file)):
        value = read_secret_file(path, what=what)
        if ID_SHAPE.fullmatch(value) is None:
            raise ConfigError(f"{what}: the file does not hold an id of 10 upper-case letters and digits")
        ids.append(value.decode("ascii"))
    return ProviderKey(key, *ids)


@dataclass(frozen=True)
class Outcome:
    """What APNs said of one push. ``status`` is 0 when it was not reached or gave no answer."""
    status: int
    reason: str = ""
    retry_after_s: int = 0
    invalid_since: int | None = None  # 410: when APNs found the token no longer valid (seconds)


def _outcome(r: httpx.Response) -> Outcome:
    try:
        body = r.json()
    except ValueError:
        body = None
    body = body if isinstance(body, dict) else {}
    reason, at = body.get("reason"), body.get("timestamp")
    after = r.headers.get("retry-after", "")
    return Outcome(status=r.status_code,
                   reason=reason if isinstance(reason, str) and REASON_SHAPE.fullmatch(reason) else "",
                   retry_after_s=int(after) if re.fullmatch(r"[0-9]{1,9}", after) else 0,
                   invalid_since=at // 1000 if isinstance(at, int) and not isinstance(at, bool) else None)


class ApnsClient:
    """One HTTP/2 connection per APNs environment, kept open between pushes. ``hosts`` and ``verify`` are the test's:
    a fake APNs server and its certificate; in service they are Apple's and the system's trust anchors."""

    def __init__(self, key: ProviderKey, clock: Callable[[], float], *, hosts: dict[str, str] = HOSTS,
                 verify: ssl.SSLContext | None = None, timeout_s: float = TIMEOUT_S) -> None:
        self._key, self._clock, self._hosts = key, clock, hosts
        # trust_env off: no proxy or netrc of the environment sees a request
        self._http = httpx.AsyncClient(http1=False, http2=True, verify=verify or ssl.create_default_context(),
                                       timeout=timeout_s, trust_env=False, follow_redirects=False)

    async def push(self, token: str, app_id: str, environment: str, conversation_id: str) -> Outcome:
        now = int(self._clock())
        try:
            r = await self._http.post(
                f"{self._hosts[environment]}/3/device/{token}", content=payload(conversation_id),
                headers={"authorization": f"bearer {self._key.token(now)}", "apns-topic": app_id,
                         "apns-push-type": "background", "apns-priority": "5", "content-type": "application/json"})
        except (httpx.HTTPError, OSError) as e:
            return Outcome(0, type(e).__name__)  # the exception's text may carry the URL, and with it the token
        out = _outcome(r)
        if out.status == 403 and out.reason == "ExpiredProviderToken":
            self._key.refused(now)
        return out

    async def aclose(self) -> None:
        await self._http.aclose()
