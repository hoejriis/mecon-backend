"""The device-management contract's enrolment cases (contracts/device-management/v1/cases/enrol.json), read in place
and replayed against this core's enrolment routes.

Each case starts from ``cases/world.json`` (with its ``setup`` patch: objects merge, arrays replace), seeded into a
fresh core with the case's own ids for accounts, fleets and devices, the core's clock at the world's ``now`` and this
peer named ``peer-a``. A device of the world with an id and a node key is an enrolled device (``devices_identities``).
The Deployment's record is the reference's synthetic one, built the same way (``deployment_record``).

The adapter maps each step onto the core:

- ``enrol``, ``enrolment``, ``bind``, ``confirm`` and ``cancel``: the core operations (``/device-management/
  enrolments/...``), each with a new session of the actor. The core answers ``{code, retryable}``; the facade adds
  the rest of the Reader API's error body, so the status and the code are compared, and a success body as the case
  says (a subset, as the reference's checker reads it), and ``same_body_as`` byte for byte.
- The nonce: the core draws 128 bits from a CSPRNG for each enrolment. The cases' signatures are over the
  reference's derived nonce, so the adapter hands the core that nonce (``Enrolments.nonce``, the one seam a test
  replaces). The core's enrolment and job ids are ``enr-<n>`` and ``job-<n>`` as the reference's are; a device the
  core names at a bind (``dev_<hex>``) and an audit entry's id are mapped to the case's on first sight.
- ``tick``: the core's clock. ``world``: a fleet's owners and members, a user disabled, an enrolled device's id, key
  or assignee, and the audit down (a trigger that refuses every audit entry) or up, through the tables.
- Not served by this core yet, so not replayed (``SKIPPED_STEPS``): ``device`` (getDevice), ``job``/``jobs``
  (the job reads), ``audit`` (readAudit), ``capabilities``, ``preview``, and ``peek`` (the reference's own jobs,
  audit and federation events). ``SKIPPED_CASES`` names a case that cannot run at all and why.
"""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import pathlib

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from starlette.testclient import TestClient

from devices_helpers import tx
from helpers import make_cfg
from identity_helpers import BASE_URL, ORIGIN, Clock, Recorder, Rig, key_file, token_file
from mecon_core.app import create_app
from mecon_core.config import IdentityConfig
from mecon_core.db import connect
from mecon_core.devices import api as devices_api
from mecon_core.devices import store as dstore
from mecon_core.identity import api as identity_api
from mecon_core.identity import store as istore
from mecon_core.service import Core

CASES = pathlib.Path(__file__).resolve().parents[2] / "contracts/device-management/v1/cases"
WORLD = json.loads((CASES / "world.json").read_text("utf-8"))["world"]
ALL = json.loads((CASES / "enrol.json").read_text("utf-8"))["cases"]
PEER = "peer-a"
SERVED = {"enrol": "create", "enrolment": "read", "bind": "bind", "confirm": "confirm", "cancel": "cancel"}
SKIPPED_STEPS = {"device", "job", "jobs", "audit", "capabilities", "preview", "peek"}
SKIPPED_CASES = {
    "enr-33": "the local unlock secret: this core's Deployment record issues none yet",
}


def sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def synthetic_key(label: str) -> tuple[Ed25519PrivateKey, str]:
    """The reference's synthetic Ed25519 key of a label (``syntheticKey``): never a real device's key."""
    priv = Ed25519PrivateKey.from_private_bytes(hashlib.sha256(f"synthetic-ed25519|{label}".encode()).digest())
    pub = priv.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw).hex()
    return priv, pub


def deployment_record(deployment_id: str) -> dict:
    """The reference's synthetic Deployment record (``deploymentRecord``), built the same way."""
    dak_priv, dak = synthetic_key(f"dak|{deployment_id}")
    _, manager = synthetic_key(f"manager|{deployment_id}")
    authority_set = json.dumps({"v": 1, "deployment_id": deployment_id, "authority_epoch": 1, "authority_revision": 1,
                                "issued_at": 1790000000, "members": [{"instance_id": "mgr-1", "public_key": manager,
                                                                      "admitted_revision": 1}], "revoked": []},
                               separators=(",", ":"))
    sig = base64.b64encode(dak_priv.sign(authority_set.encode("utf-8"))).decode("ascii")
    ca = base64.b64encode(f"SYNTHETIC-CA-ANCHOR-{sha(f'ca|{deployment_id}')[:32]}".encode()).decode("ascii")
    return {"deployment_id": deployment_id, "deployment_name": "Sample deployment", "dak": dak, "authority_epoch": 1,
            "authority_set": authority_set, "authority_set_sig": sig,
            "broker": {"profile": 1, "role": "primary",
                       "keys": {"host": "broker.example.invalid", "port": 8883, "tls": True}, "ca": ca}}


