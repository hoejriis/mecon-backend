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
from mecon_core.messaging import api as messaging_api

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
        self.history: list[dict] = []  # the planted conversations (``history_of``)
        self.attempts: list[dict] = []  # the planted send attempts (``attempt_of``)
        self.identities: list[dict] = []  # the planted messaging identities (``identity_of``)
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
        # an offer of a device of each fleet, so that the list of a device's offers has an account to show or to withhold
        for key, by, to in (("n", "nora", "bram"), ("s", "sam", "carol")):
            self.c.execute("INSERT INTO devices_offers (device_id, account_id, offered_by, created_at, expires_at) "
                           "VALUES (?, ?, ?, ?, ?)", (self.dev[key], self.id[to], self.id[by], self.now, self.now + 604800))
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

    def history_of(self, key: str) -> None:
        """One message in the history of a device someone holds, with a canary title and text, of that holder."""
        who = self.holder(key)
        if who is None:
            return
        title, text = _canary("title"), _canary("text")
        message_id = tx(self.c, messaging_api.record_message, device_id=self.dev[key], identity_id=f"idn_{key}",
                        target_kind="contact", target_id=f"contact_{key}", title=title, direction="inbound",
                        source_path="backend", text=text, observed_at=self.now)
        conversation_id = self.c.execute("SELECT conversation_id FROM messaging_messages WHERE message_id = ?",
                                         (message_id,)).fetchone()[0]
        self.history.append({"key": key, "who": who, "conversation_id": conversation_id, "message_id": message_id,
                             "title": title, "text": text})

    def identity_of(self, key: str) -> None:
        """The holder's messaging identity on a device someone holds, with a canary name and a random key."""
        who = self.holder(key)
        if who is None:
            return
        name, public_key = _canary("identity"), secrets.token_hex(32)
        identity_id = tx(self.c, messaging_api.record_identity, account_id=self.id[who], public_key=public_key,
                         display_name=name, device_id=self.dev[key], may_send=True)
        self.identities.append({"who": who, "identity_id": identity_id, "name": name, "prefix": public_key[:8]})

    def attempt_of(self, key: str) -> None:
        """One send attempt of a device someone holds, made over HTTP with canaries for its identity, target and
        ``client_attempt_id``. Nothing is planted on a core whose app serves no sends (no ``rig.sends``)."""
        who, sends = self.holder(key), getattr(self.rig, "sends", None)
        if who is None or sends is None:
            return
        identity_id, target_id, client_id = _canary("identity"), _canary("target"), _canary("attempt")
        sends.directory.identities[identity_id] = (self.id[who], self.dev[key], True, "walk")
        sends.directory.targets[(self.id[who], "contact", target_id)] = target_id
        r = self.rig.post("/reader/send-attempts/create", {"caller": self.ref[who], "request": {
            "client_draft_id": "world", "client_attempt_id": client_id, "identity_id": identity_id,
            "target": {"kind": "contact", "id": target_id}, "content": {"kind": "text", "text": "world"}}})
        assert r.status_code == 201, r.text
        self.attempts.append({"key": key, "who": who, "attempt_id": r.json()["id"], "identity_id": identity_id,
                              "target_id": target_id, "client_attempt_id": client_id})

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
        for h in self.history:  # its holder's, while that holder still holds the device
            owner = h["who"] if self.holder(h["key"]) == h["who"] else None
            out[h["conversation_id"]] = out[h["title"]] = out[h["text"]] = owner
        for a in self.attempts:  # its maker's, while the maker still holds the device
            owner = a["who"] if self.holder(a["key"]) == a["who"] else None
            for name in ("attempt_id", "identity_id", "target_id", "client_attempt_id"):
                out[a[name]] = owner
        for i in self.identities:  # its account's, with or without the device
            out[i["identity_id"]] = out[i["name"]] = out[i["prefix"]] = i["who"]
        for n, made in getattr(self, "coverage", {}).items():  # a source, its credential and the value it was issued
            out[made["source_id"]] = out[made["credential"]["id"]] = out[made["credential"]["value"]] = n
        for n, token in getattr(self, "native", {}).items():  # a registered native push token
            out[token] = n
        return out

    def _owned_fleets(self, who: str | None) -> list[str]:
        if who is None:
            return []
        return [r[0] for r in self.c.execute("SELECT fleet_id FROM devices_v_fleet_principals WHERE account_id = ? AND "
                                             "principal = 'fleet_owner'", (self.id[who],)).fetchall()]

    def owner_accounts(self, who: str | None) -> set[str]:
        """What ``listFleetAccounts`` shows a Fleet Owner of their fleets by contract, though it is another account's
        canary: the id and display name of each account of the fleet. Never an address."""
        seen: set[str] = set()
        for fleet_id in self._owned_fleets(who):
            for (a,) in self.c.execute("SELECT account_id FROM devices_v_fleet_principals WHERE fleet_id = ?",
                                       (fleet_id,)).fetchall():
                n = next(k for k, v in self.id.items() if v == a)
                seen |= {a, self.name[n]}
        return seen

    def owner_devices(self, who: str | None) -> set[str]:
        """What ``getCapabilities`` shows a Fleet Owner of their fleets by contract: each device's id. Never a label,
        and no account (the caller's own id is not another's canary)."""
        seen: set[str] = set()
        for fleet_id in self._owned_fleets(who):
            seen |= {r[0] for r in self.c.execute("SELECT device_id FROM devices_devices WHERE fleet_id = ?",
                                                  (fleet_id,)).fetchall()}
        return seen

    def owner_view(self, who: str | None, operation: str) -> set[str]:
        """What the fleet-read route ``operation`` may show ``who`` of others by contract, per operation:
        ``listFleetAccounts`` the accounts of their fleets, ``getCapabilities`` the devices of their fleets,
        ``getDevice`` and ``listFleetDevices`` the devices of their fleets and their assignees (accounts of those
        fleets), ``listDeviceAssignmentOffers`` a device of their fleets and the accounts offered it, ``listFleets``
        nothing."""
        both = lambda w: self.owner_devices(w) | self.owner_accounts(w)  # noqa: E731
        return {"listFleetAccounts": self.owner_accounts, "getCapabilities": self.owner_devices, "getDevice": both,
                "listFleetDevices": both, "listDeviceAssignmentOffers": both}.get(operation, lambda _: set())(who)

    def offered_view(self, who: str | None) -> set[str]:
        """What the offers made to ``who`` show them of others by contract: each device's id and label, and the display
        name of the account that offers it. Never an account id or an address."""
        seen: set[str] = set()
        for device_id, by in self.c.execute("SELECT device_id, offered_by FROM devices_offers WHERE account_id = ?",
                                            (self.id.get(who),)).fetchall():
            key = next(k for k, v in self.dev.items() if v == device_id)
            seen |= {device_id, self.label[key], self.name[next(k for k, v in self.id.items() if v == by)]}
        return seen

    def forbidden(self, who: str | None) -> set[str]:
        """The canaries ``who`` must never be shown (every canary, for a route with no caller). The walker subtracts
        ``owner_view`` for the fleet-read routes alone, each by its own operation: every other route must still show an owner none of it."""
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
