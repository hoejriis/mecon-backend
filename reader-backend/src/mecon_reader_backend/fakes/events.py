"""An in-memory core for ``readEvents``: its own ring, and the core's refusals."""
from __future__ import annotations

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

    async def read_events(self, caller: Caller, *, since: float | None, device: str | None, request_id: str | None,
                          limit: int) -> dict[str, Any]:
        self.calls.append({"since": since, "device": device, "request_id": request_id, "limit": limit})
        if self.unavailable:
            raise CoreError("unavailable", "core_unavailable", "the core cannot answer now")
        user = self.world.user_by_id(caller.user_id)
        if user is None or user.role != "instance_admin" or caller.session_ref in self.fleet_tokens:
            raise CoreError("forbidden", "forbidden", retryable=False)
        return self.ring.read(since_us=to_us(since or 0), device=device, request_id=request_id, limit=limit)
