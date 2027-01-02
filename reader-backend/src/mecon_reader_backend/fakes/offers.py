"""Device assignment offers of the fake core (contracts/reader-core/v1, draft 23), as a mixin of `FakeReaderCore`.

The model follows the Reader API's cases: the caller sees and answers only the offers made to their own account; an answer is
kept by the caller's `Idempotency-Key`, a refusal records nothing, and the refusals come in the contract's order. The offers
have a clock of their own (`World.offers_now`), which the runner action `advance-clock` moves. Making, withdrawing and
sweeping an offer are the world's (`World.withdraw_offer`, `World.expire_offers`). The facade decides none of it.
"""
from __future__ import annotations

from typing import Any

from ..ports import Caller, CoreError, Page
from .world import iso, now

ASSIGNMENT_LIMIT = 5  # the devices one account may hold


def _refused(code: str) -> CoreError:
    return CoreError("conflict", code, "the offer cannot be answered", retryable=False)


class OffersMixin:
    def _offers_user(self, caller: Caller):
        u = self._user(caller)
        if not self.world.offers_on:
            raise CoreError("not_found")
        return u

    def _offer(self, name: str) -> dict[str, Any]:
        w = self.world
        o = w.offers[name]
        d = w.devices[o["device"]]
        return {"id": w.id_of("offers", name),
                "device": {"id": w.id_of("devices", o["device"]), "role": d["role"], "label": d["label"]},
                "offered_by": {"display_name": w.users[o["by"]].display_name or "a fleet owner"},
                "created_at": iso(o["created_at"]), "expires_at": iso(o["expires_at"]), "state": o["state"]}

    async def list_assignment_offers(self, caller: Caller) -> Page:
        u = self._offers_user(caller)
        w = self.world
        mine = [n for n, o in w.offers.items()
                if o["to"] == u.name and o["state"] == "pending" and w.offers_now < o["expires_at"]]
        mine.sort(key=lambda n: w.offers[n]["created_at"], reverse=True)
        return Page([self._offer(n) for n in mine], None, now())

    async def accept_assignment_offer(self, caller: Caller, offer_id: str, idempotency_key: str) -> dict[str, Any]:
        return self._answer_offer(caller, offer_id, idempotency_key, "accepted")

    async def decline_assignment_offer(self, caller: Caller, offer_id: str, idempotency_key: str) -> dict[str, Any]:
        return self._answer_offer(caller, offer_id, idempotency_key, "declined")

    def _answer_offer(self, caller: Caller, offer_id: str, key: str, state: str) -> dict[str, Any]:
        u = self._offers_user(caller)
        w = self.world
        name = w.name_of("offers", offer_id)
        if name is None or w.offers[name]["to"] != u.name:
            raise CoreError("not_found")
        first = w.offer_answers.get((u.name, key))
        if first is not None:
            if first["request"] != (state, name):
                raise _refused("conflict")
            return dict(first["answer"])
        o = w.offers[name]
        if o["state"] == "expired" or (o["state"] == "pending" and w.offers_now >= o["expires_at"]):
            raise _refused("offer_expired")
        if o["state"] in ("accepted", "declined"):
            raise _refused("offer_answered")
        if o["state"] == "withdrawn":
            raise _refused("offer_withdrawn")
        if state == "accepted":
            self._check_accept(u, o)
            w.assign_device(o["device"], u.name)
        o["state"] = state
        answer = self._offer(name)
        w.offer_answers[(u.name, key)] = {"request": (state, name), "answer": answer}
        return dict(answer)

    def _check_accept(self, u, o: dict[str, Any]) -> None:
        w = self.world
        device = o["device"]
        fleet = w.devices[device]["fleet"]
        if fleet not in w.users[o["by"]].owns:
            raise _refused("offer_authority_lost")
        holder = w.holder(device)
        if holder is not None and holder.name != u.name:
            raise _refused("device_assigned")
        if u.fleet != fleet:
            raise _refused("user_not_in_fleet")
        if len([d for d in u.devices if d != device]) >= ASSIGNMENT_LIMIT:
            raise _refused("assignment_limit")
        if device in w.open_updates:
            raise _refused("device_busy")
