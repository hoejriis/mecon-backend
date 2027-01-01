"""The device-management contract's lifecycle cases (``cases/lifecycle.json``, ``lc-01`` to ``lc-18``), replayed against
this core's routes: a Fleet Owner's move, removal, revocation and report of loss of a device (``jobs.dm``).

Each case starts from ``cases/world.json`` with its ``setup`` patch, as the enrolment cases do (the adapter is
that file's, with the reads of a device and of a fleet's devices of ``test_devices_reads_cases``). A case is replayed
**step by step as far as this core can**: a step it serves is compared with the case (the status, the code and the
members the case names, a subset as the reference's checker reads it; a read of a device or of a fleet's devices only
by the members this core holds, ``covered``), a read that only looks at the reference's own jobs, audit or events
(``peek``, ``audit``, ``configuration`` ...) is skipped, and the case **stops** at the first step it cannot take: a step
another peer takes, a delivery, a device event, a read, or an update, an assignment or a move that ends one, which this core does not carry
(its answer is ``not_enabled`` where the case has the reference act), or a change of the world it cannot make.
``STOPS`` names, per case, the step it stops at and why, and the number of steps compared before it, so a case that
begins to run further, or stops earlier, fails here and is named again. No case is counted as passing for a step
that was not compared.

What the comparison leaves out, and why:

- ``device_rev``: the reference numbers a device's revision from 0 and by its own changes; this core's starts at 1 and
  is raised by every assignment and every change (``test_a_lifecycle_change_raises_the_revision_once``).
- ``audit_id``: the case's ``aud-<n>`` names the reference's entries; the adapter maps the core's id to the case's on
  first sight. This core's audit has the entries of the assignment's end and of a refused job beside the one of the
  change, so the reference's ``peek audit`` counts are not compared; the entries are asserted on their own terms in
  ``test_device_lifecycle.py``.
"""
from __future__ import annotations

import json

import pytest

from test_devices_enrolment_cases import CASES, JOB_STEPS, SERVED, WORLD, Unmet, check, merge, rig  # noqa: F401
from test_devices_reads_cases import SERVED as READS
from test_devices_reads_cases import Reads, covered

ALL = json.loads((CASES / "lifecycle.json").read_text("utf-8"))["cases"]
SKIPPED = {"peek", "audit", "capabilities", "configuration", "releases", "fleets", "offers", "contests"}
CARRIED = {"device.reboot", "device.move", "device.remove", "device.revoke", "device.report_lost"}
# case id -> (steps compared before it stops, the step it stops at: its number and what it needs; None: it runs whole)
STOPS: dict[str, tuple[int, str | None]] = {
    # a move of an unassigned device, of one whose assignee may hold it in the destination, and its refusals
    "lc-01": (4, None), "lc-02": (4, None), "lc-04": (9, None),
    # a move that would end the assignment: its identity job is not made yet (Issue #500 and Issue #501)
    "lc-03": (0, "1: device.move is not carried"),
    "lc-05": (0, "1: firmware.update is not carried"),
    # an assignee who left the destination is refused at the apply; then the case opens a health read, a route this core
    # does not serve (what follows is in ``test_device_move.py``)
    "lc-06": (2, "7: a step this core does not serve (read)"),
    # the removal, its answers to the owner, the assignee and an Instance Admin, and the fleet's inventory without it;
    # then the reference's health read of the removed device (this core serves no read route)
    "lc-07": (6, "12: a step this core does not serve (read)"),
    # a removed and a revoked device are not enrolled again with their node key; another key is bound as a new device
    "lc-08": (9, None),
    "lc-09": (5, None),
    "lc-10": (0, "1: a step this core does not serve (read)"),
    "lc-11": (0, "1: firmware.update is not carried"),
    "lc-12": (12, None),
    "lc-13": (27, None),
    "lc-14": (11, None),
    "lc-15": (1, "2: device.assign is not carried"),
    "lc-16": (0, "1: a step this core does not serve (read)"),
    "lc-17": (0, "1: a world of more than one peer"), "lc-18": (0, "1: a world of more than one peer"),
}


class Lifecycle(Reads):
    """The reads adapter with the job steps the lifecycle cases make."""


def _expected(e: dict) -> dict:
    """The case's expectation without what this core numbers its own way."""
    body = e.get("body")
    if isinstance(body, dict) and "device_rev" in body:
        e = {**e, "body": {k: v for k, v in body.items() if k != "device_rev"}}
    return e


