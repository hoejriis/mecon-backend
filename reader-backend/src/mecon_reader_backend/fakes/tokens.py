"""A fake TokenCore over the in-memory world (contracts/access-tokens/v1): enough of the mint, list and revoke for the
facade's own tests. The contract's full rules (cascades, the audit, fleets and roles in depth) are the core's
(`core/`), which replays the contract's cases; this fake keeps the order of checks and the answers the facade relays.

An agent token it mints is put in the world, so the fake session lookup resolves it as a bearer and the fake core
accepts its id as a caller reference; a revoke puts it on the revocation feed.
"""
from __future__ import annotations

import itertools
import secrets
from datetime import timedelta
from typing import Any

from ..ports import Caller, CoreError
from .world import AgentToken, World, now

DAY_S = 24 * 3600
LIFETIMES = {"agent": (30 * DAY_S, 365 * DAY_S), "bridge": (DAY_S, 7 * DAY_S), "connector": (90 * DAY_S, 365 * DAY_S)}
EXPIRY_FLOOR_S = 60
AREAS = ("devices", "messaging", "send", "events", "observations", "fleet", "admin")
MINT_KEYS = {"class", "label", "binding", "fleet_id", "expires_in_s", "rate_limit_per_min"}


def _refuse(code: str) -> CoreError:
    kind = {"token_cannot_mint": "forbidden", "forbidden": "forbidden", "not_found": "not_found"}.get(code, "invalid")
    return CoreError(kind, code, retryable=False)


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


class FakeTokenCore:
    def __init__(self, world: World):
        self.world = world
        self.unavailable = False
        self.calls: list[str] = []  # every operation that reached this core, in order
        self.records: dict[str, dict[str, Any]] = {}  # token id -> its record (never the secret)
        self._agent: dict[str, AgentToken] = {}  # token id -> the world's agent token
        self._seq = itertools.count(1)

    def _session_user(self, caller: Caller):
        if self.unavailable:
            raise CoreError("unavailable", "core_unavailable", "the core cannot answer now")
        if self.world.agent_token_by_id(caller.session_ref) is not None:
            raise _refuse("token_cannot_mint")  # a caller that is a token: no token mints, sees or ends a token
        u = self.world.user_by_id(caller.user_id)
        s = self.world.session_by_ref(caller.session_ref)
        if u is None or s is None or s.user != u.name or s.revoked or s.expires_at <= now() or u.state != "active":
            raise CoreError("forbidden", "session_ended", "no valid session", retryable=False)
        return u

    async def mint_token(self, caller: Caller, request: dict[str, Any]) -> dict[str, Any]:
        self.calls.append("mintToken")
        u = self._session_user(caller)
        cls = request.get("class")
        if cls not in LIFETIMES:
            raise _refuse("invalid_value")
        binding = request.get("binding")
        device = None
        if cls == "agent":
            if u.role != "instance_admin":
                raise _refuse("forbidden")
        else:
            device_id = binding.get("device_id") if isinstance(binding, dict) else None
            device = self.world.name_of("devices", device_id) if isinstance(device_id, str) else None
            admin = u.role == "instance_admin"
            owner = device is not None and self.world.device_fleet(device) in u.owns
            if device is None or not (admin or owner or device in u.devices):
                raise _refuse("not_found")
            if cls == "connector" and not (admin or owner):
                raise _refuse("forbidden")
        label = request.get("label")
        if set(request) - MINT_KEYS or not isinstance(label, str) or not 1 <= len(label) <= 64:
            raise _refuse("invalid_value")
        if cls == "agent":
            areas = binding.get("areas") if isinstance(binding, dict) else None
            if not isinstance(binding, dict) or set(binding) != {"areas", "access"} or not isinstance(areas, list) \
                    or not areas or len(set(areas)) != len(areas) or not set(areas) <= set(AREAS) \
                    or binding["access"] not in ("read", "write"):
                raise _refuse("invalid_value")
        elif set(binding) != {"device_id"}:
            raise _refuse("invalid_value")
        fleet = request.get("fleet_id")
        if fleet is not None:
            if fleet not in self.world.fleets:
                raise _refuse("not_found")
            if device is not None and self.world.device_fleet(device) != fleet:
                raise _refuse("fleet_mismatch")
        rate = request.get("rate_limit_per_min", 120)
        if "rate_limit_per_min" in request and (cls != "agent" or not _is_int(rate) or not 1 <= rate <= 600):
            raise _refuse("invalid_value")
        default, cap = LIFETIMES[cls]
        life = request.get("expires_in_s", default)
        if not _is_int(life) or not EXPIRY_FLOOR_S <= life <= cap:
            raise _refuse("invalid_expiry")
        tid = f"tok-{next(self._seq)}"
        secret = "mtk_" + secrets.token_hex(32)
        created = int(now().timestamp())
        record: dict[str, Any] = {"id": tid, "class": cls, "label": label, "binding": dict(binding),
                                  "fleet_id": fleet, "minted_by": u.id, "created_at": created,
                                  "expires_at": created + life, "last_used_at": None, "revoked_at": None,
                                  "revoked_reason": None}
        if cls == "agent":
            record["binding"] = {"areas": list(binding["areas"]), "access": binding["access"]}
            record["rate_limit_per_min"] = rate
            t = AgentToken(tid, secret, u.name, tuple(binding["areas"]), binding["access"],
                           now() + timedelta(seconds=life))
            self.world.agent_tokens[secret] = t
            self._agent[tid] = t
        self.records[tid] = record
        return {"token": dict(record), "secret": secret}

    async def list_tokens(self, caller: Caller) -> dict[str, Any]:
        self.calls.append("listTokens")
        u = self._session_user(caller)
        return {"tokens": [dict(r) for r in self.records.values() if r["minted_by"] == u.id]}

    async def revoke_token(self, caller: Caller, token_id: str) -> dict[str, Any]:
        self.calls.append("revokeToken")
        u = self._session_user(caller)
        r = self.records.get(token_id)
        if r is None or r["minted_by"] != u.id:
            raise _refuse("not_found")  # another person's token is answered as one that does not exist
        if r["revoked_at"] is None:
            r["revoked_at"], r["revoked_reason"] = int(now().timestamp()), "revoked"
            if token_id in self._agent:
                self.world.revoke_agent_token(self._agent[token_id])
        return dict(r)
