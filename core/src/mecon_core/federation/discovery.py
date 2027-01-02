"""Endpoint discovery (``contracts/endpoint-discovery/v1``, draft.5; Issue #177): the signed catalogue and the identity
answer, as the reader-core operations ``endpointCatalogue`` and ``endpointIdentity`` serve them. Internal to the
federation module; ``api`` exposes it.

**What the operator writes.** A catalogue *spec* (``[endpoints] catalogue_file``): the document without ``contract``,
``form`` and ``signature``. The root-chain links are signed beforehand by the keys they leave (the genesis key is not
held by the core); a later rotation here signs its own link, and the start adds it (``continued``). The spec carries
the endpoints, the version and the validity. The core adds nothing else to it but what it signs.

**The start refuses** (``DiscoveryRefused``, which the app turns into ``StartRefused``; the reason names the setting
or the member, never a key or a path) unless: the spec holds exactly the members above and no duplicate key; the
Deployment id is the configured one and is ``dep_`` and the first 32 hex digits of the SHA-256 of the raw genesis key
(for a Deployment taken over from another peer, whose id was given and not derived, the spec's genesis key is the stored
one instead);
the chain leads link by link from the genesis key to ``root_key``, each link signed by its ``from`` over the canonical
form of ``{"from","to"}``; the loaded root key (``[deployment] root_key_file``) is ``root_key``; the limits hold (1 to 8
endpoints, ids once, three kinds, ``https`` origins of a host and an optional port, 4 pins at most, a validity of at
most 30 days, a version of at least 1); no endpoint is of a revoked instance; an instance has one key; this instance's
key file holds the key every endpoint of ``instance_id`` lists, and at least one endpoint lists ``instance_id``; and the
public form is not empty.

**What is signed.** Two documents, at start, once: the *full* form (every endpoint) and the *public* form (without an
endpoint that has a pinned key or an address literal for a host), each over the RFC 8785 canonical form of the document
without ``signature``, by the root key, the signature as base64url without padding (86 characters). An identity answer
is signed afresh on every call by the instance key, naming the nonce, the host and the catalogue version.

**The host allowlist.** An identity answer is signed only for a host this instance serves: the lower-case host of the
origin of an endpoint of ``instance_id``. Any other host is refused (``None`` here, 404 ``not_found`` on the wire). An
instance that signed whatever host it was asked would let a relay that forwards a challenge to it have the genuine
answer signed for the relay's own name.

**Grants** (draft 18, ``ses-exchange``, ``ses-exchange-refusals``, ``ses-lifetime``, ``ses-stale``). ``issue_grant`` signs a
grant with this instance's key: ``iss`` is this instance, ``aud`` an instance of the catalogue (another one, or this one
for another origin of it; an unknown or revoked one is refused), ``jti`` 192 random bits from the operating system's
CSPRNG, ``exp`` 60 seconds after the issue, ``session_exp`` the end of the session it came from. ``check_grant`` is the
first half of accepting one and refuses, in this order: another Deployment's (``foreign_deployment``), an issuer that is
not an instance of the catalogue (``unknown_issuer``; a revoked instance has no endpoint in a started catalogue), a
signature that does not verify under that instance's catalogue key over the canonical form of the grant without its
signature (``bad_signature``), another audience (``wrong_audience``), and a grant past its ``exp`` by more than
``GRANT_SKEW_S`` (5) seconds, one whose ``exp`` is more than 60 seconds (and the skew) ahead, which no honest issuer
makes, or whose ``session_exp`` has passed (all ``grant_expired``). The second half (the ``jti`` record, the user and the
session) is the identity module's, in one write transaction. Staleness: ``stale`` is True only for an instance that has
peers (an endpoint of another instance) **and** a ``convergence`` source wired by the federation module, whose last
convergence with any peer is more than 3600 seconds old (or never); the federation module publishes no such marker yet,
so no source is wired and no instance is stale. An instance with no peer is never stale.

**Expiry.** A catalogue past its ``expires_at`` is still served as signed: the contract has a client treat it as stale
and keep using its endpoints, and a core that stopped answering would lock clients out. Re-issuing is the operator's.
"""
from __future__ import annotations

