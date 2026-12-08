"""A credentials-and-consent file for a test deployment (README "Running it").

The Backend's real directory of credentials and sources is not this package's to define. Until the coverage service is
wired into it, a test deployment reads this file:

    {"deployment_id": "dep_...",
     "credentials": [{"sha256": "<hex of the token>", "kind": "native" | "adapter" | "peer",
                      "source_id": "src_...", "revoked": false}],
     "sources": [{"source_id": "src_...", "contact_opt_in": false,
                  "consent_record": {"source_id", "granted_by", "granted_at", "notice_version", "scope"}}]}

- **No token is stored**, only its SHA-256. A token is shown once, by ``python -m mecon_coverage.credentials new``.
- **A change takes effect at once:** the file is read again when its inode, size or modification time changes, so revoking a
  credential (``"revoked": true``, or removing it) refuses its next request without a restart.
- **Fail closed:** a file that cannot be read or does not hold that shape refuses every credential until it is fixed.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os

from .authority import Denied, Granted, judge

log = logging.getLogger(__name__)

KINDS = ("native", "adapter", "peer")


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def load(path: str) -> tuple[str, dict[str, dict], dict[str, dict]]:
    """Reads and checks the file. Raises ``ValueError`` when it does not hold the shape above."""
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict) or not isinstance(data.get("deployment_id"), str) or not data["deployment_id"]:
        raise ValueError("deployment_id missing")
    creds: dict[str, dict] = {}
    for c in data.get("credentials", []):
        h = c.get("sha256") if isinstance(c, dict) else None
        if not isinstance(h, str) or len(h) != 64 or any(ch not in "0123456789abcdef" for ch in h):
            raise ValueError("a credential's sha256 is not 64 lowercase hex digits")
        if c.get("kind") not in KINDS:
            raise ValueError("a credential's kind is not native, adapter or peer")
        if h in creds:
            raise ValueError("two credentials share a hash")
        creds[h] = {"deployment_id": data["deployment_id"], "kind": c["kind"], "source_id": c.get("source_id"),
                    "revoked": c.get("revoked") is True}
    sources: dict[str, dict] = {}
    for s in data.get("sources", []):
        if not isinstance(s, dict) or not isinstance(s.get("source_id"), str):
            raise ValueError("a source has no source_id")
        sources[s["source_id"]] = s
    return data["deployment_id"], creds, sources


class FileAuthority:
    def __init__(self, path: str):
        self.path = path
        self._seen: tuple[int, int, int] | None = None
        self._ok = False
        self.deployment_id = ""
        self._creds: dict[str, dict] = {}
        self._sources: dict[str, dict] = {}
        self._refresh()

    def _refresh(self) -> None:
        try:
            st = os.stat(self.path)
        except OSError as e:
            if self._ok or self._seen is None:
                log.warning("coverage authority file unreadable, refusing every credential: %s", type(e).__name__)
            self._ok, self._seen = False, (-1, -1, -1)
            return
        seen = (st.st_ino, st.st_mtime_ns, st.st_size)  # an atomic replace is a new inode, whatever its time and size
        if seen == self._seen:
            return
        self._seen = seen
        try:
            self.deployment_id, self._creds, self._sources = load(self.path)
            self._ok = True
        except (OSError, ValueError) as e:  # json.JSONDecodeError is a ValueError
            self._ok = False
            log.warning("coverage authority file rejected, refusing every credential: %s", e)

    def authenticate(self, handle: str | None, kind: str) -> Granted | Denied:
        self._refresh()
        if not self._ok or not handle:
            return Denied(401, "unauthenticated")
        c = self._creds.get(token_hash(handle))
        s = self._sources.get(c["source_id"]) if c and c.get("source_id") else None
        return judge(self.deployment_id, c, s, kind)
