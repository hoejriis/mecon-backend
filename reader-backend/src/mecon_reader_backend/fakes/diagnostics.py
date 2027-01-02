"""A fake DiagnosticsCore over the in-memory world (Reader API draft 29): the hourly limit per session and the records it
took. The real store is the core's (`core/`), which replays the same cases over its own storage."""
from __future__ import annotations

from datetime import timedelta
from typing import Any

from ..ports import Caller, CoreError
from .world import World, now

LIMIT = 30


class FakeDiagnosticsCore:
    def __init__(self, world: World):
        self.world = world
        self.unavailable = False
        self.batches: list[dict[str, Any]] = []  # oldest first: user, session_ref, at, records

    async def submit(self, caller: Caller, body: dict[str, Any]) -> int:
        if self.unavailable:
            raise CoreError("unavailable", "core_unavailable", "the core cannot answer now")
        u, s = self.world.user_by_id(caller.user_id), self.world.session_by_ref(caller.session_ref)
        if u is None or s is None or s.user != u.name or s.revoked or s.expires_at <= now():
            raise CoreError("forbidden", "session_ended", "no valid session", retryable=False)
        recent = [b["at"] for b in self.batches
                  if b["session_ref"] == caller.session_ref and b["at"] > now() - timedelta(hours=1)]
        if len(recent) >= LIMIT:
            wait = max(1, int((recent[0] + timedelta(hours=1) - now()).total_seconds()))
            raise CoreError("throttled", retryable=True, retry_after_s=wait, extra={"retry_after_s": wait})
        self.batches.append({"user": u.name, "session_ref": caller.session_ref, "at": now(),
                             "records": body["records"]})
        return len(body["records"])
