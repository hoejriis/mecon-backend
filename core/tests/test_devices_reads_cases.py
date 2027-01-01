"""The device-management contract's reads of a device and of a fleet's devices (``getDevice``, ``listFleetDevices``),
replayed against this core's routes, and the rules of those reads the cases cannot say for a core that holds less
than the reference does.

The cases are the contract's own (``cases/access.json``, ``fleets.json``, ``discovery.json``), read in place and
started from ``cases/world.json`` as ``test_devices_enrolment_cases`` does (the adapter is that file's). Only the steps
``device`` and ``inventory`` are replayed, up to a later ``hello`` (this core reads one only at the enrolment); every other step of those cases is another operation, not served here, and
is skipped. This core holds a device's fleet, role, lifecycle, assignee, what it said of itself when it enrolled
(hardware, firmware version, capabilities) and the last live status it received, and was never told a device's name,
battery, uptime, packets, health or update: the reference's world has them, so a case's expectation of them is not
compared (``COVERED`` names what is). ``test_what_the_core_was_never_told_is_null`` and
``test_the_view_is_its_contract_members_and_nothing_else`` hold those two sides.
"""
from __future__ import annotations

import json

import pytest

from devices_helpers import enrolled, tx
from mecon_core.devices import store as dstore
from test_devices_enrolment_cases import CASES, WORLD, Adapter, merge, rig, subset  # noqa: F401 (rig: a fixture)

COVERED = {"items", "next_cursor", "device_id", "fleet_id", "role", "assigned_user_id", "lifecycle", "online",
           "hardware", "firmware_version", "reported"}
CASE_IDS = {"acc-01", "acc-02", "acc-03", "acc-04", "inv-01", "inv-02", "inv-03", "inv-04", "inv-05", "inv-06",
            "inv-07", "inv-08", "inv-09", "cap-05"}
SERVED = {"device": "/device-management/devices/read", "inventory": "/device-management/fleets/devices"}
FILES = ("access.json", "fleets.json", "discovery.json")
ALL = [c for f in FILES for c in json.loads((CASES / f).read_text("utf-8"))["cases"] if c["id"] in CASE_IDS]
ITEM = {"device_id", "fleet_id", "role", "hardware", "reported", "assigned_user_id", "firmware_version", "online",
        "needs_recovery", "lifecycle", "identity_sync", "update", "health", "presence", "device_rev", "name",
        "last_heard_at", "battery", "uptime", "packets"}
VIEW = ITEM - {"name", "last_heard_at", "battery", "uptime", "packets"}


def covered(want):
    """The part of an expectation this core can answer: its own members."""
    if isinstance(want, list):
        return [covered(w) for w in want]
    if not isinstance(want, dict):
        return want
    return {k: covered(v) for k, v in want.items() if k in COVERED}


class Reads(Adapter):
    def _seed(self) -> None:
        super()._seed()
        for did, d in self.world["devices"].items():
            self._said(did, d)
            if d.get("online"):  # the world's device that is online has sent a live status now
                tx(self.c, lambda c, i=did: dstore.record_presence(c, i, True, "device", "b1", self.now()))

    def _said(self, did: str, d: dict) -> None:
        """What the world's device said of itself, where this core holds it: the hello of its enrolment."""
        said = {"hardware": d["hardware"], "capabilities": d.get("capabilities", [])}
        if d.get("firmware") is not None:
            said["firmware_version"] = d["firmware"]
        self.c.execute("UPDATE devices_enrolments SET hello = ? WHERE device_id = ?", (json.dumps(said), did))

    def world_step(self, st) -> None:
        if st["op"] == "device" and "fleet" in st["set"]:  # a move: the assignment ends first, as the contract's move does
            did, to = st["device"], st["set"]["fleet"]

            def move(c):
                if dstore.live_holder(c, did) is not None:
                    dstore.unassign(c, did, self.now())
                c.execute("UPDATE devices_devices SET fleet_id = ? WHERE device_id = ?", (to, did))
            tx(self.c, move)
            return
        super().world_step(st)

    def read(self, st, vars_: dict) -> tuple[int, dict]:
        body = {"caller": self.caller(st.get("actor"))}
        if st["do"] == "device":
            body["device_id"] = st["device"]
        else:
            body["fleet_id"] = st["fleet"]
            for k in ("limit", "cursor"):
                if k in st:
                    v = st[k]
                    body[k] = vars_[v[1:]] if isinstance(v, str) and v.startswith("$") else v
        r = self.rig.post(SERVED[st["do"]], body)
        return r.status_code, r.json()


