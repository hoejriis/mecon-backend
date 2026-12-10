"""A world for the tokens module's tests (contracts/access-tokens/v1), over the identity rig's core app.

Fleet north: owners nora and olga, member alice (holds dev_a), member dora (holds nothing), a spare dev_n. Fleet
south: owner sam, member carol (holds dev_c). Instance Admins root and rho, in no fleet; stella, a stranger. Every
account is made up and active; sessions are made on demand, one per request, as a browser would hold one.
"""
from __future__ import annotations

import hashlib
import secrets

from devices_helpers import assign, device, fleet, member, tx
from mecon_core.db import connect
from mecon_core.identity import store as istore

NAMES = ("root", "rho", "nora", "olga", "sam", "alice", "dora", "carol", "stella")
ADMINS = ("root", "rho")


def sha(secret: str) -> str:
    return hashlib.sha256(secret.encode()).hexdigest()


class TokenWorld:
    def __init__(self, rig) -> None:
        self.rig = rig
        self.c = connect(rig.core.path("core"))
        self.now = int(rig.clock())
        self.id = {}
        for n in NAMES:
            self.id[n] = f"acc_{secrets.token_hex(16)}"
            self.c.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, "
                           "created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
                           (self.id[n], f"{n}@example.org", n.title(), int(n in ADMINS), self.now, self.now))
        self.north = fleet(self.c, self.id["nora"], "north", self.now)
        self.south = fleet(self.c, self.id["sam"], "south", self.now)
        member(self.c, self.north, self.id["olga"], "owner", now=self.now)
        for n in ("alice", "dora"):
            member(self.c, self.north, self.id[n], now=self.now)
        member(self.c, self.south, self.id["carol"], now=self.now)
        self.dev = {k: device(self.c, f, label=k, now=self.now)
                    for k, f in (("a", self.north), ("n", self.north), ("c", self.south))}
        assign(self.c, self.dev["a"], self.id["alice"], self.now)
        assign(self.c, self.dev["c"], self.id["carol"], self.now)

    def close(self) -> None:
        self.c.close()

    # ---- requests, each with a new session of ``who`` (or a made-up reference for None) ----

    def ref(self, who: str | None) -> dict:
        if who is None:
            return {"user_id": "acc_" + "0" * 32, "session_ref": "sref_" + "0" * 32}
        s = tx(self.c, istore.create_session, self.id[who], int(self.rig.clock()))
        return {"user_id": self.id[who], "session_ref": s.session_ref}

    def mint(self, who, token: dict, *, bearer: bool | None = None, caller: dict | None = None):
        body = {"caller": caller or self.ref(who), "token": token}
        if bearer is not None:
            body["bearer_presented"] = bearer
        return self.rig.post("/tokens/mint", body)

    def agent(self, who="root", areas=("devices", "events"), access="read", **kw) -> dict:
        r = self.mint(who, {"class": "agent", "label": "agent", "binding": {"areas": list(areas), "access": access},
                            **kw})
        assert r.status_code == 201, r.text
        return r.json()

    def device_token(self, who, cls, key, **kw) -> dict:
        r = self.mint(who, {"class": cls, "label": f"{cls} {key}", "binding": {"device_id": self.dev[key]}, **kw})
        assert r.status_code == 201, r.text
        return r.json()

    def list(self, who, *, bearer: bool | None = None, caller: dict | None = None):
        body = {"caller": caller or self.ref(who)}
        if bearer is not None:
            body["bearer_presented"] = bearer
        return self.rig.post("/tokens/list", body)

    def revoke(self, who, token_id: str, *, bearer: bool | None = None, caller: dict | None = None):
        body = {"caller": caller or self.ref(who), "token_id": token_id}
        if bearer is not None:
            body["bearer_presented"] = bearer
        return self.rig.post("/tokens/revoke", body)

    def lookup(self, credential: str, purpose: str = "read", *, kind: str | None = "agent_token",
               origin: str | None = None, sec_fetch_site: str | None = None, csrf: str | None = None):
        body = {"credential": credential, "purpose": purpose, "origin": origin, "sec_fetch_site": sec_fetch_site}
        if kind is not None:
            body["credential_kind"] = kind
        if csrf is not None:
            body["csrf_token"] = csrf
        return self.rig.post("/lookup", body)

    def as_token(self, minted: dict) -> dict:
        """The caller reference a facade sends for an agent token: the minter and the token id."""
        return {"user_id": minted["token"]["minted_by"], "session_ref": minted["token"]["id"]}

    # ---- reading the tables ----

    def row(self, token_id: str) -> tuple:
        return self.c.execute("SELECT revoked_at, revoked_reason, last_used_at FROM tokens_tokens WHERE seq = ?",
                              (int(token_id.split("-")[1]),)).fetchone()

    def audit(self) -> list[tuple]:
        return self.c.execute("SELECT actor, action, 'tok-' || token_seq, reason, area FROM tokens_audit "
                              "ORDER BY seq").fetchall()

    def feed(self) -> list[tuple]:
        return self.c.execute("SELECT session_ref, reason FROM identity_revocations WHERE session_ref LIKE 'tok-%' "
                              "ORDER BY seq").fetchall()
