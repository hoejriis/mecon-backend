"""The federation module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (the Deployment, its roots and the authority sets it signed).
- This peer as its Deployment's authority (Issue #520; ``authority``): ``create_deployment`` (the operator command
  ``deployment create``), ``RootKey`` and ``load_root_key`` (the root key file's custody checks), ``ensure_first_set``
  (the start's checks and the first signed set), ``held_set`` (the set as held, byte for byte),
  ``provisioning_record`` (``devices.api.Enrolments``' Deployment record), ``authority_update_request`` (the plain
  ``deployment.authority_update`` request), and ``set_text``, ``Member``, ``authset_message`` and ``verify_set``.
- Endpoint discovery (Issue #177; ``discovery``): ``load_discovery`` (the start's checks and the two signed catalogue
  forms), ``Discovery`` (``catalogue`` and ``identity``, the host allowlist), ``DiscoveryRefused`` and
  ``discovery_routes`` (the reader-core operations ``endpointCatalogue`` and ``endpointIdentity``), and the grants of
  draft 18: ``Discovery.issue_grant`` and ``check_grant`` (the framework's ``endpoint_exchange`` routes call them),
  ``GrantRefused``, ``grant_shape`` and the limits ``GRANT_TTL_S``, ``GRANT_SKEW_S`` and ``EXCHANGED_MAX_S``.
- Revocation and rotation (Issue #512; ``rotation``): ``next_set`` (the next signed set from a member list and the
  revocation register), ``revoke_manager``, ``rotate_root`` (the old root's ``MECON-DAKROT-v1`` statement, the new root
  at the next epoch), ``statements_from`` (the window a device at an epoch needs), ``revocation_register``,
  ``rotation_text`` and ``verify_rotation``; after a stop between a rotation's commit and its file replace,
  ``pending_root`` and ``pending_root_hint`` (what the waiting ``.new`` file holds, for the start's refusal) and
  ``finish_rotation`` (moves it into place only when it is the stored current root).
- Taking over a running Deployment (Issue #17; ``handover``): ``new_root_file`` (a new root key file, its public key
  only), ``parse_bundle`` and ``import_handover`` (the old peer's chain, authority set and handover statement, verified
  as received and stored in one transaction).
- The backup's sealed root (``rootseal``) and the recovery file (``recovery``): ``sealed_root`` for a backup and
  ``open_sealed_root`` for the operator's check of one.
"""
from __future__ import annotations

import json
import os
import sqlite3

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from ..migrations import ModuleSpec
from .authority import (AuthorityRefused, HeldSet, Member, RootKey, authority_update_request, authset_message,
                        current_root, deployment_row, ensure_first_set, firmware_id, held_set, instance_id_of,
                        load_root_key, provisioning_record, record_deployment, set_text, verify_rotation,
                        verify_set)
from .discovery import (EXCHANGED_MAX_S, GRANT_SKEW_S, GRANT_TTL_S, INSTANCE_TEXT, Discovery, DiscoveryRefused,
                        GrantRefused, grant_shape)
from .discovery import load as load_discovery
from .discovery_http import routes as discovery_routes
from .handover import MAX_BUNDLE_BYTES, bundle_sha256, import_handover, new_root_file, parse_bundle
from .migrations import STEPS
from .rotation import (MAX_CHAIN_EPOCH, finish_rotation, next_set, pending_root, pending_root_hint,
                       register as revocation_register, revoke_manager, root_links, rotate_root,
                       rotation_text, statements_from)
from .recovery import RecoveryRefused, check_passphrase, deployment_id_of, open_recovery_file, wrap, \
    write_recovery_file
from .rootseal import SealInvalid, montgomery_u, open_sealed, x25519_scalar
from ..keyfile import write_seed_file

MODULE = ModuleSpec("federation", STEPS)
SEALED_ROOT_FILE = "root-seal.json"


