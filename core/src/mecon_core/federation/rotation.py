"""Revocation and root rotation (Issue #512, the core's half; join-recovery draft.2: ``jr-authset-sign``,
``jr-authset-join``, ``jr-authset-retire``, ``jr-authset-revoked-limit``, ``jr-dak-rotate``, ``jr-dak-window``,
``jr-device-update``). Internal to the federation module; ``api`` exposes it.

**The next set** (``next_set``): revision = the held revision + 1, the members as given (the manager keys of the full
instances), the newest 16 of the revocation register as ``revoked``, signed by the current root over
``MECON-AUTHSET-v1`` and stored as the held set. A key whose manager id is in the register is never admitted again
(``key_in_use``); a member whose id shares its first 6 bytes with another member's, or a revoked one's, is refused
``manager_id_collision`` (a device refuses such a set and a job names its issuer by those bytes). A member that was
one already keeps its ``admitted_revision`` **and its instance id as the held set lists it**: a Deployment taken over
from another peer (``handover``) has ids that are not the hash of the key, and the devices accept them as they are. The id
derived from the key (``authority.instance_id_of``) is used only for a key that is new to the set, such as this core's own
manager; the collision and revocation checks use these effective ids. For a Deployment made here the two are the same.
Nothing is stored when anything is refused.

**Revoking** (``revoke_manager``): the manager's id and key join the register, whole and in order, and the next set
without it is issued in the same transaction.

**Rotating the root** (``rotate_root``): the OLD root signs the rotation statement, compact JSON in the field order of
AUTHORITY.md section 3.2 (``v``, ``deployment_id``, ``from_epoch``, ``to_epoch``, ``new_public_key``, ``issued_at``)
over ``MECON-DAKROT-v1``, 0x00 and the text, ``to_epoch`` = ``from_epoch`` + 1; the new root is stored at the new
epoch with the statement, and signs the next set at the new epoch. The old root also signs the endpoint catalogue's
chain link to the new one (``cat-chain``), which is stored too (``root_links``): the old root is gone afterwards, and
without its link no client of the Deployment could follow the rotation. All of it is one transaction. The new root's seed
is written to a new file beside the root key file (mode 0600, never shown) before anything is stored, and replaces the
root key file only after the commit: a failure before the commit stores nothing, removes the new file and leaves the
old root current. The old root is not kept anywhere afterwards. Before anything is written, a root key file that
cannot be replaced in place (a mount point, such as a single mounted secret, or a directory the core cannot write) is
refused ``root_file_not_replaceable``. A stop between the commit and the replace leaves the new root in the ``.new``
file while the root key file still holds the old one: the start then refuses ``root_not_held`` and says so
(``pending_root``), and ``finish_rotation`` moves the waiting file into place once it is checked to be the stored root.

**The window** (``statements_from``): the statements a device at an epoch needs, oldest first, at most 8; a device
further behind, ahead of the peer, or whose key the peer's statements do not continue needs the cable
(``device_needs_cable``); a device of another Deployment is ``foreign_deployment``.
"""
from __future__ import annotations

import json
import os
import sqlite3

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from ..db import transaction
from ..config import ConfigError
from ..keyfile import write_seed_file
from . import discovery
from .authority import (HEX64, MAX_REVOKED, MAX_STATEMENTS, AuthorityRefused, HeldSet, Member, RootKey, current_root,
                        deployment_row, firmware_id, held_set, instance_id_of, load_root_key, set_text)

MAX_CHAIN_EPOCH = 16  # a chain holds 16 links, so its epoch moves at most 15 times from 1 (jr-dak-window)
ID_PREFIX_HEX = 12    # 6 bytes: a job names its issuer by them (jr-authset-join)
NEW_ROOT_SUFFIX = ".new"