import base64
import hashlib
import ipaddress
import json
import math
import os
import re
import secrets
import stat
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from ..config import ConfigError, EndpointsConfig
from ..keyfile import read_seed_file
from .authority import RootKey

CONTRACT = "mecon-endpoint-discovery/1.0.0-draft.5"
MAX_ENDPOINTS = 8
MAX_CHAIN = 16
MAX_PINS = 4
MAX_VALIDITY_S = 30 * 86400
MAX_SPEC_BYTES = 64 * 1024
KINDS = ("local", "cloud", "proxy")
FORMS = ("public", "full")
KEY_TEXT = re.compile(r"[A-Za-z0-9_-]{43}")
SIG_TEXT = re.compile(r"[A-Za-z0-9_-]{86}")
ID_TEXT = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
INSTANCE_TEXT = re.compile(r"[A-Za-z0-9_-]{1,64}")
DEP_TEXT = re.compile(r"dep_[0-9a-f]{32}")
ORIGIN_TEXT = re.compile(r"https://([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?)(?::([0-9]{1,5}))?")
NONCE_TEXT = re.compile(r"[A-Za-z0-9_-]{8,64}")
HOST_TEXT = re.compile(r"[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?")  # reader-core's EndpointIdentityRequest.host
GRANT_TTL_S = 60            # a grant lives at most this long (contract parameter exchange_ttl_s)
GRANT_SKEW_S = 5            # the clock skew an acceptor allows past exp
EXCHANGED_MAX_S = 43200     # an exchanged session ends at most this long after the exchange (exchanged_session_max_s)
STALE_AFTER_S = 3600        # contract parameter stale_authz_s
JTI_BYTES = 24              # 192 bits
GRANT_MEMBERS = frozenset({"iss", "aud", "user", "jti", "exp", "session_exp", "deployment_id", "signature"})
SPEC_MEMBERS = frozenset({"deployment_id", "genesis_key", "root_key", "root_chain", "version", "issued_at",
                          "expires_at", "endpoints", "revoked_instances"})
ENDPOINT_MEMBERS = frozenset({"id", "kind", "instance_id", "instance_key", "origin", "tls", "rtt_hint_ms"})
ENDPOINT_REQUIRED = ENDPOINT_MEMBERS - {"rtt_hint_ms"}


class DiscoveryRefused(Exception):
    """The start is refused: the text says which setting or member, and never carries a key or a path."""


