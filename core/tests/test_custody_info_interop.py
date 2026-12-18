"""The seal's ``info`` and the whole seal against the contract's reference and an independent implementation.

The contract's reference model (contracts/identity-custody-reference.mjs) does not seal for real: its seal is
bookkeeping. What it does fix, byte for byte, is the ``info`` text, in ``infoOf``. These tests read that line from the
reference, build the same ``info`` with the core, and have an independent HPKE seal (``tests/node/hpke_seal.mjs``, on
node:crypto alone) made under that ``info`` opened by the core."""
from __future__ import annotations

import json
import pathlib
import re
import shutil
import subprocess

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from mecon_core.custody import hpke

REPO = pathlib.Path(__file__).resolve().parents[2]
REFERENCE = REPO / "contracts" / "identity-custody-reference.mjs"
SCRIPT = pathlib.Path(__file__).resolve().parent / "node" / "hpke_seal.mjs"
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")


def reference_template() -> str:
    m = re.search(r"const infoOf = \(publicKey, instanceId\) => `([^`]*)`;", REFERENCE.read_text("utf-8"))
    assert m, "the reference no longer defines infoOf in the expected form"
    return m.group(1)


def node(*args: str) -> dict:
    out = subprocess.run(["node", str(SCRIPT), *args], capture_output=True, text=True, timeout=60, check=True)
    return json.loads(out.stdout)


def test_the_core_builds_the_info_the_reference_writes_byte_for_byte():
    template = reference_template()
    assert template == "mecon-identity-custody/1|${DEPLOYMENT_ID}|${publicKey}|${instanceId}"
    deployment, public_key, instance = "dep_" + "ab" * 16, "A" * 43, "peer-a"
    expected = (template.replace("${DEPLOYMENT_ID}", deployment).replace("${publicKey}", public_key)
                .replace("${instanceId}", instance))
    assert hpke.info(deployment, public_key, instance) == expected.encode("ascii")
    assert b"\x00" not in hpke.info(deployment, public_key, instance)


@needs_node
def test_an_independent_seal_made_under_the_reference_info_opens_with_the_instance_key():
    seed = bytes(range(100, 132))
    recipient = hpke.recipient_public(Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw())
    plain = bytes(range(64))
    deployment, public_key, instance = "dep_" + "cd" * 16, "B" * 43, "peer-a"
    reference_info = (reference_template().replace("${DEPLOYMENT_ID}", deployment).replace("${publicKey}", public_key)
                      .replace("${instanceId}", instance))
    sealed = node("seal", recipient.hex(), reference_info, plain.hex())
    enc, ct = bytes.fromhex(sealed["enc"]), bytes.fromhex(sealed["ct"])
    assert len(ct) == 80
    assert hpke.open_sealed(seed, enc, ct, hpke.info(deployment, public_key, instance)) == plain
    # and under any other info (the NUL form included) it does not open
    for other in (hpke.info(deployment, public_key, "peer-b"), reference_info.replace("|", "\x00").encode()):
        with pytest.raises(hpke.SealFailed):
            hpke.open_sealed(seed, enc, ct, other)


@needs_node
def test_the_independent_seal_reproduces_the_rfc_9180_vector():
    sealed = node("rfc")
    assert sealed["enc"] == "1afa08d3dec047a643885163f1180476fa7ddb54c6a8029ea33f95796bf2ac4a"
    assert sealed["ct"] == ("1c5250d8034ec2b784ba2cfd69dbdb8af406cfe3ff938e131f0def8c8b60b4db"
                            "21993c62ce81883d2dd1b51a28")
