"""The access-tokens contract's cases (contracts/access-tokens/v1/cases), read in place and replayed against this core.

Each case starts from ``cases/world.json`` (with its ``setup`` patch: objects merge, arrays replace), seeded into a
fresh core with the case's own ids for accounts, fleets and devices, and the core's clock at the world's ``now``.
The adapter maps each step onto the core:

- ``mint``, ``list``, ``revoke``: the core operations, each with a new session of the actor (a made-up reference for
  no actor); ``bearer`` is ``bearer_presented``. The core answers ``{code, retryable}``; the facade adds the rest of
  the Reader API's error body, so only the status and the code are compared, and a success body as the case says.
- ``use`` ``api``: what the facade does with ``Authorization: Bearer``: the session lookup with
  ``credential_kind: agent_token`` (``unknown`` is 401, ``out_of_scope`` 403 ``forbidden``, an area the Caller has
  ``forbidden`` 403), then a core operation in the area carrying the token's ``session_ref``: ``listDevices`` and
  ``readEvents`` for a read of ``devices`` and ``events``; for a named device, a write, or an area this core serves
  no operation in, a test operation declared through ``access.core_operation`` with a capability of that area (the
  core has no such operation yet). The core's 404 is ``not_found``, its 403 ``session_ended`` 401 and its 429
  ``rate_limited``.
- ``use`` ``hold`` and ``dfu``: ``tokens.api.verify_device_token`` (101 or 403; 200 or 404, the job's device and its
  being open from the world). The socket itself is not built: the adapter keeps the holds it accepted, and after each
  step closes, with the refused frame and 1008, every hold whose token the tables show revoked, as the socket will.
- ``world``: the change through the core's own path where it has one (``identity`` disable, ``devices`` role removal
  and assignment), else through the tables and the tokens api (a device's move, its enrolment revoked or retired, a
  fleet transferred: the core has none of these transitions yet).
- ``peek``: the tokens audit log, the revocation feed's token rows, and the adapter's holds and frames.
"""
from __future__ import annotations

import copy
import json
import pathlib
import re

import pytest
from starlette.testclient import TestClient

from devices_helpers import tx
from helpers import make_cfg
from identity_helpers import BASE_URL, ORIGIN, Clock, Recorder, Rig, key_file, token_file
from mecon_core import access
from mecon_core.app import create_app
from mecon_core.config import IdentityConfig
from mecon_core.devices import store as dstore
from mecon_core.db import connect
from mecon_core.identity import api as identity_api
from mecon_core.identity import store as istore
from mecon_core.service import Core
from mecon_core.tokens import api as tokens_api

CASES = pathlib.Path(__file__).resolve().parents[2] / "contracts/access-tokens/v1/cases"
WORLD = json.loads((CASES / "world.json").read_text("utf-8"))["world"]
FILES = sorted(p for p in CASES.glob("*.json") if p.name not in ("world.json", "cases.schema.json"))
ALL = [(p.stem, c) for p in FILES for c in json.loads(p.read_text("utf-8"))["cases"]]
REFUSED_FRAME = {"type": "refused", "reason": "connector token revoked"}
AREAS = ("devices", "messaging", "send", "events", "observations", "fleet", "admin")


@pytest.fixture
def rig(tmp_path):
    """The identity rig with its clock at the world's ``now`` from the start (a clock set back after the start would
    race the start's session sweep)."""
    clock = Clock(WORLD["now"])
    core = Core(make_cfg(tmp_path), clock=clock).open()
    path, token = token_file(tmp_path)
    cfg = IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                         hmac_key_file=key_file(tmp_path))
    mailer = Recorder()
    ident = identity_api.Identity(core, cfg, mailer=mailer, clock=clock, sweep_s=3600)
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident)) as client:
        yield Rig(core, ident, client, token, clock, mailer)
    core.close()


def merge(base, patch):
    if not isinstance(patch, dict):
        return copy.deepcopy(patch)
    out = copy.deepcopy(base) if isinstance(base, dict) else {}
    for k, v in patch.items():
        out[k] = merge(out.get(k), v) if isinstance(v, dict) and isinstance(out.get(k), dict) else copy.deepcopy(v)
    return out


def subset(want, have) -> bool:
    if isinstance(want, dict):
        return isinstance(have, dict) and all(k in have and subset(v, have[k]) for k, v in want.items())
    if isinstance(want, list):
        return isinstance(have, list) and len(want) == len(have) and all(subset(a, b) for a, b in zip(want, have))
    return want == have and type(want) is type(have)


