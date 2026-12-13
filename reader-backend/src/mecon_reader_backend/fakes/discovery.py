"""Endpoint discovery of the fake core (contracts/reader-core/v1 draft 17, contracts/endpoint-discovery/v1), as a mixin of
`FakeReaderCore`.

The core signs, the facade never does: this is the stand-in for the core's signer, for the tests and the app test
endpoint. It builds one synthetic Deployment (a genesis key, a root key reached by a one-link chain, one instance key)
from fixed made-up labels, so every key is public and reproducible: the seed of a label is the SHA-256 of
`mecon-test-seed:<label>` (the scheme of `contracts/endpoint-discovery/v1/fixtures/wire.json`). Documents are signed
over their RFC 8785 (JCS) canonical form without the signature field, Ed25519, written base64url without padding.

Two forms of one catalogue: the public form lists the cloud endpoint only; the full form adds a local endpoint at a
documentation address with a pinned key, which the public form must never carry (rule `cat-forms`).
"""
from __future__ import annotations

import base64
import hashlib
import json
import re
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from ..ports import Caller, CoreError, ExchangedSession
from .world import now

CONTRACT = "mecon-endpoint-discovery/1.0.0-draft.3"
CATALOGUE_MAX_VALIDITY_S = 30 * 86400
GRANT_TTL_S = 60  # a grant lives at most this long (parameter exchange_ttl_s)
GRANT_SKEW_S = 5  # the clock skew an acceptor allows past exp
EXCHANGED_MAX_S = 43200  # an exchanged session ends at most this long after the exchange (exchanged_session_max_s)
ORIGIN = re.compile(r"https://[A-Za-z0-9.-]+(:[0-9]{1,5})?")


def b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def seed_of(label: str) -> bytes:
    """The Ed25519 private key seed of a label: SHA-256 of the UTF-8 text `mecon-test-seed:<label>`."""
    return hashlib.sha256(b"mecon-test-seed:" + label.encode("utf-8")).digest()


def key_of(label: str) -> Ed25519PrivateKey:
    return Ed25519PrivateKey.from_private_bytes(seed_of(label))


def public_text(key: Ed25519PrivateKey) -> str:
    return b64u(key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw))


def _utf16_key(s: str) -> bytes:
    return s.encode("utf-16-be")


def jcs(v: Any) -> bytes:
    """RFC 8785 canonical JSON of a document of objects, arrays, strings, integers, booleans and null: keys sorted by
    UTF-16 code unit, no white space. Floats are refused: no document of this contract holds one."""
    def enc(x: Any) -> str:
        if x is None:
            return "null"
        if x is True:
            return "true"
        if x is False:
            return "false"
        if isinstance(x, int):
            return str(x)
        if isinstance(x, str):
            return json.dumps(x, ensure_ascii=False)
        if isinstance(x, list):
            return "[" + ",".join(enc(i) for i in x) + "]"
        if isinstance(x, dict):
            return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + enc(x[k])
                                  for k in sorted(x, key=_utf16_key)) + "}"
        raise TypeError(f"not a canonical JSON value: {type(x).__name__}")
    return enc(v).encode("utf-8")


def sign(key: Ed25519PrivateKey, doc: dict[str, Any]) -> str:
    """The signature text over the canonical form of `doc` (which must not hold a `signature`)."""
    assert "signature" not in doc
    return b64u(key.sign(jcs(doc)))


def deployment_id(genesis_raw: bytes) -> str:
    return "dep_" + hashlib.sha256(genesis_raw).hexdigest()[:32]


