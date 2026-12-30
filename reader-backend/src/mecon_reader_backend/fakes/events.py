"""An in-memory core for ``readEvents`` and the two reads of one account: its own ring, records, audit and refusals."""
from __future__ import annotations

from datetime import datetime
from typing import Any

from ..logring import Ring, to_us
from ..ports import Caller, CoreError
from .world import World


class FakeEventCore:
    def __init__(self, world: World, ring: Ring | None = None):
        self.world = world
        self.ring = ring if ring is not None else Ring()
        self.unavailable = False
        self.fleet_tokens: set[str] = set()  # the ids of the agent tokens that name a fleet
        self.calls: list[dict[str, Any]] = []
        self.accounts: set[str] | None = None  # the accounts that exist; None: the world's own
        self.records: dict[str, list[dict[str, Any]]] = {}  # what each account's app sent, in the order it was stored
        self.audit: list[tuple[str, str, str]] = []  # (who, what, whose)
        self.audit_down = False

    async def read_events(self, caller: Caller, *, since: float | None, device: str | None, request_id: str | None,
                          limit: int) -> dict[str, Any]:
        self.calls.append({"since": since, "device": device, "request_id": request_id, "limit": limit})
        self._admin(caller)
        return self.ring.read(since_us=to_us(since or 0), device=device, request_id=request_id, limit=limit)

    def _admin(self, caller: Caller) -> None:
        if self.unavailable:
            raise CoreError("unavailable", "core_unavailable", "the core cannot answer now")
        user = self.world.user_by_id(caller.user_id)
        if user is None or user.role != "instance_admin" or caller.session_ref in self.fleet_tokens:
            raise CoreError("forbidden", "forbidden", retryable=False)

    def _audited(self, caller: Caller, action: str, account_id: str) -> None:
        self._admin(caller)
        known = self.world.user_by_id(account_id) is not None if self.accounts is None else account_id in self.accounts
        if not known:
            raise CoreError("not_found", "not_found", retryable=False)
        if self.audit_down:
            raise CoreError("unavailable", "core_unavailable", "the audit cannot be written")
        self.audit.append((caller.user_id, action, account_id))

    async def account_diagnostics(self, caller: Caller, *, account_id: str, since: float | None, request_id: str | None,
                                  after: str | None, limit: int) -> dict[str, Any]:
        self.calls.append({"account_id": account_id, "since": since, "request_id": request_id, "after": after, "limit": limit})
        self._audited(caller, "diagnostics_read", account_id)

        def place(cursor: str) -> tuple[int, ...]:
            return tuple(int(n) for n in cursor.split("-")[1:])
        found = [r for r in self.records.get(account_id, []) if (after is None or place(r["id"]) > place(after))
                 and (request_id is None or r["request_id"] == request_id)
                 and (since is None or datetime.fromisoformat(r["at"]).timestamp() > since)]
        page = found[:limit]
        return {"records": page, "next_after": page[-1]["id"] if len(found) > limit else None}

    async def account_requests(self, caller: Caller, *, account_id: str, since: float | None, request_id: str | None,
                               limit: int) -> dict[str, Any]:
        self.calls.append({"account_id": account_id, "since": since, "request_id": request_id, "limit": limit})
        self._audited(caller, "requests_read", account_id)
        return self.ring.read(since_us=to_us(since or 0), request_id=request_id, account=account_id, limit=limit)
