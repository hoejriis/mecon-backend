"""Test helpers for the import of sealed identity secrets (Issue #18): rows sealed the way the current Backend seals
them, to an import key's public key."""
from __future__ import annotations

from custody_helpers import DEPLOYMENT
from mecon_core.custody import hpke
from mecon_core.custody.keys import b64u, unb64u


def seal_to(public_text: str, ident, *, plain=None, info_public=None, deployment=DEPLOYMENT):
    target = unb64u(public_text)
    enc, ct = hpke.seal(target, hpke.import_info(deployment, info_public or ident.public_text),
                        ident.plain if plain is None else plain)
    return {"enc": b64u(enc), "ciphertext": b64u(ct)}


def row(public_text, ident, **kw):
    return {"identity_public_key": ident.public_text, "sealed": seal_to(public_text, ident, **kw)}


def doc(public_text, rows, **kw):
    d = {"kind": "identity_import", "deployment_id": DEPLOYMENT, "import_public_key": public_text, "rows": rows}
    d.update(kw)
    return d