def case_nonce(enrolment_id: str) -> str:
    """The reference's nonce of an enrolment (``nonceFor``): only these cases' signatures need it."""
    return sha(f"binding-nonce|{PEER}|{enrolment_id}")[:32]


@pytest.fixture
def rig(tmp_path):
    yield from build_rig(tmp_path, None)


@pytest.fixture
def broker_rig(tmp_path):
    from test_broker_admin import FakeDynsec

    from mecon_core.devices import broker_admin as BA

    transport = FakeDynsec()
    logins = devices_api.BrokerLogins(BA.DynsecAdmin(transport, writer=True), lambda *_: "made-up-device-password")
    for r in build_rig(tmp_path, logins):
        r.fake = transport
        yield r


def build_rig(tmp_path, broker_logins):
    clock = Clock(WORLD["now"])
    core = Core(make_cfg(tmp_path), clock=clock).open()
    path, token = token_file(tmp_path)
    cfg = IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                         hmac_key_file=key_file(tmp_path))
    ident = identity_api.Identity(core, cfg, mailer=Recorder(), clock=clock, sweep_s=3600)
    enrolments = devices_api.Enrolments(PEER, deployment_record(WORLD["deployment_id"]), nonce=case_nonce,
                                       broker_logins=broker_logins)
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident, enrolments=enrolments)) as client:
        yield Rig(core, ident, client, token, clock, Recorder())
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
    def __init__(self, rig, world: dict) -> None:
        self.rig, self.world = rig, world
        self.c = connect(rig.core.path("core"))
        self.ids: dict[str, str] = {}  # the core's id -> the case's
        self._seed()

    def now(self) -> int:
        return int(self.rig.clock())

    def _seed(self) -> None:
        w, now = self.world, self.now()
        for uid, u in w["users"].items():
            self.c.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, "
                           "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                           (uid, f"{uid}@example.org", uid, int(u.get("admin") is True),
                            "disabled" if u.get("disabled") is True else "active", now, now))
        for fid, f in w["fleets"].items():
            self.c.execute("INSERT INTO devices_fleets (fleet_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
                           (fid, fid, now, now))
            for role in ("owner", "member"):
                for a in f.get(f"{role}s", []):
                    self.c.execute("INSERT INTO devices_fleet_roles (fleet_id, account_id, role, granted_at) "
                                   "VALUES (?, ?, ?, ?)", (fid, a, role, now))
        for did, d in w["devices"].items():
            self.c.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, created_at, updated_at) "
                           "VALUES (?, ?, ?, ?, ?, ?)", (did, d["fleet"], d["role"], did, now, now))
            self._identity(did, d.get("uid"), d.get("node_key"))
            if d.get("assigned"):
                tx(self.c, self._assign, did, d["assigned"])
        self.c.execute("DELETE FROM devices_audit")  # the world starts with no audit, as the reference's does

    def _identity(self, did: str, uid: str | None, key: str | None) -> None:
        self.c.execute("DELETE FROM devices_identities WHERE device_id = ?", (did,))
        if uid and key:
            self.c.execute("INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, "
                           "binding_sig, enrolment_id, usig_boot, usig_seq, enrolled_at) "
                           "VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)",
                           (did, uid, key, "0" * 32, "A" * 86 + "==", f"seed-{did}", self.now()))

    def _assign(self, c, device_id: str, user: str) -> None:
        holder = dstore.live_holder(c, device_id)
        if holder == user:
            return
        if user is None:  # a world step that unassigns: the account keeps the member role the world gave it
            dstore.unassign(c, device_id, self.now())
            return
        if holder is not None:
            dstore.unassign(c, device_id, self.now())
        fleet_id = c.execute("SELECT fleet_id FROM devices_devices WHERE device_id = ?", (device_id,)).fetchone()[0]
        if dstore.role_of(c, fleet_id, user) is None:
            dstore.grant_role(c, fleet_id, user, "member", self.now())
        dstore.assign(c, device_id, user, self.now())

    # ---- ids ----

    def core_id(self, v):
        back = {case: core for core, case in self.ids.items()}
        return back.get(v, v)

    def case_view(self, v):
        if isinstance(v, dict):
            return {k: self.case_view(x) for k, x in v.items()}
        if isinstance(v, list):
            return [self.case_view(x) for x in v]
        return self.ids.get(v, v) if isinstance(v, str) else v

    def learn(self, want, have) -> None:
        """A device id the core gave at a bind, or an audit entry's id, is the case's id where the case names one."""
        if not isinstance(want, dict) or not isinstance(have, dict):
            return
        for k in ("device_id", "audit_id"):
            w, h = want.get(k), have.get(k)
            if isinstance(w, str) and isinstance(h, str) and w != h and h not in self.ids \
                    and (h.startswith("dev_") or h.startswith("aud-")):
                self.ids[h] = w
        for k in ("job",):
            self.learn(want.get(k), have.get(k))

    def read_problems(self, actor, body: dict) -> list[str]:
        """What must hold of every read of an enrolment, checked on its own terms (the reference checker's
        ``enrolmentReadProblems``): no enrolment's nonce is anywhere in it but in its own ``binding_nonce``, which is
        in the read of the account the enrolment names (still of its fleet) only: the nonce while the enrolment is
        open and its opener still owns the fleet and is enabled, else null."""
        bad = []
        rest = {k: v for k, v in body.items() if k != "binding_nonce"}
        text = json.dumps(rest)
        rows = self.c.execute("SELECT enrolment_id, enrolee_id, created_by, fleet_id, state, nonce "
                              "FROM devices_enrolments").fetchall()
        if any(r[5] in text for r in rows):
            bad.append("a read of an enrolment carries a binding nonce")
        en = next((r for r in rows if r[0] == self.core_id(body.get("enrolment_id"))), None)
        role = (lambda a, f: self.c.execute("SELECT role FROM devices_fleet_roles WHERE account_id = ? AND "
                                            "fleet_id = ?", (a, f)).fetchone())
        enrolee = en is not None and en[1] == actor and role(actor, en[3]) is not None
        if not enrolee:
            if "binding_nonce" in body:
                bad.append("a read of an enrolment has a binding_nonce member")
            return bad
        if "binding_nonce" not in body:
            bad.append("the enrolee's read of an enrolment has no binding_nonce member")
        opener = role(en[2], en[3])
        enabled = self.c.execute("SELECT state FROM identity_accounts WHERE account_id = ?", (en[2],)).fetchone()
        live = en[4] == "open" and opener is not None and opener[0] == "owner" and enabled[0] == "active"
        if live and body.get("binding_nonce") != en[5]:
            bad.append("the enrolee's read of an open enrolment does not carry its nonce")
        if not live and body.get("binding_nonce") is not None:
            bad.append("the enrolee's read carries a nonce after the enrolment stopped being open")
        return bad

    # ---- steps ----

    def caller(self, actor):
        if actor is None:  # no session at all
            return {"user_id": "u-nobody", "session_ref": "sref_" + "0" * 32}
        s = tx(self.c, istore.create_session, actor, self.now())
        return {"user_id": actor, "session_ref": s.session_ref}

    def operation(self, st) -> tuple[int, dict]:
        body = {"caller": self.caller(st.get("actor"))}
        kind = SERVED[st["do"]]
        if kind == "create":
            body.update({"fleet_id": st["fleet"], "request": st.get("body")})
            if "idem" in st:
                body["idempotency_key"] = st["idem"]
        elif kind == "cancel":
            body["job_id"] = self.core_id(st["job"])
        else:
            body["enrolment_id"] = self.core_id(st["enrolment"])
            if kind in ("bind", "confirm"):
                body["request"] = st.get("body")
        r = self.rig.post(f"/device-management/enrolments/{kind}", body)
        return r.status_code, r.json()

    def world_step(self, st) -> None:
        op, now = st["op"], self.now()
        if op == "fleet":
            fid, want = st["fleet"], st["set"]
            roles = {a: "owner" for a in want.get("owners", [])}
            roles.update({a: "member" for a in want.get("members", []) if a not in roles})

            def apply(c):
                for a, role in roles.items():
                    held = dstore.role_of(c, fid, a)
                    if held != role:
                        dstore.grant_role(c, fid, a, role, now)
                keep_owners = "owners" in want
                keep_members = "members" in want
                for (a, role) in c.execute("SELECT account_id, role FROM devices_fleet_roles WHERE fleet_id = ?",
                                           (fid,)).fetchall():
                    if a not in roles and ((role == "owner" and keep_owners) or (role == "member" and keep_members)):
                        # The core keeps no assignment of a fleet's device for an account outside the fleet: the
                        # removal ends it first, as the settings and fleet scopes contract's removal does.
                        for (did,) in c.execute("SELECT a.device_id FROM devices_assignments a JOIN devices_devices "
                                                "d ON d.device_id = a.device_id WHERE a.account_id = ? AND "
                                                "a.ended_at IS NULL AND d.fleet_id = ?", (a, fid)).fetchall():
                            dstore.unassign(c, did, now)
                        dstore.remove_role(c, fid, a, now)
            tx(self.c, apply)
        elif op == "user":
            if st["set"].get("disabled") is True:
                tx(self.c, istore.disable, st["user"], now)
            else:
                raise AssertionError(f"unknown user change {st['set']}")
        elif op == "device":
            did, want = self.core_id(st["device"]), st["set"]  # a device the core named at a bind is the case's by its id
            if "node_key" in want or "uid" in want:
                row = self.c.execute("SELECT device_uid, node_key FROM devices_identities WHERE device_id = ?",
                                     (did,)).fetchone() or (None, None)
                self._identity(did, want.get("uid", row[0]), want.get("node_key", row[1]))
            if "assigned" in want:
                tx(self.c, self._assign, did, want["assigned"])
        elif op == "audit":
            if st["down"]:
                self.c.execute("CREATE TRIGGER test_audit_down BEFORE INSERT ON devices_audit "
                               "BEGIN SELECT RAISE(ABORT, 'audit down'); END")
            else:
                self.c.execute("DROP TRIGGER test_audit_down")
        else:
            raise AssertionError(f"unknown world action {op}")


