"""reader-core's cases for the device assignment offers (contracts/reader-core/v1/cases/offers.json), read in place and
replayed against this core's own routes, each in a fresh core with the world's accounts, devices and offers.

The world's fleets, holders and offers are seeded through the tables, the runner's actions are the core's own functions
where it has one. The status, the values the case names and the counts it asks for are compared; the shape of an answer is
pinned in ``test_offer_answers.py`` (the core's tests have no reader for the contract's YAML schemas). ``listIdentities`` is
not served by this core: its steps are left out and counted.
"""
from __future__ import annotations

import calendar
import json
import pathlib
import re
import time

import pytest
from starlette.testclient import TestClient

from devices_helpers import assign, device, fleet, member, tx
from helpers import make_cfg
from identity_helpers import BASE_URL, ORIGIN, Clock, Recorder, Rig, key_file, token_file
from mecon_core.app import create_app
from mecon_core.config import IdentityConfig
from mecon_core.db import connect, transaction
from mecon_core.devices import offers
from mecon_core.devices import store as dstore
from mecon_core.identity import api as identity_api
from mecon_core.identity import store as istore
from mecon_core.service import Core

DIR = pathlib.Path(__file__).resolve().parents[2] / "contracts/reader-core/v1/cases"
CASES = json.loads((DIR / "offers.json").read_text("utf-8"))["cases"]
WORLDS = json.loads((DIR / "worlds.json").read_text("utf-8"))
PATHS = {"listAssignmentOffers": "/reader/assignment-offers/list", "acceptAssignmentOffer": "/reader/assignment-offers/accept",
         "declineAssignmentOffer": "/reader/assignment-offers/decline", "listDevices": "/reader/devices/list"}
NOT_SERVED = {"listIdentities"}


def epoch(text: str) -> int:
    return calendar.timegm(time.strptime(text, "%Y-%m-%dT%H:%M:%SZ"))


def at(doc, pointer: str):
    for part in [p for p in pointer.split("/") if p]:
        doc = doc[int(part)] if isinstance(doc, list) else doc[part]
    return doc


def matching(doc, m: dict) -> list:
    return [i for i in at(doc, m["at"]) if all(at(i, k) == v for k, v in m["where"].items())]


@pytest.fixture
def rig(tmp_path):
    """A core whose clock starts at the world's ``now``: the session sweep that runs at its start must not see a later one."""
    clock = Clock(epoch(WORLDS.get("worlds", WORLDS)["assignment-offers"]["now"]))
    core = Core(make_cfg(tmp_path), clock=clock).open()
    path, token = token_file(tmp_path)
    cfg = IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path, hmac_key_file=key_file(tmp_path))
    mailer = Recorder()
    ident = identity_api.Identity(core, cfg, mailer=mailer, clock=clock, sweep_s=3600)
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident)) as client:
        yield Rig(core, ident, client, token, clock, mailer)
    core.close()