def replay(rig, case) -> tuple[list[str], int, str | None]:
    """The mismatches, the steps compared, and where the case stopped (``<n>: <why>``), if it did."""
    if "peers" in case.get("setup", {}):
        return [], 0, "1: a world of more than one peer"
    try:
        a = Lifecycle(rig, merge(WORLD, case.get("setup", {})))
    except Unmet as e:
        return [], 0, f"1: {e}"
    bad: list[str] = []
    ran, stopped, vars_, bodies = 0, None, {}, {}
    try:
        for i, st in enumerate(case["steps"], 1):
            kind, where = st["do"], f"{case['id']} step {i} ({st['do']})"
            if st.get("peer", "peer-a") != "peer-a":
                stopped = f"{i}: a step at another peer"
            elif kind in SKIPPED:
                continue
            elif kind == "tick":
                rig.clock.advance(st["seconds"])
                continue
            elif kind == "world":
                try:
                    a.world_step(st)
                    continue
                except Unmet as e:
                    stopped = f"{i}: {e}"
            elif kind in READS:
                status, out = a.read(st, vars_)
                e = st["expect"]
                ok = status == e["status"] and ("code" not in e or out.get("code") == e["code"]) and (
                    "body" not in e or status != 200 or subset_covered(e["body"], out))
                if not ok:
                    bad.append(f"{where}: status {status}, expected {e['status']} {e.get('code', '')} "
                               f"({json.dumps(out)[:300]}; wanted {json.dumps(covered(e.get('body')))[:300]})")
                ran += 1
                continue
            elif kind in SERVED or kind in JOB_STEPS:
                status, out = a.operation(st) if kind in SERVED else a.job_operation(st)
                e = _expected(st["expect"])
                if status == 501 and out.get("code") == "not_enabled" and e["status"] != 501:
                    stopped = f"{i}: {st.get('body', {}).get('operation', kind)} is not carried"
                else:
                    a.number_jobs(out)
                    a.learn(e.get("body"), out)
                    view = a.case_view(out)
                    bad += check(where, e, status, view)
                    bodies[i] = view
                    if "same_body_as" in e and json.dumps(view) != json.dumps(bodies.get(e["same_body_as"])):
                        bad.append(f"{where}: the answer is not byte for byte the answer of step {e['same_body_as']}")
                    ran += 1
                    continue
            else:
                stopped = f"{i}: a step this core does not serve ({kind})"
            break
    finally:
        a.c.close()
    return bad, ran, stopped


def subset_covered(want, have) -> bool:
    from test_devices_enrolment_cases import subset
    return subset(covered(want), have)


@pytest.mark.parametrize("case", ALL, ids=[c["id"] for c in ALL])
def test_the_lifecycle_case_as_far_as_the_core_goes(rig, case):  # noqa: F811
    bad, ran, stopped = replay(rig, case)
    assert bad == []
    assert (ran, stopped) == STOPS[case["id"]], (ran, stopped)



def test_every_lifecycle_case_is_named_and_the_four_changes_are_replayed():
    assert [c["id"] for c in ALL] == [f"lc-{n:02d}" for n in range(1, 19)] and set(STOPS) == {c["id"] for c in ALL}
    done = {st["body"]["operation"] for c in ALL for st in c["steps"] if st["do"] == "preview" and "body" in st
            and STOPS[c["id"]][1] is None}
    assert {"device.move", "device.remove", "device.revoke", "device.report_lost"} <= done  # whole cases make all four
    # the cases that are replayed whole or nearly (more than their first step) are the ones about these three changes and a move
    assert {k for k, (n, _) in STOPS.items() if n > 1} \
        == {"lc-01", "lc-02", "lc-04", "lc-06", "lc-07", "lc-08", "lc-09", "lc-12", "lc-13", "lc-14"}


def test_the_adapter_fails_a_lifecycle_case_whose_expectation_is_not_met(rig):  # noqa: F811
    case = {"id": "self-lc", "steps": [
        {"do": "preview", "actor": "u-owner-a", "device": "dev-1", "body": {"operation": "device.revoke"}, "as": "p1",
         "expect": {"status": 200}},
        {"do": "apply", "actor": "u-owner-a", "preview": "$p1", "idem": "k-1", "confirm": "$p1",
         "expect": {"status": 200}}]}
    bad, ran, stopped = replay(rig, case)
    assert (ran, stopped) == (2, None) and len(bad) == 1 and "status 202, expected 200" in bad[0]