class GrantRefused(Exception):
    """A grant is not issued or not accepted. ``code`` is the profile's ``grant_refusals`` entry
    (``unknown_issuer``, ``foreign_deployment``, ``bad_signature``, ``wrong_audience``, ``grant_expired``,
    ``grant_replayed``, ``authorization_stale``, ``user_not_authorized``) or, for an audience that is no instance of the
    catalogue, ``unknown_audience`` (422 ``invalid`` on the wire). It carries nothing from the grant."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def grant_shape(g: object) -> dict:
    """The grant as the wire schema has it, or ``ValueError``: exactly the eight members, the texts of their patterns,
    integers (never booleans) for the two times."""
    if not isinstance(g, dict) or set(g) != GRANT_MEMBERS:
        raise ValueError("grant members")
    for k in ("iss", "aud"):
        if not isinstance(g[k], str) or not INSTANCE_TEXT.fullmatch(g[k]):
            raise ValueError(k)
    for k, hi in (("user", 128), ("jti", 128)):
        if not isinstance(g[k], str) or not 1 <= len(g[k]) <= hi:
            raise ValueError(k)
    for k in ("exp", "session_exp"):
        if type(g[k]) is not int:
            raise ValueError(k)
    if not isinstance(g["deployment_id"], str) or not DEP_TEXT.fullmatch(g["deployment_id"]):
        raise ValueError("deployment_id")
    if not isinstance(g["signature"], str) or not SIG_TEXT.fullmatch(g["signature"]):
        raise ValueError("signature")
    return g


# ---- RFC 8785 (JCS), ported from coverage/src/mecon_coverage/canon.py ---------------------------------------------------

def js_number(v: int | float) -> str:
    """ECMAScript Number::toString for a finite number (the shortest round-trip digits, its exponent rules)."""
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise ValueError(f"not a finite number: {v!r}")
    if v == 0:
        return "0"
    if isinstance(v, int) and abs(v) < 10**21:
        return str(v)
    x = float(v)
    sign = "-" if x < 0 else ""
    r = repr(abs(x))
    mant, _, exp = r.partition("e")
    e = int(exp) if exp else 0
    ip, fp = mant.split(".") if "." in mant else (mant, "")
    digits = (ip + fp).lstrip("0")
    lead_zeros = len(ip + fp) - len((ip + fp).lstrip("0"))
    point = len(ip) + e - lead_zeros
    digits = digits.rstrip("0") or "0"
    k, n = len(digits), point
    if k <= n <= 21:
        return sign + digits + "0" * (n - k)
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + "0" * (-n) + digits
    e1 = n - 1
    es = f"e{'+' if e1 >= 0 else '-'}{abs(e1)}"
    return sign + (digits if k == 1 else digits[0] + "." + digits[1:]) + es


def _utf16_units(s: str) -> list[int]:
    b = s.encode("utf-16-be")
    return [int.from_bytes(b[i:i + 2], "big") for i in range(0, len(b), 2)]


def canonical(v: Any) -> str:
    """RFC 8785 text of a JSON value: keys in UTF-16 code unit order, no white space, numbers as ECMAScript writes them."""
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, (int, float)):
        return js_number(v)
    if isinstance(v, str):
        return json.dumps(v, ensure_ascii=False)
    if isinstance(v, list):
        return "[" + ",".join(canonical(x) for x in v) + "]"
    if isinstance(v, dict):
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + canonical(v[k])
                              for k in sorted(v, key=_utf16_units)) + "}"
    raise TypeError(f"not a JSON value: {type(v).__name__}")


def jcs(v: Any) -> bytes:
    return canonical(v).encode("utf-8")


# ---- texts ------------------------------------------------------------------------------------------------------------

def b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _raw(text: Any, pattern: re.Pattern, size: int, what: str) -> bytes:
    """The raw bytes of a base64url text in its one canonical form (no padding, no stray bits), or a refusal."""
    if not isinstance(text, str) or not pattern.fullmatch(text):
        raise DiscoveryRefused(f"{what} is not base64url text of the right length")
    raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    if len(raw) != size or b64u(raw) != text:
        raise DiscoveryRefused(f"{what} is not the canonical text of {size} bytes")
    return raw


def deployment_id_of_genesis(genesis_raw: bytes) -> str:
    """``dep_`` and the first 32 hex digits of the SHA-256 of the genesis public key's 32 raw bytes."""
    return "dep_" + hashlib.sha256(genesis_raw).hexdigest()[:32]


def host_of(origin: str) -> str:
    m = ORIGIN_TEXT.fullmatch(origin)
    if m is None:
        raise ValueError("not an origin")
    return m.group(1).lower()


def is_address_literal(host: str) -> bool:
    """An address literal as a host: a dotted or colon form ``ipaddress`` reads, or a name whose last label is all
    digits (an IPv4 written short, which resolvers read as an address)."""
    try:
        ipaddress.ip_address(host.strip("[]"))
        return True
    except ValueError:
        return host.rsplit(".", 1)[-1].isdigit()


def is_public_endpoint(ep: dict) -> bool:
    """A public-form endpoint: a public CA certificate and a name, never a pinned key or an address literal."""
    return ep["tls"]["mode"] == "public_ca" and not is_address_literal(host_of(ep["origin"]))


# ---- the spec ---------------------------------------------------------------------------------------------------------

def _no_duplicates(pairs: list[tuple[str, Any]]) -> dict:
    d: dict = {}
    for k, v in pairs:
        if k in d:
            raise DiscoveryRefused("the catalogue file repeats a member")
        d[k] = v
    return d


