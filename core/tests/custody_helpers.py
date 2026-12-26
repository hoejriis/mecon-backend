"""Test helpers for the custody module: a migrated database with made-up accounts, an enrolled and assigned Companion
that holds its own node key, a ``Custody`` over a temp KEK directory, and exports built the way a Companion builds
them (an identity it made, sealed to the recipient, signed by the node key). Every key is made up here."""
from __future__ import annotations

import hashlib
import os
import secrets
from dataclasses import dataclass, field

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from contextlib import contextmanager

from starlette.testclient import TestClient

from devices_helpers import T0, account, assign, device, fleet, member, migrated, tx
from mecon_core.custody.kek import KekDir
from mecon_core.custody.keys import b64u, fingerprint
from mecon_core.custody.service import Custody

DEPLOYMENT = "dep_" + "ab" * 16
INSTANCE = "peer-a"
OTHER = "peer-b"


def instance_seed(label: str) -> bytes:
    return hashlib.sha256(f"mecon-test-seed:{label}".encode()).digest()


@dataclass
class Identity:
    """An identity a Companion made: the 64-byte expanded key (clamped scalar, prefix) and its public key."""
    plain: bytes
    public: bytes

    @property
    def public_text(self) -> str:
        return b64u(self.public)


def new_identity() -> Identity:
    seed = os.urandom(32)
    h = bytearray(hashlib.sha512(seed).digest())
    h[0] &= 248
    h[31] &= 127
    h[31] |= 64
    return Identity(bytes(h), Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw())


@dataclass
class Companion:
    device_id: str
    node: Ed25519PrivateKey
    user: str
    identities: list[Identity] = field(default_factory=list)


@dataclass
class World:
    conn: object
    custody: Custody
    kek_dir: str
    owner: str
    fleet: str
    peer_b_seed: bytes = field(default_factory=lambda: instance_seed(OTHER))

    def companion(self, name: str = "alice", *, enrolled: bool = True, assigned: bool = True) -> Companion:
        user = account(self.conn, name)
        member(self.conn, self.fleet, user)
        dev = device(self.conn, self.fleet)
        node = Ed25519PrivateKey.generate()
        if enrolled:
            tx(self.conn, lambda c: c.execute(
                "INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, "
                "enrolment_id, usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)",
                (dev, secrets.token_hex(16), node.public_key().public_bytes_raw().hex(), "0" * 32, "A" * 86 + "==",
                 f"enr-{dev}", T0)))
        if assigned:
            assign(self.conn, dev, user)
        return Companion(dev, node, user)

    def job(self, c: Companion, **kw) -> dict:
        return tx(self.conn, lambda conn: self.custody.open_identity_job(conn, c.device_id, T0, **kw))

    def hold(self, c: Companion, job: dict, identity: Identity | None = None) -> Identity:
        """The copy kept for a pending record (what an accepted export does, below the export)."""
        ident = identity or new_identity()
        c.identities.append(ident)
        tx(self.conn, lambda conn: self.custody.hold(conn, job["identity_id"], ident.public_text, ident.plain,
                                                     job["job_id"], T0))
        return ident

    def held(self, name: str = "alice") -> tuple[Companion, dict, Identity, None]:
        """A Companion whose identity the core holds: (companion, job, identity, None)."""
        c = self.companion(name)
        j = self.job(c)
        return c, j, self.hold(c, j), None


def make_world(tmp_path, cls: type = World) -> World:
    conn = migrated(str(tmp_path / "core.sqlite3"))
    owner = account(conn, "owner")
    f = fleet(conn, owner)
    kek_dir = str(tmp_path / "keks")
    custody = Custody(deployment_id=DEPLOYMENT, instance_id=INSTANCE, instance_seed=instance_seed(INSTANCE),
                      keks=KekDir(kek_dir))
    custody.kek_init(conn, T0)
    return cls(conn, custody, kek_dir, owner, f)


def fp(identity: Identity) -> str:
    return fingerprint(identity.public)


@contextmanager
def serving(tmp_path, cls: type = World):
    """A core with ``[identity]`` and a ``Custody`` served over HTTP: ``(world, client, auth headers)``. The world's
    connection is the core's file."""
    from helpers import make_cfg
    from identity_helpers import BASE_URL, ORIGIN, Clock, Recorder, key_file, token_file
    from mecon_core.app import create_app
    from mecon_core.config import IdentityConfig
    from mecon_core.db import connect
    from mecon_core.identity import api as identity_api
    from mecon_core.service import Core
    clock = Clock(T0)
    core = Core(make_cfg(tmp_path), clock=clock).open()
    path, token = token_file(tmp_path)
    cfg = IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path, hmac_key_file=key_file(tmp_path))
    ident = identity_api.Identity(core, cfg, mailer=Recorder(), clock=clock, sweep_s=3600)
    custody = Custody(deployment_id=DEPLOYMENT, instance_id=INSTANCE, instance_seed=instance_seed(INSTANCE),
                      keks=KekDir(str(tmp_path / "keks")))
    conn = connect(core.path("core"))
    custody.kek_init(conn, T0)
    owner = account(conn, "owner")
    w = cls(conn, custody, str(tmp_path / "keks"), owner, fleet(conn, owner))
    try:
        with TestClient(create_app(core, close_on_shutdown=False, identity=ident, custody=custody)) as client:
            yield w, client, {"Authorization": f"Bearer {token}"}
    finally:
        conn.close()
        core.close()


def session_for(conn, account_id: str) -> dict:
    """A caller as the facade names it: the account and a live session of it."""
    from mecon_core.identity import store as istore
    s = tx(conn, istore.create_session, account_id, T0)
    return {"user_id": account_id, "session_ref": s.session_ref}