class Adapter:
    def __init__(self, rig, monkeypatch, world: dict) -> None:  # noqa: F811
        self.rig, self.world = rig, world
        self.c = connect(rig.core.path("core"))
        assert self.now() == world["now"]
        self.vars: dict[str, dict] = {}
        self.holds: list[dict] = []
        self.frames: list[dict] = []
        self._seed()
        self._test_operations(monkeypatch)

    def now(self) -> int:
        return int(self.rig.clock())

    def _seed(self) -> None:
        w, now = self.world, self.now()
        for uid, u in w["users"].items():
            self.c.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, "
                           "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                           (uid, f"{uid}@example.org", u.get("display_name", uid), int(u.get("admin") is True),
                            "disabled" if u.get("disabled") is True else "active", now, now))
        for fid, f in w["fleets"].items():
            self.c.execute("INSERT INTO devices_fleets (fleet_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
                           (fid, fid, now, now))
            for owner in f["owners"]:
                self.c.execute("INSERT INTO devices_fleet_roles (fleet_id, account_id, role, granted_at) "
                               "VALUES (?, ?, 'owner', ?)", (fid, owner, now))
        for did, d in w["devices"].items():
            self.c.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, created_at, updated_at) "
                           "VALUES (?, ?, 'companion', ?, ?, ?)", (did, d["fleet"], did, now, now))
            if d.get("assigned"):
                tx(self.c, self._assign, did, d["assigned"])

    def _assign(self, c, device_id: str, user: str, actor: str = dstore.LOCAL_OPERATOR) -> None:
        """Assign through the devices store, as a reassignment is made: the live assignment ended, then the new one.
        Assigning the device to its holder changes nothing. The user joins the device's fleet as a member if it has
        no role."""
        now = self.now()
        holder = dstore.live_holder(c, device_id)
        if holder == user:
            return
        if holder is not None:
            dstore.unassign(c, device_id, now, actor)
        fleet_id = c.execute("SELECT fleet_id FROM devices_devices WHERE device_id = ?", (device_id,)).fetchone()[0]
        if dstore.role_of(c, fleet_id, user) is None:
            dstore.grant_role(c, fleet_id, user, "member", now, actor)
        dstore.assign(c, device_id, user, now, actor)

    def _test_operations(self, monkeypatch) -> None:
        """Core operations with a capability of each area (a read, a write, and a read of one device), which the core
        does not serve yet, declared through the real wrapper so the resolver decides."""
        app = self.rig.client.app

        async def answer(allowed, body):
            return 200, {"ok": True}
        for area in AREAS:
            for kind, write in (("read", False), ("write", True)):
                name = f"test.{area}.{kind}"
                monkeypatch.setitem(access.CAPABILITIES, name, access.Capability(
                    name, "account", frozenset({"self"}), content=False, served=True, source="core", area=area,
                    write=write))
                app.router.routes.append(access.core_operation(self.rig.identity, f"/test/{area}/{kind}",
                                                               f"test_{area}_{kind}", capability=name,
                                                               request=lambda b: b, answer=answer))
        monkeypatch.setitem(access.CAPABILITIES, "test.device", access.Capability(
            "test.device", "device", frozenset({"assigned_user", "fleet_owner", "instance_admin"}), content=False,
            served=True, source="core", area="devices"))
        app.router.routes.append(access.core_operation(
            self.rig.identity, "/test/device", "test_device", capability="test.device", request=lambda b: b,
            answer=answer, resource=lambda b: b["device"]))

    # ---- values ----

    def secret(self, v):
        return self.vars[v[1:]]["secret"] if isinstance(v, str) and v.startswith("$") else v

    def token_id(self, v):
        return self.vars[v[1:]]["id"] if isinstance(v, str) and v.startswith("$") else v

    def caller(self, actor):
        if actor is None:
            return {"user_id": "u-nobody", "session_ref": "sref_" + "0" * 32}
        s = tx(self.c, istore.create_session, actor, self.now())
        return {"user_id": actor, "session_ref": s.session_ref}

    # ---- steps ----

    def operation(self, st) -> tuple[int, dict]:
        body = {"caller": self.caller(st.get("actor"))}
        if "bearer" in st:
            body["bearer_presented"] = True
        if st["do"] == "mint":
            body["token"] = st["body"]
            r = self.rig.post("/tokens/mint", body)
            if r.status_code == 201 and st.get("as"):
                self.vars[st["as"]] = {"id": r.json()["token"]["id"], "secret": r.json()["secret"]}
        elif st["do"] == "list":
            r = self.rig.post("/tokens/list", body)
        else:
            body["token_id"] = self.token_id(st["token"])
            r = self.rig.post("/tokens/revoke", body)
        return r.status_code, r.json()

    def lookup(self, body) -> tuple[int, dict]:
        r = self.rig.post("/lookup", body)
        return r.status_code, r.json()

    def use_api(self, st) -> tuple[int, dict]:
        write = st.get("write") is True
        status, caller = self.lookup({"credential": self.secret(st["token"]), "credential_kind": "agent_token",
                                      "purpose": "write" if write else "read", "origin": None,
                                      "sec_fetch_site": None})
        if status != 200:
            return (401, {"code": "unauthenticated"}) if caller["reason"] == "unknown" else (403, {"code": "forbidden"})
        area = st["area"]
        if caller["capabilities"][area] == "forbidden":
            return 403, {"code": "forbidden"}
        ref = {"user_id": caller["user_id"], "session_ref": caller["session_ref"]}
        if write:
            r = self.rig.post(f"/test/{area}/write", {"caller": ref})
        elif "device" in st:
            r = self.rig.post("/test/device", {"caller": ref, "device": st["device"]})
        elif area == "devices":
            r = self.rig.post("/reader/devices/list", {"caller": ref})
        elif area == "events":
            r = self.rig.post("/reader/events/read", {"caller": ref, "cursor": None, "wait_s": 0})
        else:
            r = self.rig.post(f"/test/{area}/read", {"caller": ref})
        out = r.json()
        if r.status_code == 200:
            return 200, {"user_id": caller["user_id"], "token_id": caller["session_ref"]}
        if r.status_code == 403 and out["code"] == "session_ended":
            return 401, {"code": "unauthenticated"}
        if r.status_code == 429:
            return 429, out
        return r.status_code, out

    def use_hold(self, st) -> int:
        with self.rig.core.read() as c:
            g = tokens_api.verify_device_token(c, self.secret(st["token"]), "hold", st["device"], self.now())
        if g is None:
            return 403
        self.holds.append({"token_id": g.token_id, "device_id": st["device"]})
        return 101

    def use_dfu(self, st) -> int:
        job = self.world.get("dfu_jobs", {}).get(st["job"])
        if job is None or job.get("open") is not True:
            return 404
        with self.rig.core.read() as c:
            g = tokens_api.verify_device_token(c, self.secret(st["token"]), "dfu", job["device"], self.now())
        return 200 if g is not None else 404

    def world_step(self, st) -> None:
        op, actor, now = st["op"], st.get("actor", "system"), self.now()
        if op == "disable":
            tx(self.c, istore.disable, st["user"], now, actor)
        elif op in ("unadmin", "readmin"):
            self.c.execute("UPDATE identity_accounts SET instance_admin = ?, updated_at = ? WHERE account_id = ?",
                           (int(op == "readmin"), now, st["user"]))
        elif op == "assign":
            tx(self.c, self._assign, st["device"], st["user"], actor)
        elif op == "end_assignment":
            tx(self.c, dstore.unassign, st["device"], now, actor)
        elif op == "move_device":
            self.c.execute("UPDATE devices_devices SET fleet_id = ? WHERE device_id = ?", (st["fleet"], st["device"]))
        elif op == "revoke_enrolment":
            tx(self.c, tokens_api.end_for_device, st["device"], "enrolment_revoked", actor, now)
        elif op == "retire_device":
            def retire(c):
                c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (st["device"],))
                tokens_api.end_for_device(c, st["device"], "device_retired", actor, now)
            tx(self.c, retire)
        elif op == "remove_owner":
            tx(self.c, dstore.remove_role, st["fleet"], st["user"], now, actor)
        elif op == "transfer":
            def transfer(c):
                # The transfer's revocations come first, in its transaction; then the owners change.
                tokens_api.end_for_fleet_transfer(c, st["fleet"], actor, now)
                dstore.grant_role(c, st["fleet"], st["to"], "owner", now, actor)
                dstore.remove_role(c, st["fleet"], st["from"], now, actor)
            tx(self.c, transfer)
        else:
            raise AssertionError(f"unknown world action {op}")

    def peek(self, what) -> list:
        if what == "audit":
            return tokens_api.audit_entries(self.c)
        if what == "feed":
            return [{"type": "revocation", "session_ref": s, "reason": r} for s, r in self.c.execute(
                "SELECT session_ref, reason FROM identity_revocations WHERE session_ref LIKE 'tok-%' ORDER BY seq")]
        return {"holds": self.holds, "frames": self.frames}[what]

    def close_revoked_holds(self) -> None:
        for h in list(self.holds):
            if tokens_api.token_state(self.c, h["token_id"])["revoked_at"] is not None:
                self.frames.append({**h, "frame": dict(REFUSED_FRAME), "close": 1008})
                self.holds.remove(h)


