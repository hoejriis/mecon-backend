"""Who may upload: the credential, its source and the source's consent (README section 3).

The Backend's real directory of credentials and sources lives elsewhere and is not this package's to define: token
format and minting are out of scope here. ``Authority`` is the small interface this package needs, and
``MemoryAuthority`` an in-memory directory, seeded by the tests from the contract's ``cases/world.json``.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol


@dataclass(frozen=True)
class Denied:
    status: int
    code: str


@dataclass(frozen=True)
class Granted:
    source_id: str
    contact_opt_in: bool


class Authority(Protocol):
    def authenticate(self, handle: str | None, kind: str) -> Granted | Denied: ...


def judge(deployment_id: str, credential: dict | None, source: dict | None, kind: str) -> Granted | Denied:
    """The contract's order: unknown or another Deployment's credential, revoked, wrong kind; for an upload then a
    retired or missing source, withdrawn consent, no consent. A peer credential (kind ``peer``) stops after the kind."""
    # A credential this directory cannot place in a Deployment is unknown here: a missing or empty one is refused.
    if not credential or not credential.get("deployment_id") or credential["deployment_id"] != deployment_id:
        return Denied(401, "unauthenticated")
    if credential.get("revoked"):
        return Denied(401, "credential_revoked")
    if credential.get("kind") != kind:
        return Denied(403, "wrong_credential_kind")
    if kind == "peer":  # a same-Deployment peer: no source, no consent of its own
        return Granted(source_id="", contact_opt_in=False)
    if not source or source.get("retired"):
        return Denied(401, "credential_revoked")
    consent = source.get("consent_record")
    if consent is not None and "withdrawn_at" in consent:
        return Denied(403, "consent_withdrawn")
    if not consent:
        return Denied(403, "consent_required")
    return Granted(source_id=source["source_id"], contact_opt_in=source.get("contact_opt_in") is True)


class MemoryAuthority:
    """Credentials by handle (shared across Deployments, each naming its own) and this Deployment's sources."""

    def __init__(self, deployment_id: str, credentials: dict[str, dict], sources: dict[str, dict]):
        self.deployment_id = deployment_id
        self.credentials = credentials
        self.sources = sources

    def authenticate(self, handle: str | None, kind: str) -> Granted | Denied:
        c = self.credentials.get(handle) if handle else None
        s = self.sources.get(c["source_id"]) if c and c.get("source_id") else None
        return judge(self.deployment_id, c, s, kind)