def rotation_text(fw_deployment_id: str, from_epoch: int, new_public_key: str, issued_at: int) -> str:
    """The rotation statement text (AUTHORITY.md section 3.2): ``to_epoch`` is ``from_epoch`` + 1."""
    return json.dumps({"v": 1, "deployment_id": fw_deployment_id, "from_epoch": from_epoch,
                       "to_epoch": from_epoch + 1, "new_public_key": new_public_key, "issued_at": issued_at},
                      separators=(",", ":"), ensure_ascii=False)


def register(c: sqlite3.Connection) -> list[dict]:
    """The whole revocation register, in the order of revocation."""
    return [{"manager_id": r[0], "public_key": r[1], "revoked_at": r[2], "revoked_revision": r[3]}
            for r in c.execute("SELECT manager_id, public_key, revoked_at, revoked_revision FROM federation_revoked "
                               "ORDER BY position")]


def _members_of(held: HeldSet) -> list[Member]:
    return [Member(m["instance_id"], m["public_key"], m["admitted_revision"])
            for m in json.loads(held.authority_set)["members"]]


def _require_held(c: sqlite3.Connection, signer: RootKey) -> tuple[HeldSet, int]:
    """The held set and the epoch the peer's current root is at; ``signer`` must be that root."""
    if deployment_row(c) is None:
        raise AuthorityRefused("no_deployment")
    root = current_root(c)
    if root is None or root[1] != signer.public_key:
        raise AuthorityRefused("root_not_held", "the key is not the Deployment's current root")
    held = held_set(c)
    if held is None:
        raise AuthorityRefused("no_authority_set", "no authority set is held yet; the first start signs it")
    return held, root[0]


def _effective_ids(held: HeldSet | None, keys: list[str]) -> dict[str, str]:
    """The instance id of each key in ``keys``: the one the held set lists for a member (given by the peer that
    admitted it, and not necessarily derived), else the one derived from the key (a key new to the set)."""
    listed = {m.public_key: m.instance_id for m in _members_of(held)} if held is not None else {}
    return {k: listed.get(k) or instance_id_of(k) for k in keys if isinstance(k, str) and HEX64.fullmatch(k)}


def _check_members(keys: list[str], reg: list[dict], ids: dict[str, str] | None = None) -> None:
    """``ids`` maps each key to its effective id (``_effective_ids``); a key without one has its derived id."""
    for key in keys:
        if not isinstance(key, str) or not HEX64.fullmatch(key):
            raise AuthorityRefused("bad_authority_set", "a member key is 64 lowercase hex digits")
    ids = {k: (ids or {}).get(k) or instance_id_of(k) for k in keys}
    revoked_keys = {r["public_key"] for r in reg}
    revoked_ids = {r["manager_id"] for r in reg}
    for key in keys:
        if key in revoked_keys or ids[key] in revoked_ids:
            raise AuthorityRefused("key_in_use", "a revoked manager key is never admitted again")
    prefixes = {r["manager_id"][:ID_PREFIX_HEX] for r in reg}
    for key in keys:
        prefix = ids[key][:ID_PREFIX_HEX]
        others = {ids[k][:ID_PREFIX_HEX] for k in keys if k != key}
        if prefix in prefixes or prefix in others:
            raise AuthorityRefused("manager_id_collision", "a manager id shares its first 6 bytes with another's")


def _issue(c: sqlite3.Connection, signer: RootKey, epoch: int, keys: list[str], issued_at: int) -> HeldSet:
    """In the caller's transaction: the set after the held one, signed by ``signer`` (the root of ``epoch``, whose
    row is stored) and stored."""
    held = held_set(c)
    assert held is not None
    revision = held.authority_revision + 1
    reg = register(c)
    ids = _effective_ids(held, keys)
    _check_members(keys, reg, ids)
    admitted = {m.public_key: m.admitted_revision for m in _members_of(held)}
    members = [Member(ids[k], k, admitted.get(k, revision)) for k in keys]
    revoked = [r["manager_id"] for r in reg][-MAX_REVOKED:]
    text = set_text(firmware_id(held.deployment_id), epoch, revision, issued_at, members, revoked)
    c.execute("INSERT INTO federation_authority_sets (epoch, revision, set_text, set_sig, signed_at) "
              "VALUES (?, ?, ?, ?, ?)", (epoch, revision, text.encode("utf-8"), signer.sign_set(text), issued_at))
    out = held_set(c)
    assert out is not None
    return out


