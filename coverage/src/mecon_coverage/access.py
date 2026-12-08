"""Who may read raw records, and who may create an ingestion credential (README rules ``read-access`` and
``cred-scope``, ADR-008). Rule functions only: the reading surface and credential minting are defined elsewhere and
call these. Ported rule for rule from the contract's reference model.
"""
from __future__ import annotations

import math
from collections.abc import Callable

from . import params as P
from .canon import canonical
from .store import Store


def may_create_credential(actor: dict, source: dict) -> bool:
    """A user for their own source, a fleet owner for a source of their fleet, an Instance Admin for any source and
    alone for a global one. Anyone else, never."""
    role = actor.get("role")
    if role == "instance_admin":
        return True
    if source.get("scope") == "global":
        return False
    if role == "user":
        return source.get("scope") == "user" and actor.get("user") is not None and source.get("owner_user") == actor["user"]
    if role == "fleet_owner":
        return (source.get("scope") == "fleet" and source.get("fleet_id") is not None
                and source.get("fleet_id") == actor.get("fleet_id"))
    return False


def _js_round(x: float) -> float:
    """ECMAScript ``Math.round``: to the nearest integer, a half going up (toward +infinity)."""
    r = math.floor(x)
    return r + 1 if x - r >= 0.5 else r


def coarsen(rec: dict) -> dict:
    """The fleet owner's view: position rounded to three decimals (within 100 m), time cut to the hour, and no
    altitude, contact key, observation identifier or source identifier, so no record names the same observer as
    another."""
    f = 10 ** P.COARSE_DECIMALS
    hidden = ("altitude", "contact_prefix", "observation_id", "source_id", "captured_at")
    out = {k: v for k, v in rec.items() if k not in hidden}
    out["captured_at"] = (rec["captured_at"] // P.COARSE_TIME_S) * P.COARSE_TIME_S
    out["time_precision_s"] = P.COARSE_TIME_S
    out["position"] = {"lat": _js_round(rec["position"]["lat"] * f) / f, "lon": _js_round(rec["position"]["lon"] * f) / f,
                       "precision_m": P.COARSE_PRECISION_M}
    return out


def _utf16(s: str) -> bytes:
    return s.encode("utf-16-be")


def read_records(store: Store, source_of: Callable[[str], dict | None], reader: dict) -> list[dict]:
    """The raw records ``reader`` may see. The source's owner sees them in full; the owner of the source's fleet sees
    them coarsened; no one else sees any, an Instance Admin included. Public output is not a read of raw records."""
    out = []
    role = reader.get("role")
    for rec in store.eligible_records():
        src = source_of(rec["source_id"])
        if not src:
            continue
        if role == "user" and reader.get("user") is not None and reader.get("user") == src.get("owner_user"):
            out.append(rec)
        elif role == "fleet_owner" and src.get("fleet_id") is not None and reader.get("fleet_id") == src["fleet_id"]:
            out.append(coarsen(rec))
    if role == "fleet_owner":
        # Ordered by hour and place, never by the exact time: the order must not give back what the cut took.
        out.sort(key=lambda r: _utf16(canonical([r["captured_at"], r["position"]["lat"], r["position"]["lon"],
                                                 r["kind"], r])))
    return out