def check(where: str, e: dict, status: int, body: dict) -> list[str]:
    bad = []
    if status != e["status"]:
        bad.append(f"{where}: status {status}, expected {e['status']} ({json.dumps(body)[:300]})")
    if "code" in e and body.get("code") != e["code"]:
        bad.append(f"{where}: code {body.get('code')}, expected {e['code']}")
    if "retryable" in e and body.get("retryable") != e["retryable"]:
        bad.append(f"{where}: retryable {body.get('retryable')}")
    if "body" in e and "code" not in e and not subset(e["body"], body):
        bad.append(f"{where}: expected {json.dumps(e['body'])[:600]}, got {json.dumps(body)[:900]}")
    return bad


def replay(rig, case) -> tuple[list[str], int, int]:
    """The mismatches, and the number of steps replayed and skipped."""
    a = Adapter(rig, merge(WORLD, case.get("setup", {})))
    bad: list[str] = []
    bodies: dict[int, dict] = {}
    ran = skipped = 0
    try:
        for i, st in enumerate(case["steps"], 1):
            where = f"{case['id']} step {i} ({st['do']})"
            if st["do"] in SERVED:
                status, out = a.operation(st)
                e = st["expect"]
                a.learn(e.get("body"), out)
                view = a.case_view(out)
                bad += check(where, e, status, view)
                bodies[i] = view
                if "same_body_as" in e and json.dumps(view) != json.dumps(bodies.get(e["same_body_as"])):
                    bad.append(f"{where}: the answer is not byte for byte the answer of step {e['same_body_as']}")
                ran += 1
            elif st["do"] == "tick":
                rig.clock.advance(st["seconds"])
            elif st["do"] == "world":
                a.world_step(st)
            elif st["do"] in SKIPPED_STEPS:
                skipped += 1
            else:
                bad.append(f"{where}: a step the adapter does not know")
                if st["do"] == "enrolment" and status == 200:
                    bad += [f"{where}: {m}" for m in a.read_problems(st.get("actor"), out)]
    finally:
        a.c.close()
    return bad, ran, skipped