def check(where: str, e: dict, status: int, body: dict) -> list[str]:
    bad = []
    if status != e["status"]:
        bad.append(f"{where}: status {status}, expected {e['status']} ({json.dumps(body)[:200]})")
    if "code" in e and body.get("code") != e["code"]:
        bad.append(f"{where}: code {body.get('code')}, expected {e['code']}")
    if "retry_after_s" in e and body.get("retry_after_s") != e["retry_after_s"]:
        bad.append(f"{where}: retry_after_s {body.get('retry_after_s')}, expected {e['retry_after_s']}")
    if "retryable" in e and body.get("retryable") != e["retryable"]:
        bad.append(f"{where}: retryable {body.get('retryable')}")
    want = e.get("body")
    if isinstance(want, dict) and "secret" in want:
        # The reference's secrets are counters; a core's are random. The form is the contract's.
        want = {k: v for k, v in want.items() if k != "secret"}
        if not re.fullmatch(r"mtk_[0-9a-f]{64}", str(body.get("secret"))):
            bad.append(f"{where}: the secret is not of the contract's form")
    if want is not None and "code" not in e and not subset(want, body):
        bad.append(f"{where}: expected {json.dumps(e['body'])}, got {json.dumps(body)}")
    return bad


def replay(rig, monkeypatch, case) -> list[str]:  # noqa: F811
    a = Adapter(rig, monkeypatch, merge(WORLD, case.get("setup", {})))
    bad: list[str] = []
    try:
        for i, st in enumerate(case["steps"], 1):
            where = f"{case['id']} step {i} ({st['do']}{' ' + st['via'] if 'via' in st else ''})"
            e = st.get("expect")
            if st["do"] in ("mint", "list", "revoke"):
                bad += check(where, e, *a.operation(st))
            elif st["do"] == "use" and st["via"] == "api":
                bad += check(where, e, *a.use_api(st))
            elif st["do"] == "use":
                status = a.use_hold(st) if st["via"] == "hold" else a.use_dfu(st)
                if status != e["status"]:
                    bad.append(f"{where}: status {status}, expected {e['status']}")
            elif st["do"] == "lookup":
                body = {"credential": a.secret(st["credential"]), "purpose": st["purpose"],
                        "origin": st.get("origin"), "sec_fetch_site": st.get("sec_fetch_site")}
                if "credential_kind" in st:
                    body["credential_kind"] = st["credential_kind"]
                status, out = a.lookup(body)
                bad += check(where, e, status, out)
                if status == 200 and "csrf_token" in out:
                    bad.append(f"{where}: a CSRF token for an agent token")
            elif st["do"] == "tick":
                rig.clock.advance(st["seconds"])
            elif st["do"] == "world":
                a.world_step(st)
            elif st["do"] == "peek":
                items = a.peek(st["what"])
                if "count" in e and len(items) != e["count"]:
                    bad.append(f"{where}: {len(items)} {st['what']}, expected {e['count']}: {json.dumps(items)[:400]}")
                for k, want in enumerate(e.get("items", [])):
                    if k >= len(items) or not subset(want, items[k]):
                        bad.append(f"{where}: {st['what']}[{k}] is {json.dumps(items[k] if k < len(items) else None)}"
                                   f", expected {json.dumps(want)}")
            else:
                bad.append(f"{where}: a step the adapter does not know")
            a.close_revoked_holds()
            # What must hold after every step: no secret in a table, the audit or the feed.
            dump = "\n".join(a.c.iterdump())
            for v in a.vars.values():
                if v["secret"] in dump:
                    bad.append(f"{where}: a secret is stored")
    finally:
        a.c.close()
    return bad


@pytest.mark.parametrize("group,case", ALL, ids=[c["id"] for _, c in ALL])
def test_the_contracts_case_against_the_core(rig, monkeypatch, group, case):  # noqa: F811
    assert replay(rig, monkeypatch, case) == []


def test_every_case_file_is_replayed():
    assert {p.stem for p in FILES} == {"agent", "bridge", "connector", "shared", "lookup"}
    assert len(ALL) == 50


def test_the_adapter_fails_a_case_whose_expectation_is_not_met(rig, monkeypatch):  # noqa: F811
    case = {"id": "self-01", "steps": [
        {"do": "mint", "actor": "u-owner-a", "body": {"class": "agent", "label": "x",
                                                      "binding": {"areas": ["devices"], "access": "read"}},
         "expect": {"status": 201}}]}
    bad = replay(rig, monkeypatch, case)
    assert len(bad) == 1 and "status 403, expected 201" in bad[0]
