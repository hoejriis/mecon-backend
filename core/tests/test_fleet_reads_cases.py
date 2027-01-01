"""The device-management contract's fleet reads (contracts/device-management/v1/cases), read in place and replayed
against this core's ``listFleets``, ``listFleetAccounts`` and ``getCapabilities`` routes (``fleets.reads``).

Each case starts from ``cases/world.json`` with its ``setup`` patch, as the enrolment cases do (the adapter is the
enrolment cases' own, with the world's display names, fleet names and each device's ``hello`` seeded: what the device
advertised and the firmware version it reported). The steps of the three kinds are replayed. Any other step is
skipped when it only reads (``NON_MUTATING``); a case stops at the first other step that changes the world, because the
state the case goes on to expect is not one this core can reach (``STOPPED``); a case that requires another kind of
membership is not replayed (``SKIPPED_CASES``).

What this core does not serve, the cases cannot have it say truthfully: a case that expects an operation ``available``
(or unsupported for a device's own reason) that this core does not serve (its capability row is not ``served``) is
answered ``unsupported`` with "This Backend does not serve this operation yet.", and a feature none of whose
operations is served is ``not_enabled``. Those assertions alone (an unserved operation's ``availability`` and
``reason``, such a feature's ``state``) are skipped, not the rest of the case (``RELAXED`` names the cases and what
was skipped); they are asserted again as the operations are served.

What this core does not hold, and the cases therefore cannot reach: a device's contest, the recovery an update left
(``needs_recovery`` is always false) and a removed device; the cases for them stop before they ask.
"""
from __future__ import annotations

import json
import pathlib
import re

import pytest

from devices_helpers import tx
from mecon_core import access
from mecon_core.fleets import reads as fleet_reads
from test_devices_enrolment_cases import CASES, WORLD, Adapter, merge, rig, subset  # noqa: F401

FIXTURES = CASES.parent / "fixtures"
SERVED = {"fleets": "fleets/list", "accounts": "fleets/accounts", "capabilities": "capabilities"}
NON_MUTATING = {"preview", "peek", "device", "audit", "job", "jobs", "inventory", "enrolment", "offers",
                "configuration", "releases", "contests", "fleet_preview", "tail"}
FILES = ("fleets", "discovery")  # the other files ask these reads after changes this core does not serve yet
SKIPPED_CASES = {"fac-06": "a Backend that keeps no membership apart from assignment: this core records membership"}


RELAXED: dict[str, set[str]] = {}  # case id -> what was skipped, filled as the cases are replayed


def _unserved(operation: str) -> bool:
    row = access.CAPABILITIES.get(operation)
    return row is None or not row.served


def _feature_unserved(name: str) -> bool:
    """A feature the core cannot report ``available``: none of its operations is served (the enrolment cases' rig
    mounts the enrolment routes, so those count)."""
    return name in fleet_reads.FEATURE_OPERATIONS and all(_unserved(o) for o in fleet_reads.FEATURE_OPERATIONS[name])


def relaxed_feature(case_id: str, name: str, want: dict) -> dict:
    if "state" in want and _feature_unserved(name):
        RELAXED.setdefault(case_id, set()).add(f"feature {name}")
        return {k: v for k, v in want.items() if k not in ("state", "reason")}
    return want


def relaxed(case_id: str, doc):
    """``doc`` (an expectation, the fixture or an answer) without the assertions this core cannot make truthfully:
    the ``availability`` and ``reason`` of an operation it does not serve, the ``state`` and ``reason`` of a feature
    it does not serve."""
    if isinstance(doc, list):
        return [relaxed(case_id, d) for d in doc]
    if not isinstance(doc, dict):
        return doc
    out = {k: relaxed(case_id, v) for k, v in doc.items()}
    if "operation" in doc and "availability" in doc and _unserved(doc["operation"]):
        out.pop("availability"), out.pop("reason", None)
        RELAXED.setdefault(case_id, set()).add(f"operation {doc['operation']}")
    if isinstance(doc.get("name"), str) and doc["name"] in fleet_reads.FEATURE_OPERATIONS and "state" in doc and _feature_unserved(doc["name"]):
        out.pop("state"), out.pop("reason", None)
        RELAXED.setdefault(case_id, set()).add(f"feature {doc['name']}")
    return out


def load():
    out = []
    for f in FILES:
        for case in json.loads((CASES / f"{f}.json").read_text("utf-8"))["cases"]:
            if any(st["do"] in SERVED for st in case["steps"]) and case["id"] not in SKIPPED_CASES:
                out.append(case)
    return out


ALL = load()


