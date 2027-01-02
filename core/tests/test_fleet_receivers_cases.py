"""``GET /fleet-receivers`` against the contract's cases (contracts/fleet-receivers/v1/cases/cases.json), on a real core.

The cases' world maps onto the core's tables: an account per owner, a fleet per fleet with its owner role, and a device
with an enrolled identity (its node key) per receiver. A receiver in no fleet is not a device of this core, since every
core device is in a fleet. So moving one into a fleet creates its device, and moving one to no fleet removes the device.
A fleet transfer moves the fleet's owner role. ``unavailable`` makes the core's read fail.
"""
from __future__ import annotations

import json
import os
import secrets
import sqlite3
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from mecon_core import fleet_receivers
from mecon_core.app import create_app
from mecon_core.config import ConfigError, FleetReceiversConfig
from mecon_core.db import transaction
from mecon_core.devices import store as devices_store
from mecon_core.errors import StartRefused
from mecon_core.service import Core

from helpers import make_cfg

T0 = 1_800_000_000
CASES = json.loads((Path(__file__).resolve().parents[2] / "contracts/fleet-receivers/v1/cases/cases.json").read_text())
WORLD = CASES["world"]


def token_file(tmp_path, name: str, value: bytes) -> str:
    path = tmp_path / name
    path.write_bytes(value)
    os.chmod(path, 0o600)
    return str(path)


class World:
    def __init__(self, tmp_path):
        self.token = secrets.token_hex(32).encode()
        self.other_token = secrets.token_hex(32).encode()  # another operation's, e.g. the facade's
        self.accounts: dict[str, str] = {}
        cfg_tmp = tmp_path
        owner_id = f"acc_{secrets.token_hex(16)}"
        cfg = make_cfg(cfg_tmp, fleet_receivers=FleetReceiversConfig(
            token_file=token_file(tmp_path, "fr-token", self.token + b"\n"), owner_account_id=owner_id))
        self.core = Core(cfg, clock=lambda: T0).open()
        self.c = sqlite3.connect(self.core.path("core"), isolation_level=None)
        self.c.execute("PRAGMA foreign_keys = ON")
        self.accounts[WORLD["owner"]] = owner_id
        self.fleets: dict[str, str] = {}
        self.devices: dict[str, str] = {}   # receiver name -> device id
        self.keys = {name: r["key"] for name, r in WORLD["receivers"].items()}
        with transaction(self.c):
            for name in {WORLD["owner"], *(f["owner"] for f in WORLD["fleets"].values())}:
                self.account(name)
            for name, f in WORLD["fleets"].items():
                fid = f"flt_{secrets.token_hex(8)}"
                self.c.execute("INSERT INTO devices_fleets (fleet_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
                               (fid, name, T0, T0))
                self.c.execute("INSERT INTO devices_fleet_roles (fleet_id, account_id, role, granted_at) "
                               "VALUES (?, ?, 'owner', ?)", (fid, self.accounts[f["owner"]], T0))
                self.fleets[name] = fid
            for name, r in WORLD["receivers"].items():
                if r["fleet"] is not None:
                    self.add(name, r["key"], r["fleet"])

    def account(self, name: str) -> str:
        if name not in self.accounts:
            self.accounts[name] = f"acc_{secrets.token_hex(16)}"
        self.c.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, "
                       "created_at, updated_at) VALUES (?, ?, ?, 0, 'active', ?, ?)",
                       (self.accounts[name], f"{name}@example.org", name, T0, T0))
        return self.accounts[name]

    def add(self, name: str, key: str, fleet: str) -> None:
        device_id = f"dev_{secrets.token_hex(8)}"
        uid = secrets.token_hex(16)
        self.c.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, created_at, updated_at) "
                       "VALUES (?, ?, 'repeater', ?, ?, ?)", (device_id, self.fleets[fleet], name[:64] or "rx", T0, T0))
        self.c.execute("INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, "
                       "enrolment_id, usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)",
                       (device_id, uid, key.lower(), uid, "A" * 86 + "==", f"enr_{device_id}", T0))  # the core stores keys lower-case
        self.devices[name] = device_id

    def move(self, name: str, to: str | None) -> None:
        with transaction(self.c):
            if name in self.devices and to is None:
                d = self.devices.pop(name)
                self.c.execute("DELETE FROM devices_identities WHERE device_id = ?", (d,))
                self.c.execute("DELETE FROM devices_devices WHERE device_id = ?", (d,))
            elif name in self.devices:
                self.c.execute("UPDATE devices_devices SET fleet_id = ? WHERE device_id = ?",
                               (self.fleets[to], self.devices[name]))
            elif to is not None:
                self.add(name, self.keys[name], to)

    def transfer(self, fleet: str, to: str) -> None:
        fid = self.fleets[fleet]
        with transaction(self.c):
            # The new owner first: the core refuses to leave a fleet with no owner (last_owner).
            self.c.execute("INSERT INTO devices_fleet_roles (fleet_id, account_id, role, granted_at) "
                           "VALUES (?, ?, 'owner', ?)", (fid, self.accounts[to], T0))
            self.c.execute("DELETE FROM devices_fleet_roles WHERE fleet_id = ? AND account_id != ?",
                           (fid, self.accounts[to]))

    def generate(self, n: int, fleet: str) -> None:
        with transaction(self.c):
            for i in range(n):
                self.add(f"gen{i}", secrets.token_hex(32), fleet)


