"""The device-request signer: the ``Signer`` port with a real Ed25519 manager key (the firmware's authority contract,
``docs/contract/AUTHORITY.md`` in hoejriis/mecon-firmware, sections 2, 3.3, 7 and 8). Internal to the jobs module.

**What is signed.** One v1.0 device-interface request as the exact ``body`` text of a wrapper:

    {"mecon_auth":1,"issuer":"<instance_id>","sig":"<88 base64 characters>","body":"<the body text>"}

The body is ``v`` (1), ``id`` (the request id), ``op`` and ``args`` (the command), then the bound fields in this order:
``issuer`` (this manager's ``instance_id``, derived from its key), ``deployment_id``, ``authority_revision``, ``issued_at`` (this manager's
clock, informational), ``target_public_key`` (the device's node key, as its enrolment stored it) and ``job_id``, and
``channel_nonce`` last, on a sensitive operation only. The text is compact JSON (no spaces), UTF-8, non-ASCII left as
is. The signature is Ed25519 over ``MECON-DEVMSG-v1`` 0x00 ``iface`` 0x00 and the body's bytes; nothing is
canonicalised, and the device verifies exactly these bytes. The public vector ``iface_request`` of the firmware is
reproduced byte for byte (``tests/test_jobs_signer.py``).

**What is refused** (``SignerRefused``, with a ``reason``; nothing is signed and nothing is truncated):
- ``unknown_device``: no node key is held for the device (not enrolled, or not known), so there is nothing to bind the
  request to. It is never signed with an empty or another device's key.
- ``job_id_required``: an operation that is not one of the firmware's plain reads (section 7.1) and has no job number.
- ``job_id_out_of_range``: a job number that is not 1 to 4294967294 (0 and 4294967295 are never valid, section 8).
- ``no_channel_nonce``: a sensitive operation (section 7.1) with no nonce source wired, or none for the device's link
  now. This core has no nonce source yet, so it signs no sensitive operation.
- ``too_large``: a wrapper over the 1,551 bytes a request over a broker may have (the firmware's MQTT page).
- ``invalid_request``: a request id or command that is not a string and an object with a string ``op`` and an
  object ``args``.

**The key.** A ``ManagerKey`` holds the Ed25519 private key object and its public key. Neither it nor the signer
shows the key anywhere: ``repr`` and ``str`` name the public key and the instance id only, a refusal's text names only
the reason and the device id, and nothing here logs. The key file (``load_manager_key``) holds the 32-byte seed as 64
lowercase hex characters and one optional trailing newline; it is refused unless it is a regular file (not a symbolic
link) owned by the running user with no permission bits outside 0600. ``instance_id`` is the first 16 bytes of the
SHA-256 of the public key's 32 raw bytes, as 32 lowercase hex digits (the join-recovery contract).
``generate_key_file`` writes a new one with mode 0600 and refuses to replace an existing file.
"""
from __future__ import annotations

import base64
import errno
import json
import os
import re
import hashlib
import stat
from collections.abc import Callable, Iterable

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from ..config import ConfigError
from .ports import Clock, wall_clock

DOMAIN = b"MECON-DEVMSG-v1"
SUFFIX = b"iface"
BROKER_REQUEST_BOUND = 1551  # bytes of one request over a broker (the firmware's docs/MQTT.md)
JOB_ID_MIN, JOB_ID_MAX = 1, 4294967294  # 0 and 4294967295 are never valid (AUTHORITY.md section 8)
# AUTHORITY.md section 7.1. A plain read needs no job_id; config.get and sub.start/sub.stop are plain only for some
# arguments the core cannot tell apart, so they always carry one (a job_id the device does not need is harmless).
PLAIN_READS = frozenset(("hello", "status.get", "config.schema", "deployment.get", "identity.get",
                         "identity.rotation", "clock.get", "job.get", "job.list", "region.list"))
SENSITIVE_OPS = frozenset(("identity.key.export", "ble.pin.get", "deployment.set_unlock", "deployment.continuity.put",
                           "identity.rotate", "identity.delegate.put"))