def read_spec(path: str) -> dict:
    """The catalogue spec from its file: a regular file of at most 64 KiB, one JSON object with no repeated member."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0))
    except OSError:
        raise DiscoveryRefused("endpoints.catalogue_file: the file cannot be opened") from None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise DiscoveryRefused("endpoints.catalogue_file: not a regular file")
        data = os.read(fd, MAX_SPEC_BYTES + 1)
    finally:
        os.close(fd)
    if len(data) > MAX_SPEC_BYTES:
        raise DiscoveryRefused("endpoints.catalogue_file: longer than 64 KiB")
    try:
        spec = json.loads(data.decode("utf-8"), object_pairs_hook=_no_duplicates, parse_float=_no_float,
                          parse_constant=_no_float)
    except DiscoveryRefused:
        raise
    except (ValueError, RecursionError):
        raise DiscoveryRefused("endpoints.catalogue_file: not valid JSON") from None
    if not isinstance(spec, dict):
        raise DiscoveryRefused("endpoints.catalogue_file: not a JSON object")
    return spec


def _no_float(text: str):
    raise DiscoveryRefused("the catalogue file holds a number that is not an integer")


def _int(v: Any, what: str, low: int) -> int:
    if type(v) is not int or v < low:
        raise DiscoveryRefused(f"{what} is not an integer of at least {low}")
    return v


@dataclass(frozen=True)
class _Checked:
    genesis: bytes
    root: bytes
    endpoints: list[dict]
    doc: dict  # the members the signed forms share, in the catalogue's members


def _verify_chain(genesis: bytes, root: bytes, chain: Any) -> None:
    if not isinstance(chain, list) or len(chain) > MAX_CHAIN:
        raise DiscoveryRefused(f"root_chain is not a list of at most {MAX_CHAIN} links")
    at = genesis
    for i, link in enumerate(chain):
        where = f"root_chain[{i}]"
        if not isinstance(link, dict) or set(link) != {"from", "to", "signature"}:
            raise DiscoveryRefused(f"{where} is not {{from, to, signature}}")
        src = _raw(link["from"], KEY_TEXT, 32, f"{where}.from")
        dst = _raw(link["to"], KEY_TEXT, 32, f"{where}.to")
        sig = _raw(link["signature"], SIG_TEXT, 64, f"{where}.signature")
        if src != at:
            raise DiscoveryRefused(f"{where} does not leave the key the chain reached")
        try:
            Ed25519PublicKey.from_public_bytes(src).verify(sig, jcs({"from": link["from"], "to": link["to"]}))
        except (InvalidSignature, ValueError):
            raise DiscoveryRefused(f"{where}: the signature does not verify") from None
        at = dst
    if at != root:
        raise DiscoveryRefused("root_chain does not lead from genesis_key to root_key")


def link(old_public_hex: str, new_public_hex: str, signature: str) -> dict:
    return {"from": b64u(bytes.fromhex(old_public_hex)), "to": b64u(bytes.fromhex(new_public_hex)),
            "signature": signature}


def sign_link(old_root: RootKey, new_public_hex: str) -> dict:
    """The chain link from ``old_root`` to the key that replaces it, signed by ``old_root`` (``cat-chain``)."""
    doc = link(old_root.public_key, new_public_hex, "")
    doc["signature"] = b64u(old_root.sign_catalogue(jcs({"from": doc["from"], "to": doc["to"]})))
    return doc


def continued(spec: dict, links: list[dict]) -> dict:
    """``spec`` brought past the rotations made since it was written: each link that leaves its ``root_key`` is added to
    ``root_chain``, becomes the ``root_key`` and raises ``version`` by one (``jr-dak-rotate``: a rotation makes a new
    catalogue version). A spec that already names the newest root is returned as it is. Nothing is trusted here:
    ``check_spec`` verifies the whole chain and that it ends at the root key held."""
    root, chain, version = spec.get("root_key"), spec.get("root_chain"), spec.get("version")
    if not isinstance(chain, list):
        return spec  # check_spec names it, as it does a version that is no integer, which stays as it is
    new = []
    for step in links:
        if step["from"] == root:
            new.append(step)
            root = step["to"]
    if new and type(version) is int:
        version += len(new)
    return {**spec, "root_key": root, "root_chain": chain + new, "version": version} if new else spec


def _check_endpoint(i: int, ep: Any) -> dict:
    where = f"endpoints[{i}]"
    if not isinstance(ep, dict) or not ENDPOINT_REQUIRED <= set(ep) <= ENDPOINT_MEMBERS:
        raise DiscoveryRefused(f"{where} does not hold exactly the members of an endpoint")
    if not isinstance(ep["id"], str) or not ID_TEXT.fullmatch(ep["id"]):
        raise DiscoveryRefused(f"{where}.id is not 1 to 63 of a-z, 0-9 and '-'")
    if ep["kind"] not in KINDS:
        raise DiscoveryRefused(f"{where}.kind is not local, cloud or proxy")
    if not isinstance(ep["instance_id"], str) or not INSTANCE_TEXT.fullmatch(ep["instance_id"]):
        raise DiscoveryRefused(f"{where}.instance_id is not 1 to 64 letters, digits, '_' or '-'")
    _raw(ep["instance_key"], KEY_TEXT, 32, f"{where}.instance_key")
    origin = ep["origin"]
    m = ORIGIN_TEXT.fullmatch(origin) if isinstance(origin, str) else None
    if m is None or (m.group(3) is not None and not 1 <= int(m.group(3)) <= 65535):
        raise DiscoveryRefused(f"{where}.origin is not https, a host and an optional port")
    tls = ep["tls"]
    if not isinstance(tls, dict) or tls.get("mode") not in ("public_ca", "pinned_spki"):
        raise DiscoveryRefused(f"{where}.tls is not public_ca or pinned_spki")
    if tls["mode"] == "public_ca":
        if set(tls) != {"mode"}:
            raise DiscoveryRefused(f"{where}.tls: public_ca holds no other member")
    else:
        pins = tls.get("pins")
        if set(tls) != {"mode", "pins"} or not isinstance(pins, list) or not 1 <= len(pins) <= MAX_PINS:
            raise DiscoveryRefused(f"{where}.tls: pinned_spki holds 1 to {MAX_PINS} pins")
        for j, p in enumerate(pins):
            _raw(p, KEY_TEXT, 32, f"{where}.tls.pins[{j}]")
    if "rtt_hint_ms" in ep:
        _int(ep["rtt_hint_ms"], f"{where}.rtt_hint_ms", 0)
    return ep


def check_spec(spec: dict, *, deployment_id: str, root_public_hex: str, instance_id: str,
               instance_public: bytes, given_genesis_hex: str | None = None) -> _Checked:
    """Every start check of the module docstring on a spec. Returns what the signed forms are made of.
    ``given_genesis_hex`` is the stored genesis key of a Deployment whose id was given (imported), not derived: the
    spec's genesis key must be that one, and the hash rule does not apply."""
    if set(spec) != SPEC_MEMBERS:
        extra, missing = sorted(set(spec) - SPEC_MEMBERS), sorted(SPEC_MEMBERS - set(spec))
        raise DiscoveryRefused(f"the catalogue file's members are not the spec's (unknown {extra}, missing {missing}); "
                               "contract, form and signature are not written by the operator")
    if not isinstance(spec["deployment_id"], str) or not DEP_TEXT.fullmatch(spec["deployment_id"]):
        raise DiscoveryRefused("deployment_id is not dep_ and 32 lowercase hex digits")
    if spec["deployment_id"] != deployment_id:
        raise DiscoveryRefused("the catalogue's deployment_id is not [deployment].deployment_id")
    genesis = _raw(spec["genesis_key"], KEY_TEXT, 32, "genesis_key")
    root = _raw(spec["root_key"], KEY_TEXT, 32, "root_key")
    if given_genesis_hex is not None:
        if genesis.hex() != given_genesis_hex:
            raise DiscoveryRefused("genesis_key is not the genesis key this Deployment was imported with")
    elif deployment_id_of_genesis(genesis) != spec["deployment_id"]:
        raise DiscoveryRefused("deployment_id is not derived from genesis_key (dep_ and the first 32 hex digits of "
                               "its SHA-256)")
    _verify_chain(genesis, root, spec["root_chain"])
    if root.hex() != root_public_hex:
        raise DiscoveryRefused("root_key is not the public key of [deployment] root_key_file")
    _int(spec["version"], "version", 1)
    issued = _int(spec["issued_at"], "issued_at", 0)
    expires = _int(spec["expires_at"], "expires_at", 1)
    if not issued < expires <= issued + MAX_VALIDITY_S:
        raise DiscoveryRefused("expires_at is not after issued_at and within 30 days of it")
    eps = spec["endpoints"]
    if not isinstance(eps, list) or not 1 <= len(eps) <= MAX_ENDPOINTS:
        raise DiscoveryRefused(f"endpoints holds not 1 to {MAX_ENDPOINTS} entries")
    eps = [_check_endpoint(i, e) for i, e in enumerate(eps)]
    if len({e["id"] for e in eps}) != len(eps):
        raise DiscoveryRefused("endpoints names one id twice")
    revoked = spec["revoked_instances"]
    if not isinstance(revoked, list) or not all(isinstance(r, str) and INSTANCE_TEXT.fullmatch(r) for r in revoked):
        raise DiscoveryRefused("revoked_instances is not a list of instance ids")
    keys: dict[str, str] = {}
    for e in eps:
        if keys.setdefault(e["instance_id"], e["instance_key"]) != e["instance_key"]:
            raise DiscoveryRefused("endpoints lists two keys for one instance_id")
        if e["instance_id"] in revoked:
            raise DiscoveryRefused("endpoints lists an endpoint of a revoked instance")
    if instance_id not in keys:
        raise DiscoveryRefused("no endpoint lists [endpoints] instance_id")
    if _raw(keys[instance_id], KEY_TEXT, 32, "instance_key") != instance_public:
        raise DiscoveryRefused("the public key of [endpoints] instance_key_file is not the instance_key the "
                               "catalogue lists for instance_id")
    if instance_public == root:
        raise DiscoveryRefused("the instance key is the root key")
    doc = {"deployment_id": spec["deployment_id"], "genesis_key": spec["genesis_key"], "root_key": spec["root_key"],
           "root_chain": spec["root_chain"], "version": spec["version"], "issued_at": issued, "expires_at": expires,
           "revoked_instances": list(revoked)}
    return _Checked(genesis, root, eps, doc)


