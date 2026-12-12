"""The core's own records of who may upload (README "Running it"): an ``Authority`` that reads the sources,
credentials and consent records the core keeps for the Reader API's native coverage credentials.

It opens the core's SQLite file **read only** and reads one thing, the view ``coverage_sources_v_authority`` (the
core's public SQL for this service): the credential's SHA-256 (the value is never stored there), its state, its
expiry, its source's state and its source's newest consent record. Nothing is cached: every upload asks the database,
so a revocation, a rotation, a withdrawal of consent or a retirement the core has committed is refused on the very
next upload, whichever process committed it.

- A credential the core does not hold, or one at or past its ``expires_at``, is unknown (401 ``unauthenticated``).
- The rest is ``judge``'s, in the contract's order: revoked (401 ``credential_revoked``), wrong kind (403), a retired
  source (401 ``credential_revoked``), consent withdrawn (403 ``consent_withdrawn``), none (403 ``consent_required``).
- Every credential in the core's records belongs to this Deployment, which the configuration names (``deployment_id``):
  the core keeps no Deployment id of its own.
- **Fail closed.** A database that cannot be opened or read, or has no such view (the core's migrations are behind), is
  503 ``storage_unavailable`` and nothing is stored; it is never read as "no credential" in a way that lets a request in.
- ``retired_sources`` lists the sources the core has retired, and ``apply_retirements`` retires each in the store (its
  records go, none is stored again): the maintenance pass runs it, so a source withdrawn with deletion loses its records.
"""
from __future__ import annotations

import hashlib
import logging
import sqlite3
import threading
import time
from urllib.parse import quote

from .authority import Authority, Denied, Granted, judge
from .store import Store

log = logging.getLogger(__name__)

VIEW = "coverage_sources_v_authority"
_SELECT = (f"SELECT kind, revoked, expires_at, source_id, retired, granted_by, granted_at, notice_version, scope, "
           f"withdrawn_at, withdrawn_with_deletion FROM {VIEW} WHERE secret_hash = ?")


def token_hash(handle: str) -> str:
    return hashlib.sha256(handle.encode("utf-8")).hexdigest()


class CoreAuthority:
    """The ``Authority`` over the core's database file (``database``), for one Deployment."""

    def __init__(self, database: str, deployment_id: str, *, clock=time.time, busy_timeout_s: float = 1.0):
        if not deployment_id:
            raise ValueError("deployment_id is empty")
        self.database, self.deployment_id = database, deployment_id
        self._clock, self._busy = clock, busy_timeout_s
        self._lock = threading.Lock()
        self._db: sqlite3.Connection | None = None
        self._down = False

    def _connect(self) -> sqlite3.Connection:
        if self._db is None:
            uri = "file:" + quote(self.database) + "?mode=ro"
            db = sqlite3.connect(uri, uri=True, timeout=self._busy, isolation_level=None, check_same_thread=False)
            try:
                db.execute("PRAGMA query_only=ON")
            except BaseException:
                db.close()
                raise
            self._db = db
        return self._db

    def close(self) -> None:
        with self._lock:
            if self._db is not None:
                self._db.close()
                self._db = None

    def _query(self, sql: str, params: tuple = ()) -> list[tuple]:
        """Rows from the core's file. Raises ``sqlite3.Error`` (the connection is dropped, so the next call opens it
        again) when the database cannot be read."""
        with self._lock:
            try:
                return self._connect().execute(sql, params).fetchall()
            except sqlite3.Error:
                if self._db is not None:
                    self._db.close()
                    self._db = None
                raise

    def _unavailable(self, e: sqlite3.Error) -> Denied:
        if not self._down:
            log.warning("the core's database cannot be read, refusing every upload: %s", type(e).__name__)
        self._down = True
        return Denied(503, "storage_unavailable")

    def authenticate(self, handle: str | None, kind: str) -> Granted | Denied:
        if not handle:
            return Denied(401, "unauthenticated")
        try:
            rows = self._query(_SELECT, (token_hash(handle),))
        except sqlite3.Error as e:
            return self._unavailable(e)
        self._down = False
        if not rows:
            return judge(self.deployment_id, None, None, kind)
        cred_kind, revoked, expires_at, source_id, retired, granted_by, granted_at, notice, scope, w_at, w_del = rows[0]
        if expires_at is not None and self._clock() >= expires_at:
            return judge(self.deployment_id, None, None, kind)  # expired: refused as an unknown credential
        credential = {"deployment_id": self.deployment_id, "kind": cred_kind, "source_id": source_id,
                      "revoked": bool(revoked)}
        consent = None
        if granted_by is not None:
            consent = {"source_id": source_id, "granted_by": granted_by, "granted_at": granted_at,
                       "notice_version": notice, "scope": scope}
            if w_at is not None:
                consent["withdrawn_at"] = w_at
                consent["withdrawn_with_deletion"] = bool(w_del)
        source = {"source_id": source_id, "retired": bool(retired), "contact_opt_in": False, "consent_record": consent}
        return judge(self.deployment_id, credential, source, kind)

    def retired_sources(self) -> list[str]:
        """The ids of the sources the core has retired. Raises ``sqlite3.Error`` when the database cannot be read."""
        return [r[0] for r in self._query(f"SELECT DISTINCT source_id FROM {VIEW} WHERE retired = 1 ORDER BY source_id")]


def apply_retirements(store: Store, authority: CoreAuthority) -> int:
    """Retires, in the store, every source the core has retired and the store does not know of yet (its records are
    deleted). Answers how many it retired. A database that cannot be read retires nothing and is retried next pass."""
    try:
        ids = authority.retired_sources()
    except sqlite3.Error as e:
        log.warning("the core's retired sources cannot be read: %s", type(e).__name__)
        return 0
    done = 0
    for sid in ids:
        if store.is_retired(sid):
            continue
        with store.transaction() as tx:
            if tx.retire(sid):
                done += 1
    return done


__all__ = ["CoreAuthority", "apply_retirements", "token_hash", "Authority"]