PRIVATE_STREAMS = frozenset(("screen", "location", "logs", "inventory", "rf"))
HEX32 = re.compile(r"[0-9a-f]{32}")
HEX64 = re.compile(r"[0-9a-f]{64}")
KEY_FILE_TEXT = re.compile(rb"([0-9a-f]{64})\n?")
GENERATE_TRIES = 16
INSTANCE_PREFIX_HEX = 12  # a job's identity names its issuer by the first 6 bytes of its instance_id (section 3.1)


class KeyGenerationFailed(Exception):
    """``generate_key_file`` found no key whose instance id avoids the given ones."""


class SignerRefused(Exception):
    """A request this signer will not sign. ``reason`` is one of the codes in the module's docstring."""

    def __init__(self, reason: str, device: str, detail: str = "") -> None:
        self.reason, self.device = reason, device
        super().__init__(f"request for device {device} not signed: {reason}" + (f" ({detail})" if detail else ""))


def sensitive(op: str, args: dict) -> bool:
    """Whether the operation needs the link's ``channel_nonce`` (section 7.1)."""
    return op in SENSITIVE_OPS or (op == "sub.start" and args.get("stream") in PRIVATE_STREAMS)


def signed_message(body: str) -> bytes:
    """The bytes the manager signs: the domain, 0x00, the suffix, 0x00, then the body text."""
    return DOMAIN + b"\x00" + SUFFIX + b"\x00" + body.encode("utf-8")


def _compact(v: object) -> str:
    return json.dumps(v, separators=(",", ":"), ensure_ascii=False)


class ManagerKey:
    """This manager's Ed25519 key. The private half never leaves the object: no accessor, no ``repr``, no pickling."""

    __slots__ = ("_key", "public_key", "instance_id")

    def __init__(self, seed: bytes) -> None:
        if not isinstance(seed, bytes) or len(seed) != 32:
            raise ValueError("an Ed25519 seed is 32 bytes")
        self._key = Ed25519PrivateKey.from_private_bytes(seed)
        raw = self._key.public_key().public_bytes_raw()
        self.public_key = raw.hex()
        # the join-recovery contract's rule jr-dak-mapping: the first 16 bytes of the SHA-256 of the 32 raw public-key
        # bytes, as 32 lowercase hex digits
        self.instance_id = hashlib.sha256(raw).digest()[:16].hex()

    def sign(self, message: bytes) -> bytes:
        return self._key.sign(message)

    def __repr__(self) -> str:
        return f"ManagerKey(instance_id={self.instance_id}, public_key={self.public_key})"

    __str__ = __repr__

    def __reduce__(self):
        raise TypeError("a manager key is not copied or pickled")


def load_manager_key(path: str, *, what: str = "signer.manager_key_file", uid: int | None = None) -> ManagerKey:
    """The manager key from its file. Refused (``ConfigError``, naming ``what``, never the path or the content) unless
    the file is a regular file, not a symbolic link, owned by ``uid`` (the running user by default), with no
    permission bit outside 0600, holding 64 lowercase hex characters and at most one trailing newline."""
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
        raise ConfigError(f"{what}: the file does not hold an Ed25519 seed as 64 lowercase hex characters")
    return ManagerKey(bytes.fromhex(m.group(1).decode("ascii")))


def generate_key_file(path: str, avoid: Iterable[str] = (), tries: int = GENERATE_TRIES) -> ManagerKey:
    """A new manager key in a new file, mode 0600. Refuses (``FileExistsError``) to replace any existing file.

    The instance id is derived from the key, so a new key is drawn until its id's first 6 bytes differ from those of
    every id in ``avoid`` (section 3.1: no two members may share them); after ``tries`` draws that all collide it
    raises ``KeyGenerationFailed``. The file is written once, after the key has passed."""
    taken = {a.lower()[:INSTANCE_PREFIX_HEX] for a in avoid}
    for _ in range(tries):
        seed = Ed25519PrivateKey.generate().private_bytes_raw()
        key = ManagerKey(seed)
        if key.instance_id[:INSTANCE_PREFIX_HEX] not in taken:
            break
    else:
        raise KeyGenerationFailed(f"no key whose instance id avoids the given ids in {tries} tries")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0), 0o600)
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, seed.hex().encode("ascii") + b"\n")
        os.fsync(fd)
    finally:
        os.close(fd)
    return key