def create_deployment(root_key_file: str, recovery_file: str, passphrase: str, record, *,
                      kdf: dict | None = None) -> dict:
    """A new Deployment (``jr-recovery-key``, ``jr-dak-mapping``): a genesis and a root key are drawn, the Deployment
    id is the hash of the genesis public key, the recovery file (the genesis seed wrapped by ``passphrase``) and the
    root key file (mode 0600) are created, neither replacing anything, and ``record(deployment_id, genesis_public,
    root_public)`` stores the public record (a write transaction of the caller's). The genesis seed is not kept: it
    leaves this function only inside the recovery file. If a step fails, the files this call created are removed and
    nothing is recorded. Returns the public values only."""
    check_passphrase(passphrase)
    for path in (root_key_file, recovery_file):
        if os.path.lexists(path):
            raise FileExistsError(path)
    genesis = Ed25519PrivateKey.generate()
    genesis_public = genesis.public_key().public_bytes_raw()
    data = wrap(genesis.private_bytes_raw(), passphrase, kdf=kdf)
    del genesis
    root_seed = Ed25519PrivateKey.generate().private_bytes_raw()
    root = RootKey(root_seed)
    dep = deployment_id_of(genesis_public)
    made: list[str] = []
    try:
        write_seed_file(root_key_file, root_seed)
        made.append(root_key_file)
        write_recovery_file(recovery_file, data)
        made.append(recovery_file)
        record(dep, genesis_public.hex(), root.public_key)
    except BaseException:
        for path in made:
            os.unlink(path)
        raise
    finally:
        del root_seed
    return {"deployment_id": dep, "genesis_public_key": genesis_public.hex(), "root_public_key": root.public_key,
            "recovery_file": os.path.abspath(recovery_file)}


def sealed_root(c: sqlite3.Connection, root: RootKey) -> bytes:
    """The backup's sealed root (``jr-backup-root-seal``): this peer's root sealed to the X25519 form of the
    Deployment's genesis key, as JSON bytes. ``AuthorityRefused`` (``root_not_held``) unless ``root`` is the
    Deployment's current root; ``no_deployment`` without a Deployment; ``genesis_not_held`` for a Deployment taken
    over from another peer (its id is given, not the genesis key's hash, and nothing here can recover it)."""
    dep = deployment_row(c)
    if dep is None:
        raise AuthorityRefused("no_deployment")
    genesis = bytes.fromhex(dep["genesis_public_key"])
    if dep["id_given"]:
        raise AuthorityRefused("genesis_not_held", "this Deployment was imported: its genesis key is the old peer's "
                                                   "epoch 1 root and no recovery key is held here, so no root is "
                                                   "sealed")
    if deployment_id_of(genesis) != dep["deployment_id"]:
        raise AuthorityRefused("deployment_mismatch")
    r = current_root(c)
    if r is None or r[1] != root.public_key:
        raise AuthorityRefused("root_not_held")
    env = root.seal(genesis, dep["deployment_id"], r[0])
    return (json.dumps(env, separators=(",", ":")) + "\n").encode("ascii")


def open_sealed_root(sealed_path: str, recovery_file: str, passphrase: str) -> dict:
    """The operator's check of a backup's sealed root: the recovery file opened with ``passphrase``, its genesis key
    the envelope's Deployment's, the seal opened and its seed the root it names. Returns only public values
    (``deployment_id``, ``authority_epoch``, ``root_public_key``); every failure is ``SealInvalid``."""
    try:
        if os.path.isdir(sealed_path):
            sealed_path = os.path.join(sealed_path, SEALED_ROOT_FILE)
        with open(sealed_path, "rb") as f:
            env = json.loads(f.read(4096))
        genesis_seed = open_recovery_file(recovery_file, passphrase)
        genesis_public = Ed25519PrivateKey.from_private_bytes(genesis_seed).public_key().public_bytes_raw()
        if not isinstance(env, dict) or deployment_id_of(genesis_public) != env.get("deployment_id"):
            raise SealInvalid()
        seed = open_sealed(env, genesis_seed)
        public = Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw().hex()
        del seed, genesis_seed
    except (OSError, ValueError, RecoveryRefused, SealInvalid):
        raise SealInvalid() from None
    return {"deployment_id": env["deployment_id"], "authority_epoch": env["authority_epoch"],
            "root_public_key": public}


__all__ = ["MODULE", "SEALED_ROOT_FILE", "EXCHANGED_MAX_S", "GRANT_SKEW_S", "GRANT_TTL_S", "GrantRefused", "INSTANCE_TEXT",
           "grant_shape", "AuthorityRefused", "HeldSet", "Member", "RootKey", "RecoveryRefused",
           "SealInvalid", "Discovery", "DiscoveryRefused", "discovery_routes", "load_discovery",
           "authority_update_request", "authset_message", "create_deployment", "current_root",
           "deployment_row", "ensure_first_set", "firmware_id", "held_set", "instance_id_of", "load_root_key",
           "montgomery_u", "open_sealed_root", "provisioning_record", "record_deployment", "sealed_root", "set_text",
           "verify_set", "x25519_scalar", "MAX_CHAIN_EPOCH", "finish_rotation", "next_set", "pending_root",
           "pending_root_hint", "revocation_register", "revoke_manager",
           "root_links", "rotate_root", "rotation_text", "statements_from", "verify_rotation", "import_handover", "bundle_sha256", "new_root_file", "MAX_BUNDLE_BYTES",
           "parse_bundle"]