def _public_form(endpoints: list[dict]) -> list[dict]:
    return [e for e in endpoints if is_public_endpoint(e)]


# ---- the served documents ---------------------------------------------------------------------------------------------

class Discovery:
    """The two signed catalogues and the instance key. Built once at start (``load``); ``catalogue`` and ``identity``
    never read a file."""

    __slots__ = ("_instance", "_docs", "_keys", "instance_id", "deployment_id", "version", "hosts", "convergence")

    def __init__(self, checked: _Checked, instance: Ed25519PrivateKey, instance_id: str, root: RootKey) -> None:
        self._instance = instance
        self.instance_id = instance_id
        self.deployment_id = checked.doc["deployment_id"]
        self.version = checked.doc["version"]
        public = _public_form(checked.endpoints)
        if not public:
            raise DiscoveryRefused("the public form would list no endpoint (every endpoint has a pinned key or an "
                                   "address literal)")
        self._docs = {"full": self._sign(root, "full", checked, checked.endpoints),
                      "public": self._sign(root, "public", checked, public)}
        # The hosts this instance serves: the origin host of each of its endpoints (all of the full form).
        self.hosts = frozenset(host_of(e["origin"]) for e in checked.endpoints if e["instance_id"] == instance_id)
        # The instances of the catalogue and their public keys (a started catalogue lists no revoked instance).
        self._keys = {e["instance_id"]: _raw(e["instance_key"], KEY_TEXT, 32, "instance_key") for e in checked.endpoints}
        # Where the federation module will publish the last convergence with a peer (Unix seconds, or None for never).
        # Unset: this core has no such marker, so it is never stale (see the module docstring).
        self.convergence: Callable[[], int | None] | None = None

    @staticmethod
    def _sign(root: RootKey, form: str, checked: _Checked, endpoints: list[dict]) -> dict:
        doc = {"contract": CONTRACT, "form": form, **checked.doc, "endpoints": endpoints}
        return {**doc, "signature": b64u(root.sign_catalogue(jcs(doc)))}

    def catalogue(self, form: str) -> dict:
        """The signed catalogue of ``form`` (``public`` or ``full``): the same document every call."""
        if form not in FORMS:
            raise ValueError("form is public or full")
        return self._docs[form]

    def identity(self, nonce: str, host: str) -> dict | None:
        """One fresh signed identity answer, or None when ``host`` is not one this instance serves (nothing is signed).

        ``authz_age_s`` is 0 and ``id_scope`` is ``instance``: this core has one peer and no ids shared across peers
        (the federation module exposes no convergence time and no id-scope promise yet)."""
        if not NONCE_TEXT.fullmatch(nonce) or not HOST_TEXT.fullmatch(host):
            raise ValueError("nonce or host is outside the request schema")
        if host not in self.hosts:
            return None
        doc = {"contract": CONTRACT, "deployment_id": self.deployment_id, "instance_id": self.instance_id,
               "host": host, "nonce": nonce, "authz_age_s": 0, "id_scope": "instance",
               "catalogue_version": self.version}
        return {**doc, "signature": b64u(self._instance.sign(jcs(doc)))}

    # ---- grants ----

    @property
    def has_peers(self) -> bool:
        return any(i != self.instance_id for i in self._keys)

    def stale(self, now: int) -> bool:
        """``ses-stale``: peers, a convergence source, and no convergence with any peer for more than 3600 seconds."""
        if not self.has_peers or self.convergence is None:
            return False
        at = self.convergence()
        return at is None or now - at > STALE_AFTER_S

    def issue_grant(self, user: str, audience: str, session_exp: int, now: int) -> dict:
        """One signed grant for ``user`` (the caller's account id), good for ``audience`` only, ``GRANT_TTL_S`` seconds.
        ``GrantRefused``: ``authorization_stale`` while stale, ``unknown_audience`` for an instance that is not in the
        catalogue. Nothing is stored: the audience's replay record makes the grant single use."""
        if self.stale(now):
            raise GrantRefused("authorization_stale")
        if not INSTANCE_TEXT.fullmatch(audience) or audience not in self._keys:
            raise GrantRefused("unknown_audience")
        doc = {"iss": self.instance_id, "aud": audience, "user": user, "jti": secrets.token_urlsafe(JTI_BYTES),
               "exp": now + GRANT_TTL_S, "session_exp": session_exp, "deployment_id": self.deployment_id}
        return {**doc, "signature": b64u(self._instance.sign(jcs(doc)))}

    def check_grant(self, grant: dict, now: int) -> None:
        """The checks of ``acceptEndpointGrant`` that need no database, in the contract's order. ``grant`` has the shape
        ``grant_shape`` returns. Raises ``GrantRefused`` with the first that fails."""
        if grant["deployment_id"] != self.deployment_id:
            raise GrantRefused("foreign_deployment")
        key = self._keys.get(grant["iss"])
        if key is None:
            raise GrantRefused("unknown_issuer")
        try:
            sig = _raw(grant["signature"], SIG_TEXT, 64, "signature")
            Ed25519PublicKey.from_public_bytes(key).verify(
                sig, jcs({k: v for k, v in grant.items() if k != "signature"}))
        except (InvalidSignature, DiscoveryRefused, ValueError):
            raise GrantRefused("bad_signature") from None
        if grant["aud"] != self.instance_id:
            raise GrantRefused("wrong_audience")
        exp = grant["exp"]
        if now > exp + GRANT_SKEW_S or exp > now + GRANT_TTL_S + GRANT_SKEW_S or grant["session_exp"] <= now:
            raise GrantRefused("grant_expired")

    def __repr__(self) -> str:
        return f"Discovery(instance_id={self.instance_id!r}, version={self.version})"


def load(cfg: EndpointsConfig, deployment_id: str, root: RootKey, *, given_genesis_hex: str | None = None,
         links: list[dict] | None = None) -> Discovery:
    """The discovery service from ``[endpoints]``, with every start check. ``DiscoveryRefused`` (or ``ConfigError`` from
    the key file's custody checks) refuses the start. ``given_genesis_hex``: see ``check_spec``. ``links``: the
    chain links of the rotations made here (``continued``)."""
    seed = read_seed_file(cfg.instance_key_file, what="endpoints.instance_key_file")
    instance = Ed25519PrivateKey.from_private_bytes(seed)
    spec = continued(read_spec(cfg.catalogue_file), links or [])
    checked = check_spec(spec, deployment_id=deployment_id, root_public_hex=root.public_key, instance_id=cfg.instance_id,
                         instance_public=instance.public_key().public_bytes_raw(),
                         given_genesis_hex=given_genesis_hex)
    return Discovery(checked, instance, cfg.instance_id, root)


__all__ = ["Discovery", "DiscoveryRefused", "GrantRefused", "ConfigError", "grant_shape", "load", "canonical", "jcs",
           "b64u"]