class DeviceSigner:
    """The ``Signer`` port: one request, signed with this manager's key for one device.

    ``node_key(device)`` gives the device's enrolled node key (64 lowercase hex) or None. ``channel_nonce(device)``,
    when given, is the nonce the device issued for its current link, or None; without it every sensitive operation is
    refused. ``bound`` is the largest wrapper in bytes (a request over a broker by default).

    The issuer is the key's own ``instance_id``. ``_issuer_for_vector`` is for the test that reproduces the firmware's
    public vector, whose issuer is not derived from its key; nothing else passes it."""

    def __init__(self, key: ManagerKey, *, deployment_id: str, authority_revision: int,
                 node_key: Callable[[str], str | None], clock: Clock = wall_clock,
                 channel_nonce: Callable[[str], str | None] | None = None,
                 bound: int = BROKER_REQUEST_BOUND, _issuer_for_vector: str | None = None) -> None:
        if not isinstance(key, ManagerKey):
            raise TypeError("key is a ManagerKey")
        instance_id = key.instance_id if _issuer_for_vector is None else _issuer_for_vector
        if not HEX32.fullmatch(instance_id):
            raise ValueError("the issuer is 32 lowercase hex characters")
        if not isinstance(deployment_id, str) or not HEX32.fullmatch(deployment_id):
            raise ValueError("deployment_id is 32 lowercase hex characters")
        if isinstance(authority_revision, bool) or not isinstance(authority_revision, int) or authority_revision < 1:
            raise ValueError("authority_revision is a positive integer")
        self._key = key
        self.instance_id, self.deployment_id, self.authority_revision = instance_id, deployment_id, authority_revision
        self.node_key, self.clock, self.channel_nonce, self.bound = node_key, clock, channel_nonce, bound

    @property
    def public_key(self) -> str:
        return self._key.public_key

    def __repr__(self) -> str:
        return f"DeviceSigner(instance_id={self.instance_id}, public_key={self._key.public_key})"

    __str__ = __repr__

    def __reduce__(self):
        raise TypeError("a signer holds a manager key and is not copied or pickled")

    def body(self, device: str, request_id: str, job_number: int | None, command: dict) -> str:
        """The body text for the request (section 3.3), or ``SignerRefused``."""
        if not isinstance(request_id, str) or not request_id or not isinstance(command, dict) \
                or not isinstance(command.get("op"), str) or not isinstance(command.get("args", {}), dict):
            raise SignerRefused("invalid_request", device)
        op, args = command["op"], command.get("args", {})
        target = self.node_key(device)
        if not isinstance(target, str) or not HEX64.fullmatch(target):
            raise SignerRefused("unknown_device", device)
        is_sensitive = sensitive(op, args)
        if job_number is None:
            if op not in PLAIN_READS and not (op == "sub.start" and is_sensitive):
                raise SignerRefused("job_id_required", device)
        elif isinstance(job_number, bool) or not isinstance(job_number, int) \
                or not JOB_ID_MIN <= job_number <= JOB_ID_MAX:
            raise SignerRefused("job_id_out_of_range", device)
        nonce = None
        if is_sensitive:
            nonce = None if self.channel_nonce is None else self.channel_nonce(device)
            if not isinstance(nonce, str) or not nonce:
                raise SignerRefused("no_channel_nonce", device)
        body: dict = {"v": 1, "id": request_id, "op": op, "args": args, "issuer": self.instance_id,
                      "deployment_id": self.deployment_id, "authority_revision": self.authority_revision,
                      "issued_at": int(self.clock()), "target_public_key": target}
        if job_number is not None:
            body["job_id"] = job_number
        if nonce is not None:
            body["channel_nonce"] = nonce
        return _compact(body)

    def wrap(self, body: str) -> str:
        """The wrapper around a body text, signed now."""
        sig = base64.b64encode(self._key.sign(signed_message(body))).decode("ascii")
        return _compact({"mecon_auth": 1, "issuer": self.instance_id, "sig": sig, "body": body})

    def sign(self, device: str, request_id: str, job_number: int | None, command: dict) -> str:
        wire = self.wrap(self.body(device, request_id, job_number, command))
        size = len(wire.encode("utf-8"))
        if size > self.bound:
            raise SignerRefused("too_large", device, f"{size} bytes signed, over the {self.bound} bytes a request "
                                                     f"over a broker may have; never truncated")
        return wire
