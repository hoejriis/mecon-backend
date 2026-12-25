"""The core tests' made-up Deployment for endpoint discovery: keys from labels (the seed of a label is the SHA-256 of
``mecon-test-seed:<label>``, as in the contract's fixtures), this instance ``inst-cloud``, and the files a core reads
its ``[endpoints]`` config from. A helper, not a test file, so the replay driver can build the same Deployment without
naming a test module."""

from __future__ import annotations

import hashlib
import json
import pathlib

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from mecon_core.config import EndpointsConfig
from mecon_core.federation import api as F
from mecon_core.federation import discovery as D
from mecon_core.keyfile import write_seed_file

T0 = 1_900_000_000
INSTANCE_ID = "inst-cloud"


def seed(label: str) -> bytes:
    return hashlib.sha256(b"mecon-test-seed:" + label.encode()).digest()


def priv(label: str) -> Ed25519PrivateKey:
    return Ed25519PrivateKey.from_private_bytes(seed(label))


def raw_pub(key: Ed25519PrivateKey) -> bytes:
    return key.public_key().public_bytes_raw()


def pub(label: str) -> str:
    return D.b64u(raw_pub(priv(label)))


class Env:
    """Files in a temp dir: the root key, the instance key and the catalogue spec, and the Deployment id of the genesis."""

    def __init__(self, tmp_path: pathlib.Path) -> None:
        self.tmp = tmp_path
        self.root_file, self.inst_file, self.spec_file = (tmp_path / n for n in ("root-key", "instance-key", "spec.json"))
        write_seed_file(str(self.root_file), seed("t-root"))
        write_seed_file(str(self.inst_file), seed("t-cloud"))
        self.deployment_id = D.deployment_id_of_genesis(raw_pub(priv("t-genesis")))
        self.spec = self.good_spec()
        self.instance_id = INSTANCE_ID

    def chain(self, frm: str = "t-genesis", to: str = "t-root", signer: str | None = None) -> list[dict]:
        link = {"from": pub(frm), "to": pub(to)}
        return [{**link, "signature": D.b64u(priv(signer or frm).sign(D.jcs(link)))}]

    def good_spec(self) -> dict:
        def ep(i, kind, inst, key, origin, tls=None):
            return {"id": i, "kind": kind, "instance_id": inst, "instance_key": pub(key), "origin": origin,
                    "tls": tls or {"mode": "public_ca"}}
        pin = D.b64u(hashlib.sha256(b"synthetic-spki").digest())
        return {"deployment_id": self.deployment_id, "genesis_key": pub("t-genesis"), "root_key": pub("t-root"),
                "root_chain": self.chain(), "version": 3, "issued_at": T0, "expires_at": T0 + 86400,
                "endpoints": [
                    ep("cloud", "cloud", INSTANCE_ID, "t-cloud", "https://Reader.Example.test"),
                    ep("relay", "proxy", INSTANCE_ID, "t-cloud", "https://relay.example.test:8443"),
                    ep("lan", "local", "inst-lan", "t-lan", "https://192.0.2.20:8443",
                       {"mode": "pinned_spki", "pins": [pin]}),
                    ep("lan-name", "local", "inst-lan", "t-lan", "https://lan.example.test",
                       {"mode": "pinned_spki", "pins": [pin]}),
                    ep("short", "local", "inst-other", "t-other", "https://198.51.100.7"),
                ],
                "revoked_instances": ["inst-gone"]}

    def cfg(self) -> EndpointsConfig:
        self.spec_file.write_text(json.dumps(self.spec))
        return EndpointsConfig(str(self.spec_file), str(self.inst_file), self.instance_id)

    def load(self) -> D.Discovery:
        return F.load_discovery(self.cfg(), self.deployment_id, F.load_root_key(str(self.root_file)))