@dataclass
class Discovery:
    """One synthetic Deployment's signer. `label` names the keys: `<label>-genesis`, `<label>-root`,
    `<label>-instance` (the instance this core is) and `<label>-local` (the other instance of the full form)."""

    origin: str
    label: str = "app-test"
    version: int = 1
    issued_at: int = 0
    validity_s: int = CATALOGUE_MAX_VALIDITY_S

    def __post_init__(self) -> None:
        if not ORIGIN.fullmatch(self.origin):
            raise ValueError("the endpoint origin must be https, a host and an optional port")
        if not 0 < self.validity_s <= CATALOGUE_MAX_VALIDITY_S:
            raise ValueError("a catalogue is valid for at most 30 days")
        self.genesis, self.root = key_of(self.label + "-genesis"), key_of(self.label + "-root")
        self.instance, self.local = key_of(self.label + "-instance"), key_of(self.label + "-local")
        self.deployment_id = deployment_id(self.genesis.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw))
        self.instance_id = self.label + "-instance"
        if not self.issued_at:
            self.issued_at = int(now().timestamp())

    def _chain(self) -> list[dict[str, str]]:
        link = {"from": public_text(self.genesis), "to": public_text(self.root)}
        return [{**link, "signature": sign(self.genesis, link)}]

    def _endpoints(self, form: str) -> list[dict[str, Any]]:
        eps = [{"id": "cloud", "kind": "cloud", "instance_id": self.instance_id,
                "instance_key": public_text(self.instance), "origin": self.origin, "tls": {"mode": "public_ca"}}]
        if form == "full":
            pin = b64u(hashlib.sha256(b"synthetic-spki:" + self.label.encode()).digest())
            eps.append({"id": "lan", "kind": "local", "instance_id": self.label + "-local",
                        "instance_key": public_text(self.local), "origin": "https://192.0.2.20:8443",
                        "tls": {"mode": "pinned_spki", "pins": [pin]}})
        return eps

    def catalogue(self, form: str) -> dict[str, Any]:
        if form not in ("public", "full"):
            raise ValueError(form)
        doc = {"contract": CONTRACT, "deployment_id": self.deployment_id, "form": form,
               "genesis_key": public_text(self.genesis), "root_key": public_text(self.root),
               "root_chain": self._chain(), "version": self.version, "issued_at": self.issued_at,
               "expires_at": self.issued_at + self.validity_s, "endpoints": self._endpoints(form),
               "revoked_instances": []}
        return {**doc, "signature": sign(self.root, doc)}

    def identity(self, nonce: str, host: str) -> dict[str, Any]:
        doc = {"contract": CONTRACT, "deployment_id": self.deployment_id, "instance_id": self.instance_id,
               "host": host, "nonce": nonce, "authz_age_s": 0, "id_scope": "instance",
               "catalogue_version": self.version}
        return {**doc, "signature": sign(self.instance, doc)}


    def instance_ids(self) -> tuple[str, str]:
        """This instance's id and the other instance of the full form: the catalogue's instances."""
        return self.instance_id, self.label + "-local"

    def grant(self, user: str, audience: str, session_exp: int, at: int, jti: str | None = None) -> dict[str, Any]:
        doc = {"iss": self.instance_id, "aud": audience, "user": user, "jti": jti or secrets.token_urlsafe(24),
               "exp": at + GRANT_TTL_S, "session_exp": session_exp, "deployment_id": self.deployment_id}
        return {**doc, "signature": sign(self.instance, doc)}

    def check_grant(self, grant: dict[str, Any], at: int) -> str | None:
        """The code of the first of the contract's grant checks that fails (deployment, issuer, signature, audience,
        expiry), or None. The origin, the replay record, the user and staleness are the core's and the world's."""
        if grant["deployment_id"] != self.deployment_id:
            return "foreign_deployment"
        keys = {self.instance_id: self.instance, self.label + "-local": self.local}
        key = keys.get(grant["iss"])
        if key is None:
            return "unknown_issuer"
        try:
            sig = base64.urlsafe_b64decode(grant["signature"] + "==")
            Ed25519PublicKey.from_public_bytes(key.public_key().public_bytes(
                serialization.Encoding.Raw, serialization.PublicFormat.Raw)).verify(
                sig, jcs({k: v for k, v in grant.items() if k != "signature"}))
        except (InvalidSignature, ValueError):
            return "bad_signature"
        if grant["aud"] != self.instance_id:
            return "wrong_audience"
        if at > grant["exp"] + GRANT_SKEW_S or grant["exp"] > at + GRANT_TTL_S + GRANT_SKEW_S or grant["session_exp"] <= at:
            return "grant_expired"
        return None


class DiscoveryMixin:
    """`endpoint_catalogue` and `endpoint_identity` of the fake core. `discovery` is set by a deployment that always
    serves them (the app test endpoint); otherwise the world's switch `endpoint_discovery` turns a synthetic
    Deployment on and off (the contract cases)."""

    discovery: Discovery | None = None
    _synthetic: Discovery | None = None

    def _signer(self) -> Discovery:
        self._available()
        if self.discovery is not None:
            return self.discovery
        if self.world.switches.get("endpoint_discovery", "off") != "on":
            raise CoreError("not_found")
        if self._synthetic is None:
            self._synthetic = Discovery("https://reader.example.test", label="case", issued_at=1_800_000_000)
        return self._synthetic

    async def endpoint_catalogue(self, form: str) -> dict[str, Any]:
        return self._signer().catalogue(form)

    async def endpoint_identity(self, nonce: str, host: str) -> dict[str, Any]:
        return self._signer().identity(nonce, host)

    # ---- the session exchange (reader-core draft 18) ----

    async def issue_endpoint_grant(self, caller: Caller, audience_instance_id: str) -> dict[str, Any]:
        signer = self._signer()
        self._user(caller)
        session = self.world.session_by_ref(caller.session_ref)
        if session is None:  # an agent token never makes a session
            raise CoreError("not_found")
        if self.world.switches.get("endpoint_stale") == "on":
            raise CoreError("forbidden", "authorization_stale")
        if audience_instance_id not in signer.instance_ids():
            raise CoreError("invalid", "invalid")
        # An exchanged session's end is already the end it inherited.
        return signer.grant(caller.user_id, audience_instance_id, int(session.expires_at.timestamp()),
                            int(now().timestamp()))

    async def accept_endpoint_grant(self, grant: dict[str, Any], origin: str | None) -> ExchangedSession:
        signer = self._signer()
        w = self.world
        if origin is None or origin.rstrip("/") not in w.reader_origins:
            raise CoreError("forbidden", "origin_rejected")
        at = int(now().timestamp())
        code = signer.check_grant(grant, at)
        if code is not None:
            raise CoreError("forbidden", code)
        w.grants_seen = seen = {k: v for k, v in w.grants_seen.items() if v >= at}  # kept through exp plus the skew
        if (grant["iss"], grant["jti"]) in seen:
            raise CoreError("conflict", "grant_replayed")
        user = w.user_by_id(grant["user"])
        if user is None:
            raise CoreError("forbidden", "user_not_authorized")
        if w.switches.get("endpoint_stale") == "on":
            raise CoreError("forbidden", "authorization_stale")
        seen[(grant["iss"], grant["jti"])] = grant["exp"] + GRANT_SKEW_S
        s = w.mint_session(user.name)
        s.exchanged = True
        s.expires_at = min(datetime.fromtimestamp(grant["session_exp"], timezone.utc),
                           now() + timedelta(seconds=EXCHANGED_MAX_S))
        return ExchangedSession(s.credential, s.expires_at)
