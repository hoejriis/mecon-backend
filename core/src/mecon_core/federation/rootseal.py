"""The root key sealed to the recovery key for a backup: ``mecon-jr-root-seal-v1`` (the join-recovery contract,
draft.2, ``jr-backup-root-seal``). Internal to the federation module.

- **The recipient** is the recovery key's X25519 form. Its public side is the Montgomery u of the genesis Ed25519
  public key by the birational map of RFC 7748 (u = (1 + y) / (1 - y) mod p, the map libsodium's
  ``crypto_sign_ed25519_pk_to_curve25519`` computes), done here with Python integers: ``cryptography`` has no such
  conversion. A key that is not a point of the curve, or whose u is 0 (y = 1, the identity), is refused. Its private
  side is the clamped scalar Ed25519 derives from the genesis seed: the first 32 bytes of SHA-512 of the seed.
- **The seal**: a fresh X25519 key pair for each seal; an all-zero shared secret is refused; HKDF-SHA256 makes a
  32-byte key with salt = the ephemeral then the recipient X25519 public keys, and info = ``MECON-JR-ROOTSEAL-v1``,
  0x00, the 16-byte Deployment id and the 4-byte big-endian epoch; ChaCha20-Poly1305 with a zero nonce (the key is
  used once) seals the root's 32-byte seed, with the info and the root's 32-byte public key as associated data.
- **The envelope**, as the contract's reference has it: ``scheme``, ``deployment_id`` (``dep_`` form),
  ``authority_epoch``, ``root_key``, ``ephemeral_key`` and ``ciphertext`` (seed and tag), keys and ciphertext in
  unpadded base64url.

``open_sealed`` gives back the root seed only when the seal opens with the genesis seed and the seed's public key is
the envelope's ``root_key``; anything else is ``SealInvalid`` (``sealed_root_invalid``), with no detail.
"""
from __future__ import annotations

import hashlib
import re

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from .recovery import b64u, unb64u

SCHEME = "mecon-jr-root-seal-v1"
DOMAIN = b"MECON-JR-ROOTSEAL-v1"
ZERO_NONCE = bytes(12)
ZERO_SHARED = bytes(32)
P = 2 ** 255 - 19
D = (-121665 * pow(121666, P - 2, P)) % P
DEP_ID = re.compile(r"dep_[0-9a-f]{32}")


class SealInvalid(Exception):
    code = "sealed_root_invalid"

    def __init__(self) -> None:
        super().__init__(self.code)