def replay(rig, case) -> tuple[list[str], int]:
    a = Reads(rig, merge(WORLD, case.get("setup", {})))
    bad, ran, vars_ = [], 0, {}
    try:
        for i, st in enumerate(case["steps"], 1):
            where = f"{case['id']} step {i} ({st['do']})"
            if st["do"] in SERVED:
                status, out = a.read(st, vars_)
                e = st["expect"]
                if status != e["status"]:
                    bad.append(f"{where}: status {status}, expected {e['status']} ({json.dumps(out)[:300]})")
                if "code" in e and out.get("code") != e["code"]:
                    bad.append(f"{where}: code {out.get('code')}, expected {e['code']}")
                if "body" in e and status == 200 and not subset(covered(e["body"]), out):
                    bad.append(f"{where}: expected {json.dumps(covered(e['body']))[:500]}, got {json.dumps(out)[:900]}")
                if "as" in st and status == 200:
                    vars_[st["as"]] = out["next_cursor"]
                ran += 1
            elif st["do"] == "hello":
                break  # a later hello never reaches this core: what follows from one is not replayed
            elif st["do"] == "tick":
                rig.clock.advance(st["seconds"])
            elif st["do"] == "world":
                a.world_step(st)
    finally:
        a.c.close()
    return bad, ran


@pytest.mark.parametrize("case", ALL, ids=[c["id"] for c in ALL])
def test_the_contracts_read_case_against_the_core(rig, case):
    bad, ran = replay(rig, case)
    assert bad == [] and ran > 0


def test_every_named_case_exists():
    assert {c["id"] for c in ALL} == CASE_IDS


def test_the_adapter_fails_a_case_whose_expectation_is_not_met(rig):
    case = {"id": "self-01", "steps": [{"do": "device", "actor": "u-owner-a", "device": "dev-1",
                                        "expect": {"status": 404}}]}
    bad, ran = replay(rig, case)
    assert ran == 1 and len(bad) == 1 and "status 200, expected 404" in bad[0]


# -- what the core holds, on its own terms -------------------------------------------------------------------------------

def _seeded(rig, case_id="inv-01"):
    case = next(c for c in ALL if c["id"] == case_id)
    return Reads(rig, merge(WORLD, case.get("setup", {})))


def _item(a, actor, device):
    r = a.rig.post(SERVED["device"], {"caller": a.caller(actor), "device_id": device})
    return r.status_code, r.json()


def _page(a, actor, fleet, **q):
    r = a.rig.post(SERVED["inventory"], {"caller": a.caller(actor), "fleet_id": fleet, **q})
    return r.status_code, r.json()


def test_what_the_core_was_never_told_is_null(rig):
    a = _seeded(rig)
    try:
        a.c.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, created_at, updated_at) "
                    "VALUES ('dev-never', 'fl-a', 'repeater', 'never', 12345, 12345)")
        status, d = _item(a, "u-owner-a", "dev-never")
        assert status == 200 and d["device_id"] == "dev-never"
        assert d["firmware_version"] is None and d["health"] is None and d["update"] is None and d["reported"] == []
        assert d["assigned_user_id"] is None and d["online"] is False
        assert d["presence"] == {"state": "offline", "reason": None, "mode": None, "since": 12345}
        status, page = _page(a, "u-owner-a", "fl-a", limit=200)
        never = next(i for i in page["items"] if i["device_id"] == "dev-never")
        assert never["last_heard_at"] is None and never["name"] is None and never["battery"] is None
        assert never["uptime"] is None and never["packets"] is None and never["firmware_version"] is None
    finally:
        a.c.close()


def test_what_the_device_said_when_it_enrolled_is_shown_as_reported(rig):
    a = _seeded(rig)
    try:
        a.c.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, created_at, updated_at) "
                    "VALUES ('dev-said', 'fl-a', 'repeater', 'said', 12345, 12345)")
        by = a.c.execute("SELECT account_id FROM identity_accounts LIMIT 1").fetchone()[0]
        enrolled(a.c, "dev-said", ["health.read"], by)
        status, d = _item(a, "u-owner-a", "dev-said")
        assert status == 200 and (d["hardware"], d["firmware_version"]) == ("hw", "0.3.20")
        assert d["reported"] == ["hardware", "firmware_version", "capabilities"]
        assert "health.read" not in json.dumps(d)  # that it reported them, not what they are
    finally:
        a.c.close()


def test_a_device_heard_shows_when_and_is_offline_once_its_status_is_stale(rig):
    a = _seeded(rig)
    try:
        heard = a.now()
        status, d = _item(a, "u-owner-a", "dev-1")
        assert d["online"] is True and d["presence"] == {"state": "online", "reason": None, "mode": None,
                                                         "since": heard}
        assert next(i for i in _page(a, "u-owner-a", "fl-a")[1]["items"] if i["device_id"] == "dev-1"
                    )["last_heard_at"] == heard
        rig.clock.advance(dstore.PRESENCE_STALE_S + 1)
        status, d = _item(a, "u-owner-a", "dev-1")
        assert d["online"] is False and d["presence"]["state"] == "offline"
        assert d["presence"]["since"] == heard  # the last status held, not the time of the read
        assert next(i for i in _page(a, "u-owner-a", "fl-a")[1]["items"] if i["device_id"] == "dev-1"
                    )["last_heard_at"] == heard
    finally:
        a.c.close()


