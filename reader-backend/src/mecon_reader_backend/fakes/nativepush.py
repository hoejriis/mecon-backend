"""A fake NativePushCore over the in-memory world (Reader API draft 28, native push tokens): the two operations in the
contract's order of checks, one token per session and installation, one holder per token, and a token that goes with
its session. The real rules are the core's (`core/`, which replays the same cases over its own storage); this fake keeps
the order of checks and the answers the facade relays.

A registration is live only while its session is: the fake reads the session's state when it answers or is observed, so
logout, `end-session`, revocation and expiry all remove it without a hook of their own.
"""
from __future__ import annotations

import re
from typing import Any

from ..ports import Caller, CoreError, NativePushResult
from .world import World, now

TOKEN_SHAPE = re.compile(r"[0-9a-f]{64,200}")
APP_ID_SHAPE = re.compile(r"[A-Za-z0-9.-]{1,155}")
MEMBERS = {"platform", "token", "app_id", "environment"}


def _iso(ts) -> str:
    return ts.strftime("%Y-%m-%dT%H:%M:%SZ")


def _refuse(code: str) -> CoreError:
    return CoreError("conflict" if code == "conflict" else "invalid", code, retryable=False)


class FakeNativePushCore:
    def __init__(self, world: World):
        self.world = world
        self.unavailable = False
        self.calls: list[str] = []
        self.registrations: list[dict[str, Any]] = []  # oldest first

    # ---- what the cases observe ----

    def _live(self, reg: dict[str, Any]) -> bool:
        s = self.world.session_by_ref(reg["session_ref"])
        return s is not None and not s.revoked and s.expires_at > now()

    def tokens(self) -> list[dict[str, Any]]:
        """The `native-push-tokens` observable: one record per live registration, oldest first."""
        self.registrations = [r for r in self.registrations if self._live(r)]
        return [{"user": r["user"], "platform": r["platform"], "app_id": r["app_id"],
                 "environment": r["environment"], "token": r["token"]} for r in self.registrations]

    # ---- the two operations ----

    def _enter(self, op: str, caller: Caller) -> tuple[Any, Any]:
        self.calls.append(op)
        if self.unavailable:
            raise CoreError("unavailable", "core_unavailable", "the core cannot answer now")
        if self.world.switches.get("push_native", "on") != "on":
            raise CoreError("not_found", retryable=False)
        u = self.world.user_by_id(caller.user_id)
        if self.world.agent_token_by_id(caller.session_ref) is not None:  # a token has no session to bind to
            raise CoreError("not_found", retryable=False)
        s = self.world.session_by_ref(caller.session_ref)
        if u is None or s is None or s.user != u.name or s.revoked or s.expires_at <= now():
            raise CoreError("forbidden", "session_ended", "no valid session", retryable=False)
        self.tokens()  # drop what its session no longer holds
        return u, s

    @staticmethod
    def _check(body: Any) -> dict[str, Any]:
        if not isinstance(body, dict) or set(body) != MEMBERS or not all(isinstance(v, str) for v in body.values()):
            raise _refuse("invalid")
        if body["environment"] not in ("production", "sandbox") or APP_ID_SHAPE.fullmatch(body["app_id"]) is None:
            raise _refuse("invalid")
        if body["platform"] != "apns":
            raise _refuse("unsupported_platform")
        if TOKEN_SHAPE.fullmatch(body["token"]) is None:
            raise _refuse("invalid_token_shape")
        return body

    @staticmethod
    def _install(b: dict[str, Any]) -> tuple[str, str, str]:
        return b["platform"], b["app_id"], b["environment"]

    async def register(self, caller: Caller, body: dict[str, Any]) -> NativePushResult:
        u, s = self._enter("registerNativePush", caller)
        b = self._check(body)
        held = next((r for r in self.registrations if (r["platform"], r["app_id"], r["environment"]) == self._install(b)
                     and r["token"] == b["token"]), None)
        if held is not None and held["user"] != u.name:
            raise _refuse("conflict")
        if held is not None and held["session_ref"] == caller.session_ref:
            return NativePushResult(200, self._answer(held))
        had = any(r["session_ref"] == caller.session_ref and self._install(r) == self._install(b)
                  for r in self.registrations)
        self.registrations = [r for r in self.registrations
                              if r is not held and not (r["session_ref"] == caller.session_ref
                                                        and self._install(r) == self._install(b))]
        reg = {"user": u.name, "session_ref": caller.session_ref, **{k: b[k] for k in MEMBERS}, "at": now()}
        self.registrations.append(reg)
        return NativePushResult(200 if had or held is not None else 201, self._answer(reg))

    async def deregister(self, caller: Caller, body: dict[str, Any]) -> NativePushResult:
        u, _ = self._enter("deregisterNativePush", caller)
        b = self._check(body)
        self.registrations = [r for r in self.registrations
                              if not (r["user"] == u.name and self._install(r) == self._install(b)
                                      and r["token"] == b["token"])]
        return NativePushResult(200, {})

    @staticmethod
    def _answer(reg: dict[str, Any]) -> dict[str, Any]:
        return {"platform": reg["platform"], "app_id": reg["app_id"], "environment": reg["environment"],
                "registered_at": _iso(reg["at"])}
