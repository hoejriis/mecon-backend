"""The key-encryption key (KEK) of ``ic-at-rest`` and ``ic-kek-rotate``, and the wrap of a copy under it.

A KEK is 32 random bytes in its own file, ``kek-<generation>.key`` in the custody directory (``[custody] kek_dir``),
outside the database and any backup of it, in the key-file format of ``keyfile`` (64 lowercase hex characters, mode
0600, owned by the running user, never a link). The generation is the number in the name; it is not secret and the
database names it beside each wrap.

``KekDir.read`` gives the key, or None when its file is missing or refused by the key-file checks: a KEK that cannot be
read is lost, which is a state of custody (``unavailable``), never an error that stops the core (``ic-kek-missing``).

A wrap is ChaCha20-Poly1305 under the KEK with a fresh 12-byte nonce; its associated data names the identity, this
instance and the generation, so a wrap cannot be moved to another identity, peer or generation. ``unwrap`` returns the
secret, or None when the tag does not verify (the wrong KEK, or a changed byte), with no detail.
"""
from __future__ import annotations

import os
import re

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305

from ..config import ConfigError
from ..keyfile import read_seed_file, write_seed_file

FILE = re.compile(r"kek-([1-9][0-9]{0,8})\.key")
WRAP_DOMAIN = b"mecon-identity-custody-wrap/1"


def generation_name(generation: int) -> str:
    """The generation as the contract names it: ``kek-3``."""
    return f"kek-{generation}"


class KekDir:
    def __init__(self, path: str) -> None:
        self.path = path

    def _file(self, generation: int) -> str:
        return os.path.join(self.path, f"{generation_name(generation)}.key")

    def read(self, generation: int) -> bytes | None:
        """The KEK of ``generation``, or None when it is missing or its file fails the key-file checks."""
        try:
            return read_seed_file(self._file(generation), what="custody KEK")
        except (ConfigError, OSError):
            return None

    def create(self, generation: int) -> bytes:
        """A new KEK file for ``generation`` (never replacing a file) and its key. ``FileExistsError`` when anything is
        there already."""
        os.makedirs(self.path, mode=0o700, exist_ok=True)
        key = os.urandom(32)
        write_seed_file(self._file(generation), key)
        return key

    def destroy(self, generation: int) -> None:
        """Remove the file of ``generation``; a missing file is not an error."""
        try:
            os.unlink(self._file(generation))
        except FileNotFoundError:
            pass

    def generations(self) -> list[int]:
        """The generations that have a file here (not whether the file is readable)."""
        try:
            names = os.listdir(self.path)
        except FileNotFoundError:
            return []
        return sorted(int(m.group(1)) for n in names if (m := FILE.fullmatch(n)))


def _aad(identity_id: str, instance_id: str, generation: int) -> bytes:
    return b"\x00".join((WRAP_DOMAIN, identity_id.encode("ascii"), instance_id.encode("ascii"),
                         str(generation).encode("ascii")))


def wrap(kek: bytes, generation: int, identity_id: str, instance_id: str, secret: bytes) -> tuple[bytes, bytes]:
    """``(nonce, ciphertext)`` of ``secret`` under ``kek``."""
    nonce = os.urandom(12)
    return nonce, ChaCha20Poly1305(kek).encrypt(nonce, secret, _aad(identity_id, instance_id, generation))


def unwrap(kek: bytes, generation: int, identity_id: str, instance_id: str, nonce: bytes, wrapped: bytes
           ) -> bytes | None:
    """The secret, or None when ``kek`` does not open this wrap."""
    try:
        return ChaCha20Poly1305(kek).decrypt(nonce, wrapped, _aad(identity_id, instance_id, generation))
    except InvalidTag:
        return None