class Replay:
    def __init__(self, rig, case: dict) -> None:
        world = WORLDS.get("worlds", WORLDS)[case["world"]]
        self.rig, self.c, self.vars = rig, connect(rig.core.path("core")), {}
        assert rig.clock.t == epoch(world["now"])
        rig.identity.assignment_offers = world["switches"]["assignment_offers"] == "on"
        now, users = epoch(world["now"]), world["users"]
        self.user, self.dev, self.offer = {}, {}, {}
        with transaction(self.c):
            for i, (n, u) in enumerate(users.items()):
                self.user[n] = f"acc_{i:032x}"
                self.c.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, "
                               "created_at, updated_at) VALUES (?, ?, ?, 0, 'active', ?, ?)",
                               (self.user[n], u["email"], u["display_name"], now, now))
        self.north = fleet(self.c, self.user["olga"], "north", now)
        for n, u in users.items():
            if "owns" not in u:
                member(self.c, self.north, self.user[n], now=now)
        for n, d in world["devices"].items():
            self.dev[n] = device(self.c, self.north, d["role"], d["label"], now)
        for n, u in users.items():
            for d in u["devices"]:
                assign(self.c, self.dev[d], self.user[n], now)
        for n, x in sorted(world["offers"].items(), key=lambda o: o[1]["created_at"]):
            self.offer[n] = self.c.execute(
                "INSERT INTO devices_offers (device_id, account_id, offered_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
                (self.dev[x["device"]], self.user[x["to"]], self.user[x["by"]], *self.life(x))).lastrowid

    @staticmethod
    def life(x: dict) -> tuple[int, int]:
        """The offer's times. The core's longest offer is a week, and the world has one an hour longer: it starts at the
        clock's first second here, and is seeded first, so it is still the oldest."""
        made, ends = epoch(x["created_at"]), epoch(x["expires_at"])
        return max(made, ends - offers.TTL_MAX_S), ends

    def close(self) -> None:
        self.c.close()

    def fill(self, v):
        if isinstance(v, dict):
            return {self.fill(k): self.fill(x) for k, x in v.items()}
        if isinstance(v, list):
            return [self.fill(x) for x in v]
        if isinstance(v, str):
            return re.sub(r"\$\{(\w+)\}", lambda m: self.vars[m.group(1)], v)
        return v

    def act(self, name: str, args: dict):
        now = int(self.rig.clock())
        if name == "issue-session":
            return tx(self.c, istore.create_session, self.user[args["user"]], now).session_ref
        if name == "user-id":
            return self.user[args["user"]]
        if name == "end-session":
            (sid,) = self.c.execute("SELECT session_id FROM identity_sessions WHERE session_ref = ?",
                                    (args["session_ref"],)).fetchone()
            tx(self.c, istore.end_session, sid, "revoked", now)
        elif name == "lose-assign-right":  # the core keeps an owner of every fleet, so another account becomes one
            tx(self.c, dstore.grant_role, self.north, self.user["quinn"], "owner", now)
            tx(self.c, dstore.grant_role, self.north, self.user[args["user"]], "member", now)
        elif name == "leave-fleet":  # the core keeps an account that holds a device of a fleet in it: they leave with them
            other = None
            for (d,) in self.c.execute(
                    "SELECT a.device_id FROM devices_assignments a JOIN devices_devices d ON d.device_id = a.device_id "
                    "WHERE a.account_id = ? AND a.ended_at IS NULL AND d.fleet_id = ?",
                    (self.user[args["user"]], self.north)).fetchall():
                if other is None:
                    other = fleet(self.c, self.user["olga"], "south", now)
                    member(self.c, other, self.user[args["user"]], now=now)
                tx(self.c, dstore.move, d, other, now, self.user["olga"])
            # the account is gone and the core has not withdrawn its offers yet: a removal it hears of does (``off-19``)
            self.c.execute("DELETE FROM devices_fleet_roles WHERE fleet_id = ? AND account_id = ?",
                           (self.north, self.user[args["user"]]))
        elif name == "expire-offers":
            self.c.execute("UPDATE devices_offers SET state = 'expired' WHERE state = 'pending'")
        elif name == "withdraw-offer":
            seq = self.offer[args["offer"]]
            (d,) = self.c.execute("SELECT device_id FROM devices_offers WHERE seq = ?", (seq,)).fetchone()
            tx(self.c, offers.withdraw, d, self.north, offers.offer_id(seq), now, self.user["olga"], "prv-1")
        elif name == "set-switch":
            assert args["switch"] == "assignment_offers"
            self.rig.identity.assignment_offers = args["value"] == "on"
        elif name == "advance-clock":
            self.rig.clock.t = epoch(args["to"])
        elif name == "core-degraded":
            self.c.execute("ALTER TABLE devices_offers RENAME TO test_offers_away")
        elif name == "core-recovered":
            self.c.execute("ALTER TABLE test_offers_away RENAME TO devices_offers")
        elif name == "set-update":
            if args["state"] == "ended":
                self.c.execute("UPDATE jobs_jobs SET state = 'cancelled', outcome_reason = 'caller_before_dispatch', "
                               "outcome_at = ? WHERE device = ? AND state = 'accepted'", (now, self.dev[args["device"]]))
                return None
            assert args["state"] == "open"
            with transaction(self.c):
                seq = self.c.execute(
                    "INSERT INTO jobs_jobs (caller, device, command, request_body, state, created_at, updated_at, expires_at) "
                    "VALUES (?, ?, '{}', '{}', 'accepted', ?, ?, ?)",
                    (self.user["olga"], self.dev[args["device"]], now, now, now + 86400)).lastrowid
                self.c.execute("INSERT INTO jobs_dm_jobs (job_seq, operation, fleet_id, args) VALUES (?, 'firmware.update', "
                               "?, '{}')", (seq, self.north))
        else:
            raise AssertionError(f"an action this replay does not know: {name}")
        return None

    def run(self, case: dict) -> tuple[list[str], int, int]:
        """The mismatches, the requests compared and the ones left out."""
        bad, ran, skipped = [], 0, 0
        for i, st in enumerate(case["steps"], 1):
            if "action" in st:
                got = self.act(st["action"], self.fill(st["args"]))
                if "capture" in st:
                    self.vars[st["capture"]] = got
                continue
            op, e = st["request"]["operation"], self.fill(st["expect"])
            if op in NOT_SERVED:
                skipped += 1
                continue
            r = self.rig.post(PATHS[op], self.fill(st["request"]["body"]))
            out, where = r.json(), f"step {i} ({op})"
            ran += 1
            if r.status_code != e["status"]:
                bad.append(f"{where}: {r.status_code} {out}, expected {e['status']}")
                continue
            bad += [f"{where}: {p} is {at(out, p)!r}, expected {v!r}" for p, v in e.get("body", {}).items() if at(out, p) != v]
            bad += [f"{where}: {len(matching(out, m))} of {m}" for m in e.get("match", []) if len(matching(out, m)) != m["count"]]
            for name, c in (st.get("capture") or {}).items():
                self.vars[name] = at(matching(out, c)[0], c["field"])
        return bad, ran, skipped


@pytest.mark.parametrize("case", CASES, ids=[c["id"] for c in CASES])
def test_the_contracts_offer_case_against_the_core(rig, case):
    p = Replay(rig, case)
    try:
        bad, ran, skipped = p.run(case)
    finally:
        p.close()
    assert bad == [] and ran > 0
    assert skipped == sum(st.get("request", {}).get("operation") in NOT_SERVED for st in case["steps"])


def test_every_case_is_replayed_and_the_replay_fails_a_case_that_is_not_met(rig):
    assert len(CASES) == 21
    case = json.loads(json.dumps(next(c for c in CASES if c["id"] == "offers-04")))
    step = next(s for s in case["steps"] if s.get("request", {}).get("operation") == "declineAssignmentOffer")
    step["expect"]["body"]["/state"] = "accepted"
    p = Replay(rig, case)
    try:
        assert len(p.run(case)[0]) == 1
    finally:
        p.close()