def request(client: TestClient, w: World, req: dict, versions: dict[str, str]):
    headers = {}
    which = req.get("service_token", "valid")
    if which == "valid":
        headers["authorization"] = "Bearer " + w.token.decode()
    elif which == "wrong":
        headers["authorization"] = "Bearer " + secrets.token_hex(32)
    elif which == "other_operation":
        headers["authorization"] = "Bearer " + w.other_token.decode()
    elif which != "absent":
        raise AssertionError(f"unknown service_token {which!r}")
    if "if_none_match" in req:
        headers["if-none-match"] = f'"{versions[req["if_none_match"]]}"'
    return client.get("/fleet-receivers", headers=headers)


def check(resp, expect: dict, w: World, versions: dict[str, str]) -> None:
    assert resp.status_code == expect["status"], resp.text
    assert resp.headers.get("cache-control") == "no-store"
    if expect["status"] == 304:
        assert resp.content == b""
        return
    body = resp.json()
    if "error" in expect:
        assert body == {"error": expect["error"]}
        return
    assert set(body) == {"version", "own", "fleeted"}
    assert resp.headers["etag"] == f'"{body["version"]}"'
    own, fleeted = set(body["own"]), set(body["fleeted"])
    assert len(own) == len(body["own"]) and len(fleeted) == len(body["fleeted"])  # every receiver once
    assert own <= fleeted
    key = lambda n: w.keys[n].lower()  # noqa: E731 - the cases compare keys without case
    if "own" in expect:
        assert own == {key(n) for n in expect["own"]}
    if "fleeted" in expect:
        assert fleeted == {key(n) for n in expect["fleeted"]}
    for n in expect.get("not_in", []):
        assert key(n) not in own and key(n) not in fleeted
    if "own_count" in expect:
        assert len(own) == expect["own_count"]
    if "fleeted_count" in expect:
        assert len(fleeted) == expect["fleeted_count"]
    if "capture_version" in expect:
        versions[expect["capture_version"]] = body["version"]
    if "version_differs_from" in expect:
        assert body["version"] != versions[expect["version_differs_from"]]


@pytest.mark.parametrize("case", CASES["cases"], ids=[c["name"] for c in CASES["cases"]])
def test_case(tmp_path, case, monkeypatch):
    w = World(tmp_path)
    versions: dict[str, str] = {}
    real_read = w.core.read
    try:
        with TestClient(create_app(w.core, close_on_shutdown=False)) as client:
            for step in case["steps"]:
                if "act" in step:
                    act = step["act"]
                    if "move" in act:
                        w.move(act["move"], act["to"])
                    elif "transfer" in act:
                        w.transfer(act["transfer"], act["to"])
                    elif "generate" in act:
                        w.generate(act["generate"], act["to"])
                    elif "unavailable" in act:
                        def broken(*a, **k):
                            raise sqlite3.OperationalError("disk I/O error")
                        monkeypatch.setattr(w.core, "read", broken if act["unavailable"] else real_read)
                    else:
                        raise AssertionError(f"unknown act {act}")
                else:
                    check(request(client, w, step["request"], versions), step["expect"], w, versions)
    finally:
        w.c.close()
        w.core.close()


def test_every_case_is_replayed():
    assert len(CASES["cases"]) == 15


def test_owner_not_enabled_is_503_not_empty_sets(tmp_path):
    w = World(tmp_path)
    try:
        w.c.execute("UPDATE identity_accounts SET state = 'disabled' WHERE account_id = ?", (w.accounts[WORLD["owner"]],))
        with TestClient(create_app(w.core, close_on_shutdown=False)) as client:
            resp = request(client, w, {}, {})
        assert resp.status_code == 503 and resp.json() == {"error": "core_unavailable"}
    finally:
        w.c.close()
        w.core.close()


def test_a_revoked_device_stays_fleeted(tmp_path):
    """Leaving a revoked or lost receiver out would make it count as fleet-less, which the public map lists."""
    w = World(tmp_path)
    try:
        w.c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (w.devices["other_rx"],))
        with TestClient(create_app(w.core, close_on_shutdown=False)) as client:
            body = request(client, w, {}, {}).json()
        assert w.keys["other_rx"].lower() in body["fleeted"]
    finally:
        w.c.close()
        w.core.close()