def test_a_revoked_device_is_never_online_whatever_it_last_said(rig):
    a = _seeded(rig)
    try:
        a.c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = 'dev-1'")
        status, d = _item(a, "u-owner-a", "dev-1")
        assert d["lifecycle"] == "revoked" and d["online"] is False and d["presence"]["state"] == "offline"
    finally:
        a.c.close()


def test_the_view_is_its_contract_members_and_nothing_else(rig):
    a = _seeded(rig)
    try:
        status, d = _item(a, "u-owner-a", "dev-1")
        assert status == 200 and set(d) == VIEW and set(d["presence"]) == {"state", "reason", "mode", "since"}
        status, page = _page(a, "u-owner-a", "fl-a")
        assert page["items"] and all(set(i) == ITEM for i in page["items"])
        # a key, an address and the other fleet's devices are not in any answer (a label: test_what_the_core_was_never_told_is_null)
        text = json.dumps([d, page])
        for (node_key,) in a.c.execute("SELECT node_key FROM devices_identities"):
            assert node_key is None or node_key not in text
        assert "example.org" not in text and all(i["fleet_id"] == "fl-a" for i in page["items"])
    finally:
        a.c.close()


def test_a_device_user_reads_only_their_device_and_a_member_is_told_forbidden(rig):
    a = _seeded(rig)
    try:
        assert _item(a, "u-user-1", "dev-1")[0] == 200
        assert _item(a, "u-user-1", "dev-2") == (403, {"code": "forbidden", "retryable": False})
        assert _item(a, "u-user-1", "dev-3")[0] == 403  # unassigned, of their fleet
        assert _item(a, "u-user-1", "dev-5")[0] == 404  # another fleet's
        assert _page(a, "u-user-1", "fl-a")[0] == 403
        assert _page(a, "u-user-1", "fl-b")[0] == 404
        assert _item(a, "u-owner-b", "dev-1")[0] == 404 and _page(a, "u-owner-b", "fl-a")[0] == 404
    finally:
        a.c.close()


def test_pages_are_stable_when_a_device_is_added_between_them(rig):
    a = _seeded(rig)
    try:
        status, p1 = _page(a, "u-owner-a", "fl-a", limit=2)
        first = [i["device_id"] for i in p1["items"]]
        assert first == ["dev-1", "dev-2"] and p1["next_cursor"] == "dev-2"
        # one before the cursor (never shown to this walk) and one after it, between the pages
        for did in ("dev-0", "dev-35"):
            a.c.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, created_at, updated_at) "
                        "VALUES (?, 'fl-a', 'companion', ?, 1, 1)", (did, did))
        seen, cursor = list(first), p1["next_cursor"]
        while cursor is not None:
            status, p = _page(a, "u-owner-a", "fl-a", limit=2, cursor=cursor)
            assert status == 200
            seen += [i["device_id"] for i in p["items"]]
            cursor = p["next_cursor"]
        assert len(seen) == len(set(seen)) and seen == sorted(seen)
        assert "dev-35" in seen and "dev-0" not in seen
        assert {"dev-1", "dev-2", "dev-3", "dev-4", "dev-6", "dev-7", "dev-8", "dev-m1"} <= set(seen)
        # a device added in another fleet is on no page of this one
        a.c.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, created_at, updated_at) "
                    "VALUES ('dev-36', 'fl-b', 'companion', 'x', 1, 1)")
        assert "dev-36" not in [i["device_id"] for i in _page(a, "u-owner-a", "fl-a", limit=200)[1]["items"]]
    finally:
        a.c.close()


def test_a_limit_or_cursor_out_of_bounds_is_invalid_only_to_the_owner(rig):
    a = _seeded(rig)
    try:
        for q in ({"limit": 0}, {"limit": 201}, {"limit": 1.5}, {"limit": True}, {"limit": "5"}, {"cursor": ".."},
                  {"cursor": "a b"}, {"cursor": 5}):
            assert _page(a, "u-owner-a", "fl-a", **q)[0:1] == (422,), q
            assert _page(a, "u-outsider", "fl-a", **q)[0] == 404, q
            assert _page(a, "u-user-1", "fl-a", **q)[0] == 403, q
        assert _page(a, "u-owner-a", "fl-a", limit=200)[0] == 200
    finally:
        a.c.close()


def test_the_walker_walks_both_operations_and_these_cases_reach_them():
    """The walker walks getDevice and listFleetDevices as fleet reads (each with its owner view), and every chosen case
    is found and reaches both operations, so a renamed or dropped case or route cannot leave either untested."""
    from walker import OPERATIONS

    assert {c["id"] for c in ALL} == CASE_IDS
    done = {st.get("do") for c in ALL for st in c.get("steps", ())}
    assert {"device", "inventory"} <= done
    assert OPERATIONS["getDevice"] == OPERATIONS["listFleetDevices"] == "fleet_reads"