class Fleets(Adapter):
    """The enrolment cases' adapter with what the fleet reads need of the world."""

    def _seed(self) -> None:
        w, now = self.world, self.now()
        for uid, u in w["users"].items():
            self.c.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, "
                           "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                           (uid, f"{uid}@example.org", u.get("name", ""), int(u.get("admin") is True),
                            "disabled" if u.get("disabled") is True else "active", now, now))
        for fid, f in w["fleets"].items():
            self.c.execute("INSERT INTO devices_fleets (fleet_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
                           (fid, f["name"], now, now))
            for role in ("owner", "member"):
                for a in f.get(f"{role}s", []):
                    self.c.execute("INSERT OR IGNORE INTO devices_fleet_roles (fleet_id, account_id, role, granted_at) "
                                   "VALUES (?, ?, ?, ?)", (fid, a, role, now))
        for did, d in w["devices"].items():
            self.c.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, created_at, updated_at) "
                           "VALUES (?, ?, ?, ?, ?, ?)", (did, d["fleet"], d["role"], did, now, now))
            self._hello(did, d)
            if d.get("assigned"):
                tx(self.c, self._assign, did, d["assigned"])
        self.c.execute("DELETE FROM devices_audit")

    def _hello(self, did: str, d: dict) -> None:
        """An enrolled device with what it said of itself (its capabilities and, if it reported one, its version)."""
        if not (d.get("uid") and d.get("node_key")):
            return
        owner = self.world["fleets"][d["fleet"]]["owners"][0]
        hello = {"hardware": d["hardware"], "capabilities": d["capabilities"]}
        if d.get("firmware") is not None:
            hello["firmware_version"] = d["firmware"]
        now = self.now()
        self.c.execute("INSERT INTO devices_enrolments (enrolment_id, job_id, fleet_id, role, enrolee_id, created_by, "
                       "idem_key, request, nonce, state, job_state, created_audit, created_at, updated_at, expires_at, "
                       "device_id, device_uid, node_key, binding_sig, hello) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, "
                       "'completed', 'succeeded', 0, ?, ?, ?, ?, ?, ?, ?, ?)",
                       (f"seed-{did}", f"seed-job-{did}", d["fleet"], d["role"], owner, owner, f"seed-{did}",
                        did.encode().hex().ljust(32, "0")[:32], now, now, now, did, d["uid"], d["node_key"],
                        "A" * 86 + "==", json.dumps(hello)))
        self._identity(did, d["uid"], d["node_key"])

    def world_step(self, st) -> None:
        if st["op"] == "fleet" and "name" in st["set"]:
            self.c.execute("UPDATE devices_fleets SET name = ? WHERE fleet_id = ?", (st["set"]["name"], st["fleet"]))
        if st["op"] == "fleet" and not ({"owners", "members"} & set(st["set"])):
            return
        if st["op"] == "device" and "fleet" in st["set"]:  # a move: the device is in another fleet from now on
            self.c.execute("UPDATE devices_devices SET fleet_id = ? WHERE device_id = ?",
                           (st["set"]["fleet"], st["device"]))
            return
        super().world_step(st)

    def read(self, st) -> tuple[int, dict]:
        body = {"caller": self.caller(st.get("actor"))}
        if st["do"] == "accounts":
            body["fleet_id"] = st["fleet"]
        if st["do"] == "capabilities" and "device" in st:
            body["device_id"] = st["device"]
        r = self.rig.post(f"/device-management/{SERVED[st['do']]}", body)
        return r.status_code, r.json()


def undrafted(body):
    """``body`` with its contract stamp written without the draft suffix, as the fixtures are (the contract validator's
    ``undrafted``): a draft bump changes only the document. That the core states the document's own version on the wire is
    pinned by ``test_fleet_reads.py``."""
    if isinstance(body, dict) and isinstance(body.get("contract"), str):
        return {**body, "contract": re.sub(r"-draft\.[0-9]+$", "", body["contract"])}
    return body