def montgomery_u(ed25519_public: bytes) -> bytes:
    """The X25519 public key (Montgomery u, 32 bytes little-endian) of an Ed25519 public key (RFC 7748, section 4.1:
    u = (1 + y) / (1 - y)). ``ValueError`` for an encoding that is not a point of the curve, or for y = 1."""
    if not isinstance(ed25519_public, bytes) or len(ed25519_public) != 32:
        raise ValueError("an Ed25519 public key is 32 bytes")
    n = int.from_bytes(ed25519_public, "little")
    y, sign = n & ((1 << 255) - 1), n >> 255
    if y >= P:
        raise ValueError("not a canonical point encoding")
    # the point decompresses only when x^2 = (y^2 - 1) / (d y^2 + 1) has a root (RFC 8032, section 5.1.3)
    yy = y * y % P
    x2 = (yy - 1) * pow(D * yy + 1, P - 2, P) % P
    if x2 != 0 and pow(x2, (P - 1) // 2, P) != 1:
        raise ValueError("not a point of the curve")
    if x2 == 0 and sign:
        raise ValueError("not a canonical point encoding")
    if y == 1:
        raise ValueError("the identity has no X25519 form")
    u = (1 + y) * pow((1 - y) % P, P - 2, P) % P
    return u.to_bytes(32, "little")


def x25519_scalar(ed25519_seed: bytes) -> bytes:
    """The clamped scalar Ed25519 derives from a seed (RFC 8032, section 5.1.5): the X25519 private key of its
    birational public key."""
    h = bytearray(hashlib.sha512(ed25519_seed).digest()[:32])
    h[0] &= 248
    h[31] &= 127
    h[31] |= 64
    return bytes(h)


def checked_shared(shared: bytes) -> bytes:
    """The shared secret, refused (``ValueError``) when it is all zero: the peer's key had small order."""
    if shared == ZERO_SHARED:
        raise ValueError("an all-zero shared secret")
    return shared


def _exchange(private: X25519PrivateKey, public: bytes) -> bytes:
    try:
        shared = private.exchange(X25519PublicKey.from_public_bytes(public))
    except ValueError:  # the library refuses an all-zero result as well
        shared = ZERO_SHARED
    return checked_shared(shared)


def context(deployment_id: str, epoch: int) -> bytes:
    """The HKDF info: the domain, 0x00, the 16-byte Deployment id and the 4-byte big-endian epoch."""
    if not isinstance(deployment_id, str) or not DEP_ID.fullmatch(deployment_id):
        raise ValueError("a Deployment id is dep_ and 32 lowercase hex digits")
    if isinstance(epoch, bool) or not isinstance(epoch, int) or not 1 <= epoch <= 2 ** 31:
        raise ValueError("an epoch is 1 to 2^31")
    return DOMAIN + b"\x00" + bytes.fromhex(deployment_id[4:]) + epoch.to_bytes(4, "big")


def aad(deployment_id: str, epoch: int, root_public: bytes) -> bytes:
    """The associated data: the HKDF info, then the root's 32-byte public key."""
    return context(deployment_id, epoch) + root_public


def _key(shared: bytes, ephemeral: bytes, recipient: bytes, deployment_id: str, epoch: int) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=ephemeral + recipient,
                info=context(deployment_id, epoch)).derive(shared)


def seal(root_seed: bytes, genesis_public: bytes, deployment_id: str, epoch: int) -> dict:
    """The envelope sealing ``root_seed`` to the X25519 form of ``genesis_public``."""
    if len(root_seed) != 32:
        raise ValueError("an Ed25519 seed is 32 bytes")
    recipient = montgomery_u(genesis_public)
    root_public = Ed25519PrivateKey.from_private_bytes(root_seed).public_key().public_bytes_raw()
    eph = X25519PrivateKey.generate()
    eph_public = eph.public_key().public_bytes_raw()
    key = _key(_exchange(eph, recipient), eph_public, recipient, deployment_id, epoch)
    ct = ChaCha20Poly1305(key).encrypt(ZERO_NONCE, root_seed, aad(deployment_id, epoch, root_public))
    return {"scheme": SCHEME, "deployment_id": deployment_id, "authority_epoch": epoch, "root_key": b64u(root_public),
            "ephemeral_key": b64u(eph_public), "ciphertext": b64u(ct)}


def open_sealed(env: object, genesis_seed: bytes) -> bytes:
    """The root seed of a sealed envelope, opened with the genesis seed; ``SealInvalid`` for anything else."""
    try:
        if not isinstance(env, dict) or env.get("scheme") != SCHEME:
            raise ValueError("not a root seal")
        own = X25519PrivateKey.from_private_bytes(x25519_scalar(genesis_seed))
        recipient = own.public_key().public_bytes_raw()
        eph_public, root_public = unb64u(env["ephemeral_key"]), unb64u(env["root_key"])
        if len(eph_public) != 32 or len(root_public) != 32:
            raise ValueError("a key is 32 bytes")
        dep, epoch = env["deployment_id"], env["authority_epoch"]
        key = _key(_exchange(own, eph_public), eph_public, recipient, dep, epoch)
        seed = ChaCha20Poly1305(key).decrypt(ZERO_NONCE, unb64u(env["ciphertext"]), aad(dep, epoch, root_public))
        if Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw() != root_public:
            raise ValueError("the seed is not the root it names")
        return seed
    except Exception:  # noqa: BLE001 - every failure is the same refusal, with nothing of the input in it
        raise SealInvalid() from None