def next_set(c: sqlite3.Connection, root: RootKey, member_keys: list[str], now: int) -> HeldSet:
    """The next authority set from ``member_keys`` (the manager public keys, 64 hex digits, of the full instances),
    signed by the current ``root`` and stored as the held set, in a write transaction of its own. ``AuthorityRefused``:
    ``manager_id_collision``, ``key_in_use``, ``bad_authority_set`` (the firmware's limits), ``root_not_held``."""
    with transaction(c):
        held, epoch = _require_held(c, root)
        return _issue(c, root, epoch, list(member_keys), now)


def revoke_manager(c: sqlite3.Connection, root: RootKey, manager_id: str, now: int) -> HeldSet:
    """Revoke a member: its id and key join the register and the next set without it is issued, in one transaction.
    ``AuthorityRefused`` ``not_a_member`` for an id the held set does not list, and the refusals of ``next_set``
    (``bad_authority_set`` when no member would be left)."""
    with transaction(c):
        held, epoch = _require_held(c, root)
        members = _members_of(held)
        gone = [m for m in members if m.instance_id == manager_id]
        if not gone:
            raise AuthorityRefused("not_a_member", "the held set does not list that manager id")
        c.execute("INSERT INTO federation_revoked (manager_id, public_key, revoked_at, revoked_revision) "
                  "VALUES (?, ?, ?, ?)", (gone[0].instance_id, gone[0].public_key, now, held.authority_revision + 1))
        return _issue(c, root, epoch, [m.public_key for m in members if m.instance_id != manager_id], now)


def rotate_root(c: sqlite3.Connection, old_root: RootKey, root_key_file: str, now: int, *,
                members: list[str] | None = None, new_seed: bytes | None = None,
                set_time: int | None = None) -> HeldSet:
    """Rotate the root (``jr-dak-rotate``): a new root (``new_seed``, else drawn here), the statement signed by
    ``old_root`` for ``from_epoch`` + 1, the new root stored at the new epoch and the next set (``members`` as given,
    else the held set's) signed by it, issued at ``set_time`` (default ``now``). The new seed goes to
    ``root_key_file`` (replaced after the commit). All or nothing; returns the new held set. ``AuthorityRefused``:
    ``chain_full`` (past 16 epochs), ``key_in_use`` (a root that was one), ``rotation_pending`` (a ``.new`` file is
    already there), ``root_file_not_replaced`` (committed, but the file could not be replaced: the new root is in
    ``<root_key_file>.new``), and the refusals of ``next_set``."""
    pending = root_key_file + NEW_ROOT_SUFFIX
    _require_replaceable(root_key_file)
    seed = new_seed if new_seed is not None else Ed25519PrivateKey.generate().private_bytes_raw()
    new_root = RootKey(seed)
    try:
        write_seed_file(pending, seed)
    except FileExistsError:
        raise AuthorityRefused("rotation_pending", "a new root key file is already waiting beside the root key file") \
            from None
    del seed
    try:
        # one transaction: the statement, the new root, the chain and the set, or nothing
        with transaction(c):
            held, from_epoch = _require_held(c, old_root)
            if from_epoch + 1 > MAX_CHAIN_EPOCH:
                raise AuthorityRefused("chain_full", "the chain holds 16 links")
            if c.execute("SELECT 1 FROM federation_roots WHERE public_key = ?", (new_root.public_key,)).fetchone():
                raise AuthorityRefused("key_in_use", "that key was a root of this Deployment")
            text = rotation_text(held.firmware_deployment_id, from_epoch, new_root.public_key, now)
            c.execute("INSERT INTO federation_roots (epoch, public_key, created_at) VALUES (?, ?, ?)",
                      (from_epoch + 1, new_root.public_key, now))
            c.execute("INSERT INTO federation_root_chain (epoch, old_public_key, new_public_key, statement, "
                      "signature, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                      (from_epoch + 1, old_root.public_key, new_root.public_key, text.encode("utf-8"),
                       old_root.sign_rotation(text), now))
            c.execute("INSERT INTO federation_root_links (epoch, signature) VALUES (?, ?)",
                      (from_epoch + 1, discovery.sign_link(old_root, new_root.public_key)["signature"]))
            keys = [m.public_key for m in _members_of(held)] if members is None else list(members)
            out = _issue(c, new_root, from_epoch + 1, keys, now if set_time is None else set_time)
    except BaseException:
        os.unlink(pending)
        raise
    try:
        _replace_root_file(pending, root_key_file)
    except OSError as e:
        raise AuthorityRefused("root_file_not_replaced", f"the rotation is stored; the new root key is in "
                                                         f"the file named <root_key_file>{NEW_ROOT_SUFFIX}; run "
                                                         f"mecon-core deployment finish-rotation "
                                                         f"({type(e).__name__})") from None
    return out