def problems(where: str, e: dict, status: int, out: dict) -> list[str]:
    case_id = where.split()[0]
    e = {**e, **{k: relaxed(case_id, e[k]) for k in ("features", "devices", "body") if k in e}}
    if isinstance(out, dict) and "devices" in out:
        out = {**out, "devices": relaxed(case_id, out["devices"]), "features": relaxed(case_id, out["features"])}
    bad = []
    if status != e["status"]:
        bad.append(f"{where}: status {status}, expected {e['status']} ({json.dumps(out)[:300]})")
    if "code" in e and out.get("code") != e["code"]:
        bad.append(f"{where}: code {out.get('code')}, expected {e['code']}")
    if "body" in e and "code" not in e and not subset(e["body"], out):
        bad.append(f"{where}: expected {json.dumps(e['body'])[:500]}, got {json.dumps(out)[:800]}")
    if "fixture" in e and undrafted(out) != relaxed(case_id, json.loads((FIXTURES / f"{e['fixture']}.json").read_text("utf-8"))):
        bad.append(f"{where}: the answer is not the fixture {e['fixture']}")
    if status == 200 and "device_ids" in e and [d["device_id"] for d in out["devices"]] != e["device_ids"]:
        bad.append(f"{where}: devices {[d['device_id'] for d in out['devices']]}, expected {e['device_ids']}")
    for name, want in e.get("features", {}).items():
        want = relaxed_feature(case_id, name, want)
        have = next((f for f in out.get("features", []) if f["name"] == name), None)
        if have is None or not subset(want, have):
            bad.append(f"{where}: feature {name}: {have}, expected {want}")
    for did, want in e.get("devices", {}).items():
        have = next((d for d in out.get("devices", []) if d["device_id"] == did), None)
        if have is None or not subset(want, have):
            bad.append(f"{where}: device {did}: {json.dumps(have)[:400]}, expected {json.dumps(want)[:400]}")
    return bad


def replay(rig, case) -> tuple[list[str], int, str | None]:
    """The mismatches, the number of steps replayed and where the case stopped (the step kind), if it did."""
    a = Fleets(rig, merge(WORLD, case.get("setup", {})))
    bad: list[str] = []
    ran, stopped = 0, None
    try:
        for i, st in enumerate(case["steps"], 1):
            where = f"{case['id']} step {i} ({st['do']})"
            if st["do"] in SERVED:
                status, out = a.read(st)
                bad += problems(where, st["expect"], status, out)
                ran += 1
            elif st["do"] == "tick":
                rig.clock.advance(st["seconds"])
            elif st["do"] == "world":
                a.world_step(st)
            elif st["do"] not in NON_MUTATING:
                stopped = st["do"]
                break
    finally:
        a.c.close()
    return bad, ran, stopped


@pytest.mark.parametrize("case", ALL, ids=[c["id"] for c in ALL])
def test_the_contracts_fleet_read_case_against_the_core(rig, case):  # noqa: F811
    bad, ran, _ = replay(rig, case)
    assert bad == []
    assert ran > 0


def test_every_case_of_the_fleet_reads_is_replayed_or_named():
    """The cases of the three reads (flt, fac, cap) are all replayed, but fac-06; cap-05 goes on, after its fifth step,
    to a device's hello, which this core does not take."""
    ids = [c["id"] for c in ALL]
    assert [i for i in ids if i.startswith("flt")] == [f"flt-0{n}" for n in range(1, 9)]
    assert [i for i in ids if i.startswith("fac")] == [f"fac-0{n}" for n in range(1, 6)]
    assert [i for i in ids if i.startswith("cap")] == [f"cap-0{n}" for n in range(1, 6)]
    assert set(SKIPPED_CASES) == {"fac-06"}
    for case in ALL:
        reached = []
        for st in case["steps"]:
            if st["do"] not in {*SERVED, "tick", "world", *NON_MUTATING}:
                break
            reached.append(st["do"])
        assert any(k in SERVED for k in reached), case["id"]
        assert (len(reached) < len(case["steps"])) == (case["id"] == "cap-05"), case["id"]


def test_the_adapter_fails_a_case_whose_expectation_is_not_met(rig):  # noqa: F811
    case = {"id": "self-01", "steps": [{"do": "fleets", "actor": "u-owner-b", "expect": {
        "status": 200, "body": {"items": [{"fleet_id": "fl-b", "name": "North fleet (synthetic)"}]}}}]}
    bad, ran, _ = replay(rig, case)
    assert ran == 1 and len(bad) == 1 and "East fleet" in bad[0]


def test_the_cases_whose_assertions_are_relaxed_are_the_capability_cases_and_nothing_else_is():
    """The assertions skipped for an operation or a feature the core does not serve are in the cases that say what is
    available (cap-01, cap-02, cap-03, cap-05); every other case is replayed whole."""
    RELAXED.clear()
    for case in ALL:
        for st in case["steps"]:
            e = st.get("expect", {})
            for k in ("devices", "body"):
                relaxed(case["id"], e.get(k))
            for name, want in e.get("features", {}).items():
                relaxed_feature(case["id"], name, want)
            if "fixture" in e:
                relaxed(case["id"], json.loads((FIXTURES / f"{e['fixture']}.json").read_text("utf-8")))
    assert set(RELAXED) == {"cap-01", "cap-02", "cap-03", "cap-05"}, RELAXED
    assert "feature firmware_update" in RELAXED["cap-01"] and "operation health.read" in RELAXED["cap-01"]
