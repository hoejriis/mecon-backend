"""The two-fleet world of the isolation suite and the route walker (core/README.md, "Devices and access"), with its
planted private values (canaries).

Fleet north: owner nora, who holds no device; members alice (holds dev_a, dev_b and dev_r), dora and bram (hold
nothing).
Fleet south: owner sam, who holds no device; member carol (holds dev_c). root is an Instance Admin in no fleet; stella
is an active account in no fleet (a stranger). Each fleet also has a spare device that no one holds.

Every account's address and display name, every account id, and every device's id and label are canaries: random,
made-up values that belong to one account (a device's to its assignee now) or to no one (a spare device). An answer
or an event for a caller may hold the caller's own canaries and no other.
"""
from __future__ import annotations

import base64
import binascii
import json
import secrets

from devices_helpers import assign, device, fleet, member, tx, unassign
from mecon_core.db import connect
from mecon_core.devices import api as devices_api
from mecon_core.identity import store as istore

CALLERS = ("root", "nora", "sam", "bram", "alice", "dora", "carol", "stella")
# What each caller is, in the design's words.
ROLES = {"root": "Instance Admin in no fleet", "nora": "Fleet Owner of north, holds nothing",
         "sam": "Fleet Owner of south, holds nothing", "bram": "member of north, holds nothing",
         "alice": "device user in north", "dora": "member of north, holds nothing until a reassignment",
         "carol": "device user in south", "stella": "stranger, in no fleet"}


def _canary(kind: str) -> str:
    return f"cnry{kind}{secrets.token_hex(8)}"


class World:
    def __init__(self, rig) -> None:  # noqa: F811
        self.rig = rig
        self.c = connect(rig.core.path("core"))
        self.now = int(rig.clock())
        self.id: dict[str, str] = {}
        self.address: dict[str, str] = {}
        self.name: dict[str, str] = {}
        for i, n in enumerate(CALLERS):
            self.address[n] = f"{_canary('addr')}@example.org"
            self.name[n] = _canary("name")
            self.id[n] = f"acc_{secrets.token_hex(16)}"
            self.c.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, "
                           "created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
                           (self.id[n], self.address[n], self.name[n], int(n == "root"), self.now, self.now))
        self.north = fleet(self.c, self.id["nora"], "north", self.now)
        self.south = fleet(self.c, self.id["sam"], "south", self.now)
        for n in ("alice", "dora", "bram"):
            member(self.c, self.north, self.id[n], now=self.now)
        member(self.c, self.south, self.id["carol"], now=self.now)
        self.label: dict[str, str] = {}
        self.dev: dict[str, str] = {}
        for key, fleet_id in (("a", self.north), ("b", self.north), ("r", self.north), ("n", self.north), ("c", self.south),
                              ("s", self.south)):
            self.label[key] = _canary("label")
            self.dev[key] = device(self.c, fleet_id, label=self.label[key], now=self.now)
        self.assign("a", "alice")
        self.assign("b", "alice")
        self.assign("r", "alice")
        self.assign("c", "carol")
        self.ref = {n: self.session(n) for n in CALLERS}

    def close(self) -> None:
        self.c.close()

    # ---- the world's changes ----

    def session(self, who: str) -> dict:
        s = tx(self.c, istore.create_session, self.id[who], self.now)
        return {"user_id": self.id[who], "session_ref": s.session_ref}

    def credential(self, who: str) -> str:
        """A new session's credential (what the Reader's cookie carries)."""
        return tx(self.c, istore.create_session, self.id[who], self.now).credential

    def assign(self, key: str, who: str) -> None:
        assign(self.c, self.dev[key], self.id[who], self.now)

    def reassign(self, key: str, to: str) -> None:
        unassign(self.c, self.dev[key], self.now)
        self.assign(key, to)

    def status(self, key: str) -> None:
        tx(self.c, devices_api.record_device_status, self.dev[key], int(self.rig.clock()))

    def disable(self, who: str) -> None:
        tx(self.c, istore.disable, self.id[who], self.now)

    def holder(self, key: str) -> str | None:
        row = self.c.execute("SELECT account_id FROM devices_v_principals WHERE device_id = ? "
                             "AND principal = 'assigned_user'", (self.dev[key],)).fetchone()
        return None if row is None else next(n for n, a in self.id.items() if a == row[0])

    # ---- the canaries ----

    def canaries(self) -> dict[str, str | None]:
        """Every planted private value and whose it is now: an account's own values, and each device's id and label
        for its assignee (None for a device no one holds)."""
        out: dict[str, str | None] = {}
        for n in CALLERS:
            out[self.id[n]] = n
            out[self.address[n]] = n
            out[self.name[n]] = n
        for key in self.dev:
            who = self.holder(key)
            out[self.dev[key]] = who
            out[self.label[key]] = who
        for n, made in getattr(self, "coverage", {}).items():  # a source, its credential and the value it was issued
            out[made["source_id"]] = out[made["credential"]["id"]] = out[made["credential"]["value"]] = n
        return out

    def forbidden(self, who: str | None) -> set[str]:
        """The canaries ``who`` must never be shown (every canary, for a route with no caller)."""
        return {v for v, owner in self.canaries().items() if owner is None or owner != who}


def _decoded(text: str) -> list[str]:
    """``text`` and what each base64url part of each string value in it decodes to (a cursor's payload)."""
    out = [text]
    try:
        values = _strings(json.loads(text))
    except ValueError:
        values = [text]
    for v in values:
        for part in v.replace(".", " ").split():
            if len(part) < 8:
                continue
            try:
                out.append(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)).decode("utf-8", "replace"))
            except (binascii.Error, ValueError):
                continue
    return out


def _strings(v) -> list[str]:
    if isinstance(v, str):
        return [v]
    if isinstance(v, dict):
        return [s for k, x in v.items() for s in (*_strings(k), *_strings(x))]
    if isinstance(v, list):
        return [s for x in v for s in _strings(x)]
    return []


def leaked(text: str, forbidden: set[str]) -> set[str]:
    """The forbidden canaries that appear in an answer or event ``text``, in clear or inside a base64url value."""
    found = set()
    for t in _decoded(text):
        found |= {c for c in forbidden if c in t}
    return found