@pytest.mark.parametrize("case", ALL, ids=[c["id"] for c in ALL])
def test_the_contracts_enrolment_case_against_the_core(rig, case):
    if case["id"] in SKIPPED_CASES:
        pytest.skip(SKIPPED_CASES[case["id"]])
    bad, ran, _ = replay(rig, case)
    assert bad == [] and ran > 0


def test_a_completed_enrolment_gives_the_device_its_broker_client_through_the_shared_step(broker_rig):
    case = next(c for c in ALL if c["id"] == "enr-38")
    bad, ran, _ = replay(broker_rig, case)
    assert bad == [] and ran == 3
    c = connect(broker_rig.core.path("core"))
    try:
        rows = c.execute("SELECT l.client_id, l.state, i.node_key FROM devices_broker_logins l "
                         "JOIN devices_identities i ON i.device_id = l.device_id").fetchall()
        assert len(rows) == 1 and rows[0][1] == "present" and rows[0][0] == "mecon-" + rows[0][2][:8]
        assert list(broker_rig.fake.clients) == [rows[0][0]]
        assert [r[0] for r in c.execute("SELECT action FROM devices_audit WHERE client_id IS NOT NULL")] == [
            "broker_client_created"]
    finally:
        c.close()


def test_every_enrolment_case_is_replayed_or_named():
    assert len(ALL) == 38
    assert set(SKIPPED_CASES) <= {c["id"] for c in ALL}
    kinds = {st["do"] for c in ALL for st in c["steps"]}
    assert kinds <= set(SERVED) | SKIPPED_STEPS | {"tick", "world"}


def test_the_adapter_fails_a_case_whose_expectation_is_not_met(rig):
    case = {"id": "self-01", "steps": [{"do": "enrol", "actor": "u-owner-a", "fleet": "fl-a", "idem": "k",
                                        "body": {"role": "companion"}, "expect": {"status": 200}}]}
    bad, ran, _ = replay(rig, case)
    assert ran == 1 and len(bad) == 1 and "status 201, expected 200" in bad[0]
