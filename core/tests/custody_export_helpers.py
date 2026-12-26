"""Test helpers for the acceptance of an export (Issue #134): exports built the way a Companion builds them (an identity
it made, sealed to the recipient the job names, signed by its node key), over the world of ``custody_helpers``."""
from __future__ import annotations

import json
import os
from dataclasses import dataclass

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from custody_helpers import DEPLOYMENT, INSTANCE, T0, Companion, Identity, World, make_world, new_identity
from devices_helpers import tx
from mecon_core.custody import hpke
from mecon_core.custody.export import CONTRACT
from mecon_core.custody.keys import b64u


def signed_message(doc: dict) -> bytes:
    """What the node key signs, written out here and not taken from the core: the domain, a NUL, and every field but the
    signature as sorted-key, compact JSON (RFC 8785's form for these documents)."""
    body = {k: v for k, v in doc.items() if k != "signature"}
    return b"MECON-IC-EXPORT-v1\x00" + json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


@dataclass
class ExportWorld(World):
    def export(self, c: Companion, job: dict, identity: Identity | None = None, *, seal_seed: bytes | None = None,
               info_instance: str | None = None, plain: bytes | None = None, nonce: str | None = None,
               stated: Identity | None = None, mutate=None, resign: bool = True) -> dict:
        """The export the Companion answers the job with. ``seal_seed`` seals to another instance key, ``info_instance``
        binds the seal to another recipient id, ``plain`` seals other bytes, ``stated`` names another identity's
        public key, ``mutate`` edits the document before it is signed (or after, with ``resign=False``)."""
        ident = identity or new_identity()
        c.identities.append(ident)
        public_text = (stated or ident).public_text
        target = hpke.recipient_public(Ed25519PrivateKey.from_private_bytes(seal_seed).public_key().public_bytes_raw()
                                       ) if seal_seed else hpke.recipient_public(self.custody.instance_public)
        info = hpke.info(DEPLOYMENT, public_text, info_instance or INSTANCE)
        enc, ct = hpke.seal(target, info, plain if plain is not None else ident.plain)
        doc = {"contract": CONTRACT, "deployment_id": DEPLOYMENT, "device_id": c.device_id, "job_id": job["job_id"],
               "assignment": dict(job["assignment"]), "identity_public_key": public_text,
               "recipient": dict(job["recipient"]),
               "sealed_key": {"suite": hpke.SUITE, "enc": b64u(enc), "ciphertext": b64u(ct)},
               "nonce": nonce or b64u(os.urandom(16)), "created_at": T0}
        if mutate is not None and resign:
            mutate(doc)
        doc["signature"] = b64u(c.node.sign(signed_message(doc)))
        if mutate is not None and not resign:
            mutate(doc)
        return doc

    def accept(self, doc, now: int = T0):
        return tx(self.conn, lambda c: self.custody.accept_export(c, doc, now))

    def held(self, name: str = "alice"):
        """A Companion whose identity the core holds through an export: (companion, job, identity, the answer)."""
        c = self.companion(name)
        j = self.job(c)
        x = self.export(c, j)
        return c, j, c.identities[-1], self.accept(x)


def make_export_world(tmp_path) -> ExportWorld:
    return make_world(tmp_path, ExportWorld)  # type: ignore[return-value]
