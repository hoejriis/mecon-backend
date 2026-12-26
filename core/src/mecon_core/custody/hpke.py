"""The sealing of ``ic-seal`` (contracts/identity-custody/v1): HPKE (RFC 9180) in base mode with DHKEM(X25519,
HKDF-SHA256), HKDF-SHA256 and ChaCha20-Poly1305, built from the primitives of ``cryptography`` (the pinned version has
no HPKE of its own).

``seal`` makes a fresh ephemeral key for each call and gives ``(enc, ciphertext)``; ``open_sealed`` returns the
plaintext or raises ``SealFailed``, which carries no detail (a wrong key, a wrong ``info`` and a changed byte are the
same). The recipient is the X25519 form of an Ed25519 instance key: its public side by the birational map, its private
side the clamped scalar of the seed (``federation.api``'s ``montgomery_u`` and ``x25519_scalar``).
"""
from __future__ import annotations

import hashlib
import hmac

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.hkdf import HKDFExpand

from ..federation import api as federation

SUITE = "hpke-base-x25519-hkdfsha256-chacha20poly1305"
KEM_ID, KDF_ID, AEAD_ID = 0x0020, 0x0001, 0x0003
KEM_SUITE = b"KEM" + KEM_ID.to_bytes(2, "big")
HPKE_SUITE = b"HPKE" + KEM_ID.to_bytes(2, "big") + KDF_ID.to_bytes(2, "big") + AEAD_ID.to_bytes(2, "big")
NK, NN, NH = 32, 12, 32
ZERO_SHARED = bytes(32)
INFO_DOMAIN = b"mecon-identity-custody/1"
IMPORT_INFO_DOMAIN = b"mecon-identity-import/1"


class SealFailed(Exception):
    """The sealed value does not open. No detail: it must not tell a wrong key from a changed byte."""

    def __init__(self) -> None:
        super().__init__("seal_failed")


def info(deployment_id: str, identity_public_key: str, instance_id: str) -> bytes:
    """The ``info`` of a seal: the domain, then the Deployment id, the identity's public key and the recipient's
    instance id, each after a ``|``, as the contract's reference writes it (``mecon-identity-custody/1|<deployment>|
    <public key>|<instance>``); none of the parts can hold a ``|``. So the seal cannot be replayed to another identity,
    peer or Deployment."""
    return b"|".join((INFO_DOMAIN, deployment_id.encode("ascii"), identity_public_key.encode("ascii"),
                      instance_id.encode("ascii")))


def import_info(deployment_id: str, identity_public_key: str) -> bytes:
    """The ``info`` of a seal to an import key: the import domain, the Deployment id and the identity's public key, each
    after a ``|``, built as ``info`` builds the custody form. So a sealed secret cannot be replayed to another identity
    or Deployment."""
    return b"|".join((IMPORT_INFO_DOMAIN, deployment_id.encode("ascii"), identity_public_key.encode("ascii")))


def _extract(salt: bytes, ikm: bytes) -> bytes:
    return hmac.new(salt or bytes(NH), ikm, hashlib.sha256).digest()


def _expand(prk: bytes, info_: bytes, length: int) -> bytes:
    return HKDFExpand(algorithm=hashes.SHA256(), length=length, info=info_).derive(prk)


def _labeled_extract(suite: bytes, salt: bytes, label: bytes, ikm: bytes) -> bytes:
    return _extract(salt, b"HPKE-v1" + suite + label + ikm)


def _labeled_expand(suite: bytes, prk: bytes, label: bytes, info_: bytes, length: int) -> bytes:
    return _expand(prk, length.to_bytes(2, "big") + b"HPKE-v1" + suite + label + info_, length)


def _shared_secret(dh: bytes, enc: bytes, recipient_public: bytes) -> bytes:
    if dh == ZERO_SHARED:
        raise SealFailed()
    prk = _labeled_extract(KEM_SUITE, b"", b"eae_prk", dh)
    return _labeled_expand(KEM_SUITE, prk, b"shared_secret", enc + recipient_public, NH)


def _key_and_nonce(shared_secret: bytes, info_: bytes) -> tuple[bytes, bytes]:
    psk_id_hash = _labeled_extract(HPKE_SUITE, b"", b"psk_id_hash", b"")
    info_hash = _labeled_extract(HPKE_SUITE, b"", b"info_hash", info_)
    context = b"\x00" + psk_id_hash + info_hash  # mode 0: base
    secret = _labeled_extract(HPKE_SUITE, shared_secret, b"secret", b"")
    return (_labeled_expand(HPKE_SUITE, secret, b"key", context, NK),
            _labeled_expand(HPKE_SUITE, secret, b"base_nonce", context, NN))


def recipient_public(instance_public_key: bytes) -> bytes:
    """The X25519 public key of an Ed25519 instance public key. ``ValueError`` for what is not a usable point."""
    return federation.montgomery_u(instance_public_key)


def seal(recipient_x25519_public: bytes, info_: bytes, plaintext: bytes, *, ephemeral: X25519PrivateKey | None = None,
         aad: bytes = b"") -> tuple[bytes, bytes]:
    """``(enc, ciphertext)``: ``plaintext`` sealed to the X25519 key. ``ephemeral`` is for tests only; the contract's
    seal has no ``aad`` (the first message of a context, sequence number 0)."""
    eph = ephemeral or X25519PrivateKey.generate()
    enc = eph.public_key().public_bytes_raw()
    try:
        dh = eph.exchange(X25519PublicKey.from_public_bytes(recipient_x25519_public))
    except ValueError:
        raise SealFailed() from None
    key, nonce = _key_and_nonce(_shared_secret(dh, enc, recipient_x25519_public), info_)
    return enc, ChaCha20Poly1305(key).encrypt(nonce, plaintext, aad)


def open_x25519(private_key: bytes, enc: bytes, ciphertext: bytes, info_: bytes, aad: bytes = b"") -> bytes:
    """The plaintext of a seal made to the X25519 private key (32 bytes), or ``SealFailed``."""
    try:
        private = X25519PrivateKey.from_private_bytes(private_key)
        public = private.public_key().public_bytes_raw()
        dh = private.exchange(X25519PublicKey.from_public_bytes(enc))
        key, nonce = _key_and_nonce(_shared_secret(dh, enc, public), info_)
        return ChaCha20Poly1305(key).decrypt(nonce, ciphertext, aad)
    except (InvalidTag, ValueError):
        raise SealFailed() from None


def open_sealed(instance_seed: bytes, enc: bytes, ciphertext: bytes, info_: bytes) -> bytes:
    """The plaintext of a seal made to the X25519 form of the instance key whose seed this is, or ``SealFailed``."""
    return open_x25519(federation.x25519_scalar(instance_seed), enc, ciphertext, info_)
