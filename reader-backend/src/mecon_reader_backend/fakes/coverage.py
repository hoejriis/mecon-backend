"""A fake CoverageCore over the in-memory world (Reader API draft 22, "Native coverage credentials"): the seven
operations in the contract's order of checks (`native-order`), and the stand-in for the Deployment's coverage ingestion
route that the cases reach with `native-upload`. The real rules are the core's (`core/`, which replays the same cases
over its own storage); this fake keeps the order of checks and the answers the facade relays.

A credential's value is kept here only as its sha256, as the core keeps it.
"""
from __future__ import annotations

import hashlib
import json
import secrets
from typing import Any

from ..ports import Caller, CoreError, CoverageResult
from .world import World, now

NOTICE_MAX, LABEL_MAX, KEY_MAX = 64, 64, 128


def _iso(ts: float) -> str:
    return ts.strftime("%Y-%m-%dT%H:%M:%SZ")


def _refuse(code: str) -> CoreError:
    kind = {"not_found": "not_found", "forbidden": "forbidden", "invalid": "invalid"}.get(code, "conflict")
    return CoreError(kind, code, retryable=False)


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


class FakeCoverageCore:
    def __init__(self, world: World):
        self.world = world
        self.unavailable = False
        self.calls: list[str] = []
        self.sources: dict[str, dict[str, Any]] = {}  # by source id, oldest first
        self.keys: dict[tuple[str, str], tuple[str, str, str]] = {}  # (user, key) -> (fingerprint, source, credential)
        self.uploads: list[dict[str, Any]] = []  # what the ingestion stand-in answered, in order
        self.retired: list[dict[str, Any]] = []  # {source_id} of each source whose records were deleted
        self._upload_seq = 0
        self.stored = 0

    # ---- the seven operations ----

    def _enter(self, op: str, caller: Caller, write: bool) -> None:
        self.calls.append(op)
        if self.unavailable:
            raise CoreError("unavailable", "core_unavailable", "the core cannot answer now")
        u = self.world.user_by_id(caller.user_id)
        t = self.world.agent_token_by_id(caller.session_ref)  # the core knows a token's id as the session reference
        if t is not None:
            if u is None or t.revoked or t.expires_at <= now():
                raise CoreError("forbidden", "session_ended", "no valid session", retryable=False)
            if write:
                raise _refuse("forbidden")
            return
        s = self.world.session_by_ref(caller.session_ref)
        if u is None or s is None or s.user != u.name or s.revoked or s.expires_at <= now():
            raise CoreError("forbidden", "session_ended", "no valid session", retryable=False)

    def _own(self, caller: Caller, source_id: Any) -> dict[str, Any]:
        s = self.sources.get(source_id) if isinstance(source_id, str) else None
        if s is None or s["owner"] != caller.user_id:
            raise _refuse("not_found")
        return s

    @staticmethod
    def _check_key(key: Any) -> str:
        if not isinstance(key, str) or not 1 <= len(key) <= KEY_MAX:
            raise _refuse("invalid")
        return key

    @staticmethod
    def _object(body: Any, allowed: set[str]) -> dict:
        if not isinstance(body, dict) or not set(body) <= allowed:
            raise _refuse("invalid")
        return body

    @staticmethod
    def _cred(c: dict[str, Any]) -> dict[str, Any]:
        state = "revoked" if c["revoked_at"] is not None else "active"
        return {"id": c["id"], "kind": "native", "created_at": _iso(c["created_at"]), "expires_at": None,
                "state": state, "revoked_at": None if c["revoked_at"] is None else _iso(c["revoked_at"])}

    @staticmethod
    def _consent(s: dict[str, Any]) -> dict[str, Any] | None:
        c = s["consent"]
        return None if c is None else dict(c)

    def _record(self, s: dict[str, Any]) -> dict[str, Any]:
        return {"source_id": s["id"], "scope": "user", "label": s["label"], "created_at": _iso(s["created_at"]),
                "state": s["state"], "consent": self._consent(s),
                "credentials": [self._cred(c) for c in reversed(s["credentials"])]}

    def _issue(self, s: dict[str, Any]) -> tuple[dict[str, Any], str]:
        value = "mcv_" + secrets.token_urlsafe(32)
        c = {"id": "ccr_" + secrets.token_hex(12), "hash": _digest(value), "created_at": now(), "revoked_at": None}
        s["credentials"].append(c)
        return c, value

    def _issued(self, s: dict[str, Any], c: dict[str, Any], value: str) -> CoverageResult:
        return CoverageResult(201, {"source_id": s["id"], "credential": {
            "id": c["id"], "kind": "native", "created_at": _iso(c["created_at"]), "expires_at": None, "value": value}})

    def _replay(self, caller: Caller, key: str, fp: str) -> CoverageResult | None:
        held = self.keys.get((caller.user_id, key))
        if held is None:
            return None
        if held[0] != fp:
            raise _refuse("conflict")
        s = self.sources[held[1]]
        c = next(c for c in s["credentials"] if c["id"] == held[2])
        return CoverageResult(200, {"source_id": s["id"], "credential": self._cred(c)})

    async def list_sources(self, caller: Caller) -> CoverageResult:
        self._enter("listCoverageSources", caller, False)
        mine = [self._record(s) for s in reversed(list(self.sources.values())) if s["owner"] == caller.user_id]
        return CoverageResult(200, {"items": mine, "next_cursor": None, "as_of": _iso(now())})

    async def create_source(self, caller: Caller, key: str | None, body: Any) -> CoverageResult:
        self._enter("createCoverageSource", caller, True)
        key = self._check_key(key)
        b = self._object(body, {"label"})
        if "label" in b and not (isinstance(b["label"], str) and 1 <= len(b["label"]) <= LABEL_MAX):
            raise _refuse("invalid")
        fp = json.dumps(["create", b], sort_keys=True)
        replay = self._replay(caller, key, fp)
        if replay is not None:
            return replay
        s = {"id": "src_" + secrets.token_hex(8), "owner": caller.user_id, "label": b.get("label"),
             "created_at": now(), "state": "active", "consent": None, "credentials": []}
        self.sources[s["id"]] = s
        c, value = self._issue(s)
        self.keys[(caller.user_id, key)] = (fp, s["id"], c["id"])
        return self._issued(s, c, value)

    async def get_source(self, caller: Caller, source_id: str) -> CoverageResult:
        self._enter("getCoverageSource", caller, False)
        return CoverageResult(200, self._record(self._own(caller, source_id)))

    async def record_consent(self, caller: Caller, source_id: str, body: Any) -> CoverageResult:
        self._enter("recordCoverageConsent", caller, True)
        s = self._own(caller, source_id)
        b = self._object(body, {"notice_version", "scope"})
        if not (isinstance(b.get("notice_version"), str) and 1 <= len(b["notice_version"]) <= NOTICE_MAX) \
                or b.get("scope") != "deployment_storage":
            raise _refuse("invalid")
        if s["state"] == "retired":
            raise _refuse("source_retired")
        if s["consent"] is not None and "withdrawn_at" not in s["consent"]:
            return CoverageResult(200, self._consent(s))
        s["consent"] = {"source_id": s["id"], "granted_by": caller.user_id, "granted_at": int(now().timestamp()),
                        "notice_version": b["notice_version"], "scope": "deployment_storage"}
        return CoverageResult(201, self._consent(s))

    async def withdraw_consent(self, caller: Caller, source_id: str, body: Any) -> CoverageResult:
        self._enter("withdrawCoverageConsent", caller, True)
        s = self._own(caller, source_id)
        b = self._object(body, {"with_deletion"})
        if not isinstance(b.get("with_deletion"), bool):
            raise _refuse("invalid")
        if s["consent"] is None:
            raise _refuse("consent_not_recorded")
        if s["state"] != "retired":
            if "withdrawn_at" not in s["consent"]:
                s["consent"]["withdrawn_at"] = int(now().timestamp())
                s["consent"]["withdrawn_with_deletion"] = False
            if b["with_deletion"]:
                s["consent"]["withdrawn_with_deletion"] = True
                self._retire(s)
        return CoverageResult(200, self._consent(s))

    def _retire(self, s: dict[str, Any]) -> None:
        for c in s["credentials"]:
            if c["revoked_at"] is None:
                c["revoked_at"] = now()
        s["state"] = "retired"
        self.retired.append({"source_id": s["id"]})

    async def rotate_credential(self, caller: Caller, source_id: str, key: str | None) -> CoverageResult:
        self._enter("rotateCoverageCredential", caller, True)
        key = self._check_key(key)
        s = self._own(caller, source_id)
        fp = json.dumps(["rotate", s["id"]])
        replay = self._replay(caller, key, fp)
        if replay is not None:
            return replay
        if s["state"] == "retired":
            raise _refuse("source_retired")
        for c in s["credentials"]:
            if c["revoked_at"] is None:
                c["revoked_at"] = now()
        c, value = self._issue(s)
        self.keys[(caller.user_id, key)] = (fp, s["id"], c["id"])
        return self._issued(s, c, value)

    async def revoke_credential(self, caller: Caller, source_id: str, credential_id: str) -> CoverageResult:
        self._enter("revokeCoverageCredential", caller, True)
        s = self._own(caller, source_id)
        c = next((c for c in s["credentials"] if c["id"] == credential_id), None)
        if c is None:
            raise _refuse("not_found")
        if c["revoked_at"] is None:
            c["revoked_at"] = now()
        return CoverageResult(200, self._cred(c))

    # ---- what the world does besides the API ----

    def delete_account(self, user_id: str) -> None:
        """The account's end: every credential revoked, every source retired, consent withdrawn with deletion."""
        for s in self.sources.values():
            if s["owner"] == user_id and s["state"] != "retired":
                if s["consent"] is not None:
                    s["consent"].setdefault("withdrawn_at", int(now().timestamp()))
                    s["consent"]["withdrawn_with_deletion"] = True
                self._retire(s)

    def upload(self, value: str) -> None:
        """The ingestion stand-in: the coverage ingestion contract's order of refusals, then one stored observation."""
        h = _digest(value)
        found = next(((s, c) for s in self.sources.values() for c in s["credentials"] if c["hash"] == h), None)
        status, code, stored = 200, None, 1
        if found is None:
            status, code, stored = 401, "unauthenticated", 0
        else:
            s, c = found
            consent = s["consent"]
            if c["revoked_at"] is not None or s["state"] == "retired":
                status, code, stored = 401, "credential_revoked", 0
            elif consent is not None and "withdrawn_at" in consent:
                status, code, stored = 403, "consent_withdrawn", 0
            elif consent is None:
                status, code, stored = 403, "consent_required", 0
        self.stored += stored
        self.uploads.append({"credential": value, "status": status, "code": code, "stored": stored})