def _replace_root_file(pending: str, root_key_file: str) -> None:
    os.replace(pending, root_key_file)
    fd = os.open(os.path.dirname(os.path.abspath(root_key_file)), os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _require_replaceable(root_key_file: str) -> None:
    """``root_file_not_replaceable`` unless the root key file can be replaced by a rename in its own directory: not a
    mount point (a mounted single file cannot be renamed over) and in a directory the core can write. The reason never
    carries the path."""
    directory = os.path.dirname(os.path.abspath(root_key_file))
    try:
        mounted = os.path.ismount(root_key_file) or os.stat(root_key_file).st_dev != os.stat(directory).st_dev
    except OSError as e:
        raise AuthorityRefused("root_file_not_replaceable", f"deployment.root_key_file cannot be examined "
                                                            f"({type(e).__name__})") from None
    if mounted:
        raise AuthorityRefused("root_file_not_replaceable", "deployment.root_key_file is a mount point; a rotation "
                                                            "replaces the file, so it must sit in a writable directory")
    if not os.access(directory, os.W_OK | os.X_OK):
        raise AuthorityRefused("root_file_not_replaceable", "the directory of deployment.root_key_file is not "
                                                            "writable by the core")


def pending_root(c: sqlite3.Connection, root_key_file: str) -> str | None:
    """What waits in ``<root_key_file>.new``: None when nothing is there; ``current`` when it holds the Deployment's
    current root (a rotation committed but not moved into place: ``finish_rotation`` completes it); ``not_current``
    when it holds another key (a rotation that never committed: the file holds no stored root and may be removed);
    ``unreadable`` when it fails the key file's custody checks."""
    pending = root_key_file + NEW_ROOT_SUFFIX
    if not os.path.lexists(pending):
        return None
    try:
        key = load_root_key(pending, what=f"deployment.root_key_file{NEW_ROOT_SUFFIX}")
    except ConfigError:
        return "unreadable"
    root = current_root(c)
    return "current" if root is not None and root[1] == key.public_key else "not_current"


def pending_root_hint(state: str | None) -> str:
    """One sentence for a refusal: what the ``.new`` file means (empty when there is none)."""
    return {
        None: "",
        "current": f" A rotation's new root is waiting in deployment.root_key_file{NEW_ROOT_SUFFIX} and is the "
                   f"stored current root: run mecon-core deployment finish-rotation.",
        "not_current": f" deployment.root_key_file{NEW_ROOT_SUFFIX} holds a key that is not the stored root (a "
                       f"rotation that never committed); it is not used and may be removed.",
        "unreadable": f" deployment.root_key_file{NEW_ROOT_SUFFIX} exists but fails the key file checks.",
    }[state]


def finish_rotation(c: sqlite3.Connection, root_key_file: str) -> str:
    """Move ``<root_key_file>.new`` over the root key file, only when it holds the Deployment's current root; returns
    its public key. ``AuthorityRefused``: ``no_rotation_pending`` (no such file), ``pending_root_not_current`` (it
    holds another key, or fails its checks; nothing is moved), ``root_file_not_replaceable``,
    ``root_file_not_replaced``."""
    state = pending_root(c, root_key_file)
    if state is None:
        raise AuthorityRefused("no_rotation_pending", f"no deployment.root_key_file{NEW_ROOT_SUFFIX} is waiting")
    if state != "current":
        raise AuthorityRefused("pending_root_not_current", pending_root_hint(state).strip())
    _require_replaceable(root_key_file)
    pending = root_key_file + NEW_ROOT_SUFFIX
    public_key = load_root_key(pending, what=f"deployment.root_key_file{NEW_ROOT_SUFFIX}").public_key
    try:
        _replace_root_file(pending, root_key_file)
    except OSError as e:
        raise AuthorityRefused("root_file_not_replaced", f"the new root key is still in the file named "
                                                         f"<root_key_file>{NEW_ROOT_SUFFIX} ({type(e).__name__})") \
            from None
    return public_key


def root_links(c: sqlite3.Connection) -> list[dict]:
    """The endpoint catalogue's chain links the rotations here signed, oldest first (``discovery.continued``)."""
    return [discovery.link(r[0], r[1], r[2])
            for r in c.execute("SELECT r.old_public_key, r.new_public_key, l.signature FROM federation_root_links l "
                               "JOIN federation_root_chain r USING (epoch) ORDER BY epoch")]


def statements_from(c: sqlite3.Connection, device_epoch: int, *, device_deployment_id: str | None = None,
                    device_dak: str | None = None) -> list[dict]:
    """The rotation statements a device at ``device_epoch`` needs to reach the peer's epoch, oldest first, each
    ``{"rotation": text, "sig": base64, "from_key": old root public key}`` (``from_key`` is not sent to a device);
    none for a device at the peer's epoch. ``device_deployment_id`` (the firmware form) and ``device_dak`` (what the
    device holds) are checked when given. ``AuthorityRefused``: ``foreign_deployment`` (another Deployment),
    ``device_needs_cable`` (never provisioned, ahead of the peer, more than 8 behind, or its key is not the one the
    statements continue), ``no_authority_set``."""
    dep = deployment_row(c)
    root = current_root(c)
    if dep is None or root is None:
        raise AuthorityRefused("no_deployment")
    if device_deployment_id is not None and device_deployment_id != firmware_id(dep["deployment_id"]):
        raise AuthorityRefused("foreign_deployment")
    epoch, root_key = root
    if not isinstance(device_epoch, int) or isinstance(device_epoch, bool) or device_epoch < 1 \
            or device_epoch > epoch:
        raise AuthorityRefused("device_needs_cable", "the device's epoch is not one this peer's chain has")
    behind = epoch - device_epoch
    if behind > MAX_STATEMENTS:
        raise AuthorityRefused("device_needs_cable", f"{behind} epochs behind, over {MAX_STATEMENTS}")
    rows = c.execute("SELECT epoch, old_public_key, statement, signature FROM federation_root_chain "
                     "WHERE epoch > ? ORDER BY epoch", (device_epoch,)).fetchall()
    if len(rows) != behind:
        raise AuthorityRefused("device_needs_cable", "this peer does not hold the statements from that epoch")
    out = [{"rotation": bytes(r[2]).decode("utf-8"), "sig": r[3], "from_key": r[1]} for r in rows]
    continues = out[0]["from_key"] if out else root_key
    if device_dak is not None and device_dak != continues:
        raise AuthorityRefused("device_needs_cable", "the device's key is not the one the statements continue")
    return out
