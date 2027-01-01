"""MeshCore's peer encryption with an identity's expanded key, as the firmware's ``Utils`` and ``ed25519_key_exchange``
do it: the shared secret is X25519 of the identity's clamped scalar and the peer's Ed25519 key in Montgomery form; a
payload is AES-128-ECB under the secret's first 16 bytes, zero-padded to whole blocks, behind the first 2 bytes of the
HMAC-SHA256 of the ciphertext under the whole 32-byte secret. Internal to the module: the shared secret is key
material and never leaves it.
"""
from __future__ import annotations

import hashlib
import hmac

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from ..federation import api as federation

BLOCK = 16
MAC_BYTES = 2


def _secret(plaintext: bytes, peer_public_key: bytes) -> bytes:
    """``ValueError`` for a peer key that is not a usable point (an all-zero shared secret included)."""
    peer = X25519PublicKey.from_public_bytes(federation.montgomery_u(peer_public_key))
    return X25519PrivateKey.from_private_bytes(plaintext[:32]).exchange(peer)


def _mac(secret: bytes, ciphertext: bytes) -> bytes:
    return hmac.new(secret, ciphertext, hashlib.sha256).digest()[:MAC_BYTES]


def encrypt_then_mac(plaintext: bytes, peer_public_key: bytes, data: bytes) -> bytes:
    """``MAC || ciphertext`` of ``data`` for the peer. ``ValueError`` for empty data or an unusable peer key."""
    if not data:
        raise ValueError("nothing to encrypt")
    secret = _secret(plaintext, peer_public_key)
    enc = Cipher(algorithms.AES(secret[:BLOCK]), modes.ECB()).encryptor()
    ciphertext = enc.update(data + bytes(-len(data) % BLOCK)) + enc.finalize()
    return _mac(secret, ciphertext) + ciphertext


def mac_then_decrypt(plaintext: bytes, peer_public_key: bytes, sealed: bytes) -> bytes | None:
    """The data of ``MAC || ciphertext`` from the peer, still zero-padded, or None: not whole blocks, a peer key that is
    not usable, or a MAC that does not verify."""
    mac, ciphertext = sealed[:MAC_BYTES], sealed[MAC_BYTES:]
    if not ciphertext or len(ciphertext) % BLOCK:
        return None
    try:
        secret = _secret(plaintext, peer_public_key)
    except ValueError:
        return None
    if not hmac.compare_digest(_mac(secret, ciphertext), mac):
        return None
    dec = Cipher(algorithms.AES(secret[:BLOCK]), modes.ECB()).decryptor()
    return dec.update(ciphertext) + dec.finalize()