def test_a_removed_device_leaves_own_and_stays_fleeted(tmp_path):
    """It is nobody's receiver any more, but its hearings must not count as a fleet-less receiver's."""
    w = World(tmp_path)
    try:
        with TestClient(create_app(w.core, close_on_shutdown=False)) as client:
            before = request(client, w, {}, {}).json()
            key = before["own"][0]
            device_id, = w.c.execute("SELECT device_id FROM devices_identities WHERE node_key = ?", (key,)).fetchone()
            with transaction(w.c):
                devices_store.end_credentials(w.c, device_id, "remove", T0 + 1, "test")
            after = request(client, w, {}, {}).json()
        assert after["own"] == [k for k in before["own"] if k != key]
        assert after["fleeted"] == before["fleeted"]
        assert after["version"] != before["version"]
    finally:
        w.c.close()
        w.core.close()


def test_token_is_read_whole_and_checked_exactly(tmp_path):
    assert not fleet_receivers._token_ok(b"x" * 32, None)
    assert not fleet_receivers._token_ok(b"x" * 32, "x" * 32)                 # no Bearer scheme
    assert not fleet_receivers._token_ok(b"x" * 32, "Bearer " + "x" * 31)
    assert not fleet_receivers._token_ok(b"x" * 32, "Bearer " + "x" * 33)
    assert fleet_receivers._token_ok(b"x" * 32, "Bearer " + "x" * 32)


def test_a_token_file_must_be_this_operations_own(tmp_path):
    shared = secrets.token_hex(32).encode()
    cfg = FleetReceiversConfig(token_file=token_file(tmp_path, "t", shared), owner_account_id="acc_x")
    with pytest.raises(ConfigError, match="another operation's token"):
        fleet_receivers.read_token(cfg, other_tokens=(shared,))
    assert fleet_receivers.read_token(cfg, other_tokens=(b"y" * 64,)) == shared
    short = FleetReceiversConfig(token_file=token_file(tmp_path, "s", b"short"), owner_account_id="acc_x")
    with pytest.raises(ConfigError, match="fewer than 32"):
        fleet_receivers.read_token(short)
    loose = tmp_path / "loose"
    loose.write_bytes(shared)
    os.chmod(loose, 0o644)
    with pytest.raises(ConfigError, match="permissions"):
        fleet_receivers.read_token(FleetReceiversConfig(token_file=str(loose), owner_account_id="acc_x"))


def test_a_bad_token_file_refuses_the_start(tmp_path):
    cfg = make_cfg(tmp_path, fleet_receivers=FleetReceiversConfig(token_file=str(tmp_path / "absent"),
                                                                    owner_account_id="acc_x"))
    core = Core(cfg, clock=lambda: T0).open()
    try:
        with pytest.raises(StartRefused, match="fleet_receivers"):
            create_app(core, close_on_shutdown=False)
    finally:
        core.close()


def test_without_the_table_the_route_is_not_served(tmp_path):
    core = Core(make_cfg(tmp_path), clock=lambda: T0).open()
    try:
        with TestClient(create_app(core, close_on_shutdown=False)) as client:
            assert client.get("/fleet-receivers").status_code == 404
    finally:
        core.close()


def test_a_fleet_the_owner_is_only_a_member_of_is_not_own(tmp_path):
    """``own`` is the owner's fleets by the owner role; a member of another fleet does not make its receivers own."""
    w = World(tmp_path)
    try:
        w.c.execute("INSERT INTO devices_fleet_roles (fleet_id, account_id, role, granted_at) VALUES (?, ?, 'member', ?)",
                    (w.fleets["other"], w.accounts[WORLD["owner"]], T0))
        with TestClient(create_app(w.core, close_on_shutdown=False)) as client:
            body = request(client, w, {}, {}).json()
        assert w.keys["other_rx"].lower() not in body["own"]
        assert w.keys["other_rx"].lower() in body["fleeted"]
    finally:
        w.c.close()
        w.core.close()


def test_an_answer_over_the_byte_bound_is_503_too_many(tmp_path, monkeypatch):
    """The 2 MiB bound on the whole answer, checked with a smaller bound (two full sets are about 1.4 MB)."""
    from mecon_core.devices import api as devices_api
    w = World(tmp_path)
    try:
        monkeypatch.setattr(devices_api, "RECEIVERS_MAX_BYTES", 200)
        with TestClient(create_app(w.core, close_on_shutdown=False)) as client:
            resp = request(client, w, {}, {})
        assert resp.status_code == 503 and resp.json() == {"error": "too_many"}
    finally:
        w.c.close()
        w.core.close()


def test_one_key_over_the_bound_is_503_too_many(tmp_path):
    """Exactly 10,001 keys in fleeted (the world's 3 plus 9,998): one over the bound, not a shortened list. The contract's
    own case is several keys over, so this pins the boundary itself."""
    w = World(tmp_path)
    try:
        w.generate(9998, "other")
        with TestClient(create_app(w.core, close_on_shutdown=False)) as client:
            resp = request(client, w, {}, {})
        assert resp.status_code == 503 and resp.json() == {"error": "too_many"}
    finally:
        w.c.close()
        w.core.close()
