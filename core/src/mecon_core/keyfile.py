"""The custody of an Ed25519 seed in a key file: the manager key of ``[signer]`` (``jobs.signer``) and the Deployment's
root key of ``[deployment]`` (``federation.authority``) are kept the same way.

A key file holds the 32-byte seed as 64 lowercase hex characters and at most one trailing newline. ``read_seed_file``
refuses it (``ConfigError``, naming the config key it was given as ``what``, never the path or the content) unless it
is a regular file, not a symbolic link (checked before the open, and refused again by ``O_NOFOLLOW`` if one is swapped
in), owned by the running user, with no permission bit outside 0600. ``write_seed_file`` creates a new file with mode
0600 and never replaces an existing one (``FileExistsError``), a symbolic link included.

Neither function logs, and neither puts the seed in an exception.
"""
from __future__ import annotations

import errno
import os
import re
import stat

from .config import ConfigError

KEY_FILE_TEXT = re.compile(rb"([0-9a-f]{64})\n?")


def read_seed_file(path: str, *, what: str, uid: int | None = None, holds: str = "an Ed25519 seed") -> bytes:
    """The 32-byte seed from its key file, or ``ConfigError`` naming ``what``. ``uid`` is the owner it must have (the
    running user by default). ``holds`` is what the 32 bytes are, for the error of a file with something else."""
    if not path:
        raise ConfigError(f"{what} is not set")
    uid = os.geteuid() if uid is None else uid
    try:
        if stat.S_ISLNK(os.lstat(path).st_mode):
            raise ConfigError(f"{what}: a symbolic link (the key file must be the file itself)")
        # O_NOFOLLOW: a link swapped in after the lstat is refused too; O_NONBLOCK: a FIFO does not hang the start
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0))
    except FileNotFoundError:
        raise ConfigError(f"{what}: no such file") from None
    except PermissionError:
        raise ConfigError(f"{what}: the file cannot be read") from None
    except OSError as e:
        if e.errno == errno.ELOOP:
            raise ConfigError(f"{what}: a symbolic link (the key file must be the file itself)") from None
        raise ConfigError(f"{what}: the file cannot be opened ({type(e).__name__})") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ConfigError(f"{what}: not a regular file")
        if st.st_uid != uid:
            raise ConfigError(f"{what}: the file is not owned by the user the core runs as")
        if st.st_mode & 0o177:
            raise ConfigError(f"{what}: the file's mode is wider than 0600")
        data = os.read(fd, 66)
    finally:
        os.close(fd)
    m = KEY_FILE_TEXT.fullmatch(data)
    if m is None:
        raise ConfigError(f"{what}: the file does not hold {holds} as 64 lowercase hex characters")
    return bytes.fromhex(m.group(1).decode("ascii"))


def write_seed_file(path: str, seed: bytes) -> None:
    """A new key file holding ``seed``, mode 0600, synced. ``FileExistsError`` when anything is at ``path``."""
    if not isinstance(seed, bytes) or len(seed) != 32:
        raise ValueError("an Ed25519 seed is 32 bytes")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0), 0o600)
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, seed.hex().encode("ascii") + b"\n")
        os.fsync(fd)
    finally:
        os.close(fd)
