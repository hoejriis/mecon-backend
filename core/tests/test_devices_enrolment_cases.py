"""The device-management contract's cases (contracts/device-management/v1/cases), read in place and replayed against this
core's routes: the enrolment cases (``enrol.json``) against its enrolment routes, and every other case file against
the routes that make and manage jobs (``previewOperation``, ``applyPreview``, ``getJob``, ``listJobs`` and
``cancelJob``), the list of a device's offers (``listDeviceAssignmentOffers``) and of a fleet's accounts (``listFleetAccounts``). A case of the second kind is **replayed** only when every one of its steps is one this core serves
(or one of the four reads it leaves unchecked, below) and every answer is the case's; any other case is **unmet**,
and ``test_every_other_case_is_unmet_for_a_named_reason`` names why: a step this core does not serve (delivery and
device events, the reads, the console, the live log, the configuration, the answer to an offer, the contests ...), a change of
the world it cannot make, or an answer it does not give. No case is counted as passing that was not replayed.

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
  or assignee, and the audit down (a trigger that refuses every audit entry) or up, through the tables. ``sweep``:
  the core's own sweeps at the clock's time (the enrolments' and the device jobs': expiry, the abandon deadline and
  their audit), and the jobs that ended by them, counted as the case expects (``expired``, ``abandoned``).
- ``preview``, ``apply``, ``job``, ``jobs`` and ``cancel``: the job routes (``/device-management/previews/...`` and
  ``/device-management/jobs/...``). A preview is kept under its ``as`` name and an apply names it (``preview`` and
  ``confirm``); the core's job ids (``job-<n>`` above ``JOB_BASE``) are mapped to the case's ``job-<n>`` in the order
  the core made them, as the reference's one counter numbers its jobs.
- ``offers``: ``/device-management/offers/list``. An offer's id is ``aoff-<n>`` in both, counted alike.
- ``offer-answered``: a ``decline`` is ``/reader/assignment-offers/decline`` by the account; an ``accept`` is not served.
- ``accounts``: ``/device-management/fleets/accounts``.
- ``peek`` at the ``invitations``: the core's own (the ``invited`` accounts' links and what became of them), with no route.
  Every other ``peek`` is skipped (below). ``same_shape_as``: the answer is an earlier step's but for the ids, the
  confirmation token and the address, as the reference's checker compares them.
- ``device_rev``: the reference counts a device's revision from 0 and this core from 1, with every seeded assignment
  counted; the adapter shows a case the core's number less the one the device had when the case began.
- ``deliver``, ``event`` and ``hello`` of a case whose every job is a reboot (``only_reboots``): the core's own worker
  and hold transport, with an agent that holds the device (``Device``). ``deliver`` is one round of the worker; an
  ``event`` is what the device signs: its acknowledgement (``open``) or a result, under the boot counter it has, and
  its answer to the core's ``hello`` request. A hello the core did not ask for is the agent's unsigned one and an
  answer to a request never made. Whether the event was applied is read off the job and the core's own counts.
- Not served by this core, so not replayed (``SKIPPED_STEPS``): ``device`` (getDevice), ``audit`` (readAudit),
  ``capabilities`` and every other ``peek`` (the reference's own jobs, audit and federation events). ``SKIPPED_CASES`` names a
  case that cannot run at all and why.
"""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import pathlib
import re

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from starlette.testclient import TestClient

from broker_world import TestOnlyEnvelopes
from devices_helpers import enrolled, tx
from helpers import make_cfg
from hold_world import FakeAgent
from identity_helpers import BASE_URL, ORIGIN, Clock, Recorder, Rig, key_file, token_file
from mecon_core.app import create_app
from mecon_core.config import IdentityConfig
from mecon_core.db import connect
from mecon_core.devices import api as devices_api
from mecon_core.devices import store as dstore
from mecon_core.identity import api as identity_api
from mecon_core.identity import store as istore
from mecon_core.jobs import api as jobs_api
from mecon_core.jobs import dm
from mecon_core.jobs.broker import BrokerTransport
from mecon_core.jobs.hold import HoldTransport
from mecon_core.jobs.store import Settings
from mecon_core.jobs.worker import BrokerWorker
from mecon_core.service import Core

CASES = pathlib.Path(__file__).resolve().parents[2] / "contracts/device-management/v1/cases"
WORLD = json.loads((CASES / "world.json").read_text("utf-8"))["world"]
ALL = json.loads((CASES / "enrol.json").read_text("utf-8"))["cases"]
PEER = "peer-a"
JOB_ID = re.compile(r"job-[0-9]+")
SERVED = {"enrol": "create", "enrolment": "read", "enrolments": "list", "bind": "bind", "confirm": "confirm"}
JOB_STEPS = {"preview", "apply", "job", "jobs", "cancel", "offers", "accounts"}
MASKED = re.compile(r"(?:.*_)?id|confirm_token|offered_to|offer_address")  # the reference's checker's ``MASKED``
DEVICE_STEPS = {"deliver", "event", "hello"}  # served for a reboot only: see ``only_reboots``
SKIPPED_STEPS = {"device", "audit", "capabilities", "peek"}
HARNESS_STEPS = {"tick", "world", "sweep"}  # the clock, the world and the core's sweeps: no route, run by the adapter
SKIPPED_CASES = {
    "enr-33": "the local unlock secret: this core's Deployment record issues none yet",
}


class Unmet(Exception):
    """A case this core cannot replay, and why: a step it does not serve or a change of the world it cannot make."""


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
    clock = Clock(WORLD["now"])
    core = Core(make_cfg(tmp_path), clock=clock).open()
    path, token = token_file(tmp_path)
    cfg = IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                         hmac_key_file=key_file(tmp_path))
    ident = identity_api.Identity(core, cfg, mailer=Recorder(), clock=clock, sweep_s=3600)
    enrolments = devices_api.Enrolments(PEER, deployment_record(WORLD["deployment_id"]), nonce=case_nonce)
    jobs = jobs_api.DeviceJobs(PEER, enrolments=enrolments)
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident, enrolments=enrolments,
                               device_jobs=jobs)) as client:
        r = Rig(core, ident, client, token, clock, Recorder())
        r.enrolments, r.jobs = enrolments, jobs  # the sweeps a ``sweep`` step runs
        yield r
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


class Device:
    """The devices of a case on the core's own worker: each held by an agent, answering as the case's events say. The
    hello is asked for in the round of the event, so the case's clock, which counts to the abandon deadline, never moves."""

    def __init__(self, adapter: "Adapter") -> None:
        self.a, self.env, self.agents, self.said = adapter, TestOnlyEnvelopes(), {}, 0
        self.boot = {did: d["boot"] for did, d in adapter.world["devices"].items()}
        clock = adapter.rig.clock
        self.hold = HoldTransport(self.env, clock, lambda d: adapter.world["devices"][d]["node_key"])
        self.worker = BrokerWorker(lambda fn: tx(adapter.c, fn), BrokerTransport({}, self.env, self.env, clock),
                                   signer=self.env, clock=clock, hold=self.hold,
                                   settings=Settings(redeliver_unanswered=False, hello_first_s=0, hello_every_s=0))

    def agent(self, did: str) -> FakeAgent:
        if did not in self.agents:
            self.agents[did] = FakeAgent(self.hold, did)
            self.agents[did].connect()
        return self.agents[did]

    def job(self, st) -> tuple[int, str, str]:
        seq = dm.store_seq(self.a.core_id(st["job"]))
        return (seq, *self.a.c.execute("SELECT device, state FROM jobs_jobs WHERE seq = ?", (seq,)).fetchone())

    def ignored(self) -> int:
        return self.a.c.execute("SELECT value FROM jobs_counters WHERE name = 'ignored'").fetchone()[0]

    def deliver(self, st) -> list[str]:
        _, did, _ = self.job(st)
        agent = self.agent(did)
        before = len(agent.requests())
        self.worker.step()
        got = {"delivered": len(agent.requests()) == before + 1 and self.job(st)[2] == "dispatched"}
        return [] if got == st["expect"] else [f"got {got}, expected {st['expect']}"]

    def signed(self, agent: FakeAgent, **result) -> None:
        self.said += 1  # two answers of a device are never the same bytes: the firmware counts what it signs
        assert agent.answer({"status": "ok", "data": str(self.said), **result})["outcome"] == "recorded"

    def event(self, st) -> list[str]:
        ev, want = st["ev"], st["expect"]
        seq, did, before = self.job(st)
        agent, ignored = self.agent(did), self.ignored()
        rows = self.a.c.execute("SELECT request_seq, job_number FROM jobs_attempts WHERE job_seq = ?", (seq,)).fetchall()
        no_evidence = self.evidence(seq)
        if ev["kind"] == "hello":
            boot = {"boot": ev["boot"]} if "boot" in ev else {}
            agent.upload({"type": "iface_hello", "hello": {"epoch": ev.get("boot")}})
            sent = len(agent.requests())
            self.worker.step()
            asked = [r for r in agent.requests()[sent:] if json.loads(r["wire"])["command"]["op"] == "hello"]
            for rid in [r["id"] for r in asked] or ["rq-999"]:
                self.signed(agent, request_id=rid, job_number=None, hello=True, **boot)
        else:
            state = {"open": "accepted", "result": "applied"}[ev["kind"]]
            self.signed(agent, request_id=f"rq-{rows[-1][0]}", job_number=rows[-1][1], state=state, boot=self.boot[did])
        after = self.job(st)[2]
        if want["applied"]:
            return [] if after == want["state"] != before else [f"{before} to {after}, expected {want}"]
        why = "no_boot_evidence" if self.evidence(seq) > no_evidence else before if ev["kind"] == "hello" else "result"
        reason = {"no_boot_evidence": "no_boot_evidence", "dispatched": "out_of_order", "unknown": "terminal",
                  "result": "wrong_result"}.get(why)
        counted = ev["kind"] == "result" or self.ignored() > ignored
        return [] if after == before and counted and reason == want["reason"] else \
            [f"{before} to {after}, {reason}, counted {counted}, expected {want}"]

    def evidence(self, seq: int) -> int:
        return self.a.c.execute("SELECT no_evidence FROM jobs_reboots WHERE job_seq = ?", (seq,)).fetchone()[0]

    def step(self, st) -> list[str]:
        if st["do"] == "hello":  # outside any job: the counter it runs under from now on
            self.boot[st["device"]] = st["boot"]
            return []
        return self.deliver(st) if st["do"] == "deliver" else self.event(st)


class Adapter:
    def __init__(self, rig, world: dict) -> None:
        self.rig, self.world = rig, world
        self.c = connect(rig.core.path("core"))
        self.ids: dict[str, str] = {}  # the core's id -> the case's
        self.numbered: set[str] = set()  # the job ids the core made, as the answers showed them
        self.device: Device | None = None  # made at the first step a device takes part in
        self.previews: dict[str, dict] = {}  # a preview's answer, under the name its step gave it (``as``)
        self.answers = 0  # the answers to offers made so far: each has a key of its own
        self._seed()

    def now(self) -> int:
        return int(self.rig.clock())

    def _seed(self) -> None:
        w, now = self.world, self.now()
        for uid, u in w["users"].items():
            self.c.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, "
                           "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                           (uid, u.get("email", f"{uid}@example.org"), u.get("name", uid), int(u.get("admin") is True),
                            "disabled" if u.get("disabled") is True else "active", now, now))
        for fid, f in w["fleets"].items():
            self.c.execute("INSERT INTO devices_fleets (fleet_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
                           (fid, fid, now, now))
            for role in ("owner", "member"):
                for a in f.get(f"{role}s", []):
                    self.c.execute("INSERT OR IGNORE INTO devices_fleet_roles (fleet_id, account_id, role, granted_at) "
                                   "VALUES (?, ?, ?, ?)", (fid, a, role, now))
        # the account every seeded enrolment names, so that no case's account is the opener of a job the case never made
        self.c.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, "
                       "created_at, updated_at) VALUES ('seed-enroller', 'seed-enroller@example.org', 's', 0, "
                       "'active', ?, ?)", (now, now))
        for did, d in w["devices"].items():
            if d.get("removed") is True:
                raise Unmet("a device removed from its fleet in the world")
            self.c.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, lifecycle, created_at, "
                           "updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                           (did, d["fleet"], d["role"], did, d.get("lifecycle", "active"), now, now))
            self._identity(did, d.get("uid"), d.get("node_key"))
            if d.get("uid") and d.get("node_key"):  # what it advertised when it enrolled
                enrolled(self.c, did, d.get("capabilities", []), "seed-enroller", uid=d["uid"],
                         node_key=d["node_key"], now=now)
            if d.get("assigned"):
                tx(self.c, self._assign, did, d["assigned"])
        self.first_rev = dict(self.c.execute("SELECT device_id, revision FROM devices_devices").fetchall())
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

    def job_operation(self, st) -> tuple[int, dict]:
        """A step on the job routes: the preview of a device, the apply of a preview under its key and token, and
        the reads and the cancel of a job."""
        body = {"caller": self.caller(st.get("actor"))}
        do = st["do"]
        if do == "preview":
            body.update({"device_id": self.core_id(st["device"]), "request": st["body"]})
            path = "previews/create"
        elif do == "apply":
            made = self.previews.get(st["preview"][1:]) or {"preview_id": "prv-0", "confirm_token": "ct_" + "0" * 32}
            body["preview_id"] = made["preview_id"]
            if "idem" in st:
                body["idempotency_key"] = st["idem"]
            if "confirm" in st:  # ``$name``: that preview's token; anything else is the literal token the case sends
                body["confirm_token"] = (self.previews.get(st["confirm"][1:]) or made)["confirm_token"] \
                    if st["confirm"].startswith("$") else st["confirm"]
            path = "previews/apply"
        elif do == "offers":
            body["device_id"] = self.core_id(st["device"])
            path = "offers/list"
        elif do == "accounts":
            body["fleet_id"] = st["fleet"]
            path = "fleets/accounts"
        elif do == "jobs":
            if "device" in st:
                body["device_id"] = self.core_id(st["device"])
            path = "jobs/list"
        else:
            body["job_id"] = self.core_id(st["job"])
            path = "jobs/read" if do == "job" else "jobs/cancel"
        r = self.rig.post(f"/device-management/{path}", body)
        out = r.json()
        if do == "preview" and r.status_code == 200 and "as" in st:
            self.previews[st["as"]] = out
        if "device_rev" in out:  # counted from the case's start, as the reference counts it
            device = self.core_id(st["device"]) if do == "preview" else self.device_of(out["preview_id"])
            out = {**out, "device_rev": out["device_rev"] - self.first_rev.get(device, 1)}
        return r.status_code, out

    def invitations(self, expect: dict) -> list[str]:
        """The invitations the core holds, oldest first, against a ``peek`` at them: the mailed links of accounts, each with
        the address of its account. The mismatches."""
        now = self.now()
        items = [{"address": a, "issued_at": at, "expires_at": exp,
                  "state": "accepted" if state != "invited" else "pending" if now < exp else "expired"}
                 for a, at, exp, state in self.c.execute(
                     "SELECT a.address, r.created_at, r.expires_at, a.state FROM identity_login_requests r "
                     "JOIN identity_accounts a USING (account_id) WHERE r.kind = 'invite' ORDER BY r.rowid")]
        bad = [] if len(items) == expect.get("count", len(items)) else [f"{len(items)} invitations, not {expect['count']}"]
        if "items" in expect and not subset(expect["items"], items):
            bad.append(f"expected {json.dumps(expect['items'])}, got {json.dumps(items)}")
        return bad

    def device_of(self, preview_id: str) -> str:
        return self.c.execute("SELECT device_id FROM jobs_dm_previews WHERE seq = ?",
                              (int(preview_id.removeprefix("prv-")),)).fetchone()[0]

    def name_device(self, name) -> None:
        """A device the core named at a bind (``dev_<hex>``) is the case's name for it from the case's first mention
        of that name, when no device of the world has it."""
        if not isinstance(name, str) or name in self.world["devices"] or name in self.ids.values():
            return
        known = {r[0] for r in self.c.execute("SELECT device_id FROM devices_devices")} - set(self.world["devices"])
        fresh = sorted(d for d in known if d not in self.ids)
        if fresh:
            self.ids[fresh[0]] = name

    def number_jobs(self, out) -> None:
        """The case's name of each job the core made, in the order the answers show them: the reference numbers its
        jobs, an enrolment's among them, with one counter, so a job id not seen before is the next one."""
        if isinstance(out, dict):
            for k, v in out.items():
                if isinstance(v, str) and (k == "job_id" or (k == "id" and "caller_id" in out)) \
                        and JOB_ID.fullmatch(v):
                    if v not in self.numbered:
                        self.numbered.add(v)
                        self.ids[v] = f"job-{len(self.numbered)}"
                else:
                    self.number_jobs(v)
        elif isinstance(out, list):
            for v in out:
                self.number_jobs(v)

    def operation(self, st) -> tuple[int, dict]:
        body = {"caller": self.caller(st.get("actor"))}
        kind = SERVED[st["do"]]
        if kind == "create":
            body.update({"fleet_id": st["fleet"], "request": st.get("body")})
            if "idem" in st:
                body["idempotency_key"] = st["idem"]
        elif kind != "list":
            body["enrolment_id"] = self.core_id(st["enrolment"])
            if kind in ("bind", "confirm"):
                body["request"] = st.get("body")
        r = self.rig.post(f"/device-management/enrolments/{kind}", body)
        out = r.json()
        if kind == "list" and r.status_code == 200:  # less the enrolments this adapter seeded the world's devices with
            out["enrolments"] = [e for e in out["enrolments"] if not e["enrolment_id"].startswith("enr-seed-")]
        return r.status_code, out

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
                raise Unmet(f"a change of a user ({', '.join(st['set'])}) this core cannot make")
        elif op == "device":
            did, want = self.core_id(st["device"]), st["set"]  # a device the core named at a bind is the case's by its id
            if not set(want) <= {"node_key", "uid", "assigned"}:
                raise Unmet(f"a change of a device ({', '.join(sorted(set(want) - {'node_key', 'uid', 'assigned'}))}) "
                            "this core cannot make")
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
        elif op == "offer-answered" and st["answer"] == "decline":
            return self.declined(st)
        else:  # an accept among them: Issue #491
            raise Unmet(f"a change of the world ({op}) this core cannot make")
        return []

    def declined(self, st) -> list[str]:
        """The offered account declines on the reader-core operation, as the facade would call it; the mismatches."""
        self.answers += 1
        self.rig.identity.assignment_offers = True
        r = self.rig.post("/reader/assignment-offers/decline", {
            "caller": self.caller(st["user"]), "offer_id": st["offer"], "idempotency_key": f"k-answer-{self.answers}"})
        out = r.json()
        got = {"answered": True, "state": out["state"]} if r.status_code == 200 else {
            "answered": False, "refused": out["code"]}
        return [] if got == st["expect"] else [f"expected {st['expect']}, got {got}"]

    def _job_states(self) -> dict[str, str]:
        rows = self.c.execute("SELECT 'enr-' || seq, job_state FROM devices_enrolments").fetchall()
        rows += self.c.execute("SELECT 'job-' || seq, state FROM jobs_jobs").fetchall()
        return dict(rows)

    def sweep(self, expect: dict) -> list[str]:
        """The core's sweeps now (the enrolments' and the device jobs', as a request to either runs them), and what
        they ended: ``expired`` is the jobs that became ``expired``, ``abandoned`` the ones that became ``unknown``
        at the abandon deadline. The mismatches with the step's expectation."""
        before, now = self._job_states(), self.now()

        def run(c):
            self.rig.enrolments.sweep(c, now)
            self.rig.jobs.sweep(c, now)
        tx(self.c, run)
        after = self._job_states()
        ended = {"expired": sum(1 for k, v in after.items() if v == "expired" and before.get(k) != "expired"),
                 "abandoned": sum(1 for k, v in after.items() if v == "unknown" and before.get(k) != "unknown")}
        return [f"{k} {ended[k]}, expected {expect[k]}" for k in ("expired", "abandoned")
                if k in expect and ended[k] != expect[k]]


def mask(v):
    if isinstance(v, list):
        return [mask(x) for x in v]
    if isinstance(v, dict):
        return {k: "#" if MASKED.fullmatch(k) else mask(x) for k, x in v.items()}
    return v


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


def only_reboots(case) -> bool:
    """Every job the case makes is a reboot's: the one operation this core carries to a device."""
    ops = [st["body"].get("operation") for st in case["steps"] if st["do"] == "preview"]
    return bool(ops) and set(ops) == {"device.reboot"} and not any(st["do"] == "read" for st in case["steps"])


def unserved(case) -> list[str]:
    """What the case needs that this core does not serve, in the order it first appears: a step it has no route for
    (``deliver``, ``event``, ``read``, ``console`` ...), a step another peer takes, a second peer in the world."""
    out: list[str] = []
    if "peers" in case.get("setup", {}):
        out.append("more than one peer")
    for st in case["steps"]:
        kind = st["do"]
        if st.get("peer", PEER) != PEER:
            kind = f"a step at another peer ({kind})"
        elif kind in SERVED or kind in JOB_STEPS or kind in SKIPPED_STEPS or kind in HARNESS_STEPS \
                or (kind in DEVICE_STEPS and only_reboots(case)):
            continue
        if kind not in out:
            out.append(kind)
    return out


def replay(rig, case) -> tuple[list[str], int, int]:
    """The mismatches, and the number of steps replayed and skipped. Raises ``Unmet`` for a case it cannot replay."""
    if unserved(case):
        raise Unmet("needs " + ", ".join(unserved(case)))
    a = Adapter(rig, merge(WORLD, case.get("setup", {})))
    bad: list[str] = []
    bodies: dict[int, dict] = {}
    ran = skipped = 0
    try:
        for i, st in enumerate(case["steps"], 1):
            where = f"{case['id']} step {i} ({st['do']})"
            if st["do"] in SERVED or st["do"] in JOB_STEPS:
                status, out = a.operation(st) if st["do"] in SERVED else a.job_operation(st)
                e = st["expect"]
                a.number_jobs(out)
                a.learn(e.get("body"), out)
                view = a.case_view(out)
                bad += check(where, e, status, view)
                bodies[i] = view
                if "same_body_as" in e and json.dumps(view) != json.dumps(bodies.get(e["same_body_as"])):
                    bad.append(f"{where}: the answer is not byte for byte the answer of step {e['same_body_as']}")
                if "same_shape_as" in e and json.dumps(mask(view)) != json.dumps(mask(bodies[e["same_shape_as"]])):
                    bad.append(f"{where}: the answer is not the answer of step {e['same_shape_as']} but for its ids")
                ran += 1
                if st["do"] == "enrolment" and status == 200:
                    bad += [f"{where}: {m}" for m in a.read_problems(st.get("actor"), out)]
                if st["do"] == "enrolments" and "binding_nonce" in json.dumps(out):
                    bad.append(f"{where}: a list of enrolments carries a nonce")
            elif st["do"] == "tick":
                rig.clock.advance(st["seconds"])
            elif st["do"] == "world":
                bad += [f"{where}: {m}" for m in a.world_step(st)]
            elif st["do"] in DEVICE_STEPS:
                a.device = a.device or Device(a)
                bad += [f"{where}: {m}" for m in a.device.step(st)]
                ran += 1
            elif st["do"] == "sweep":
                bad += [f"{where}: {m}" for m in a.sweep(st.get("expect", {}))]
                ran += 1
            elif st["do"] == "peek" and st["what"] == "invitations":
                bad += [f"{where}: {m}" for m in a.invitations(st["expect"])]
                ran += 1
            else:
                a.name_device(st.get("device"))  # a read of a device this core does not serve names the new one
                skipped += 1
    finally:
        a.c.close()
    return bad, ran, skipped


@pytest.mark.parametrize("case", ALL, ids=[c["id"] for c in ALL])
def test_the_contracts_enrolment_case_against_the_core(rig, case):
    if case["id"] in SKIPPED_CASES:
        pytest.skip(SKIPPED_CASES[case["id"]])
    bad, ran, _ = replay(rig, case)
    assert bad == [] and ran > 0


def test_every_enrolment_case_is_replayed_or_named():
    assert len(ALL) == 39
    assert set(SKIPPED_CASES) <= {c["id"] for c in ALL}
    kinds = {st["do"] for c in ALL for st in c["steps"]}
    assert kinds <= set(SERVED) | JOB_STEPS | SKIPPED_STEPS | HARNESS_STEPS


def test_the_adapter_fails_a_case_whose_expectation_is_not_met(rig):
    case = {"id": "self-01", "steps": [{"do": "enrol", "actor": "u-owner-a", "fleet": "fl-a", "idem": "k",
                                        "body": {"role": "companion"}, "expect": {"status": 200}}]}
    bad, ran, _ = replay(rig, case)
    assert ran == 1 and len(bad) == 1 and "status 201, expected 200" in bad[0]


# -- the other case files: replayed when this core can, unmet for a named reason when it cannot ---------------------------

OTHER = [c for f in sorted(CASES.glob("*.json")) if f.name not in ("world.json", "cases.schema.json", "enrol.json")
         for c in json.loads(f.read_text("utf-8"))["cases"]]


def classify(rig, case) -> str:
    """``replayed``, or ``unmet: <why>``: what the case needs that this core does not serve, a change of the world it
    cannot make, a case none of whose steps it serves, or the first answer of its own that is not the case's."""
    try:
        bad, ran, _ = replay(rig, case)
    except Unmet as e:
        return f"unmet: {e}"
    if ran == 0:
        return "unmet: no step of it is one this core serves (" + ", ".join(sorted({st["do"] for st in case["steps"]})) + ")"
    return "replayed" if not bad else f"unmet: {bad[0][:300]}"


# The cases this core replays today, all of whose steps it serves (or leaves unchecked: ``SKIPPED_STEPS``) and whose every
# answer is the case's: a reboot from its preview to its confirmation, and a preview of an operation it does not carry is refused by the caller's right first.
REPLAYED = {"cfg-09", "cfg-23", "cfg-24", "cfg-32", "upd-01", "job-08", "lc-02", "lc-04", "lc-08", "lc-13", "lc-14", "off-01", "off-02", "off-03", "off-05", "off-07", "off-17",
            "off-22", "off-27", "fac-01", "fac-02", "fac-03", "fac-04", "fac-05"}
# What an unmet case may be unmet for. Anything else is a case the core should have met, or a refusal not yet named.
UNMET = re.compile(
    r"unmet: (needs .*|a change of .* this core cannot make|no step of it is one this core serves .*"
    r"|a device removed from its fleet in the world"
    # the one answer of its own that is not the case's: an operation the core does not carry (``not_enabled``) where the
    # case has the reference make a change, or refuse it for a reason of that operation's own
    r"|\S+ step \d+ \((preview|apply)\): status 501, expected \d+ .*\"code\": \"not_enabled\".*)\Z", re.S)


@pytest.mark.parametrize("case", OTHER, ids=[c["id"] for c in OTHER])
def test_every_other_case_is_replayed_or_unmet_for_a_named_reason(rig, case):
    got = classify(rig, case)
    if case["id"] in REPLAYED:
        assert got == "replayed"
    else:
        assert UNMET.fullmatch(got), got  # a case that begins to pass is added to REPLAYED, never passes unseen


def test_the_replayed_cases_are_the_ones_named_and_the_corpus_is_the_one_counted():
    assert REPLAYED <= {c["id"] for c in OTHER} and len(OTHER) == 249
    assert len({c["id"] for c in OTHER}) == len(OTHER)


# -- the adapter's own checks on the job steps (a case of this repository's, not the contract's) ---------------------------

REBOOT_FLOW = {"id": "self-03", "steps": [
    {"do": "preview", "actor": "u-owner-a", "device": "dev-1", "body": {"operation": "device.reboot"}, "as": "p1",
     "expect": {"status": 200, "body": {"operation": "device.reboot", "change": {"consequence": "offline_until_return"}}}},
    {"do": "apply", "actor": "u-owner-a", "preview": "$p1", "idem": "k-1", "confirm": "$p1",
     "expect": {"status": 202, "body": {"job": {"id": "job-1", "operation": "device.reboot", "state": "accepted",
                                                 "peer_id": "peer-a", "reboot": {"phase": "requested"}}}}},
    {"do": "apply", "actor": "u-owner-a", "preview": "$p1", "idem": "k-1", "confirm": "$p1",
     "expect": {"status": 200, "body": {"job": {"id": "job-1"}}}, },
    {"do": "job", "actor": "u-user-1", "job": "job-1", "expect": {"status": 404, "code": "not_found"}},
    {"do": "jobs", "actor": "u-owner-a", "expect": {"status": 200, "body": {"jobs": [{"id": "job-1"}]}}},
    {"do": "cancel", "actor": "u-owner-a", "job": "job-1", "expect": {"status": 200, "body": {
        "state": "cancelled", "outcome": {"reason": "caller_before_dispatch"}}}},
    {"do": "cancel", "actor": "u-owner-a", "job": "job-1", "expect": {"status": 409, "code": "not_cancellable"}},
    {"do": "enrol", "actor": "u-owner-a", "fleet": "fl-a", "idem": "k-e", "body": {"role": "companion"},
     "expect": {"status": 201, "body": {"job": {"id": "job-2", "operation": "device.enrol"}}}},
    {"do": "jobs", "actor": "u-owner-a", "expect": {"status": 200, "body": {"jobs": [{"id": "job-1"}, {"id": "job-2"}]}}},
]}


def test_the_adapter_replays_a_reboot_through_the_job_routes_with_the_cases_job_ids(rig):
    bad, ran, _ = replay(rig, REBOOT_FLOW)
    assert bad == [] and ran == 9


def test_the_adapter_fails_a_job_case_whose_expectation_is_not_met(rig):
    case = {"id": "self-04", "steps": [REBOOT_FLOW["steps"][0], {**REBOOT_FLOW["steps"][1], "expect": {
        "status": 202, "body": {"job": {"id": "job-1", "state": "running"}}}}]}
    bad, ran, _ = replay(rig, case)
    assert ran == 2 and len(bad) == 1 and "step 2 (apply)" in bad[0]


def test_the_adapter_fails_an_offer_case_whose_answers_differ_or_whose_invitations_are_not_the_cores(rig):
    case = next(c for c in OTHER if c["id"] == "off-22")
    steps = copy.deepcopy(case["steps"])
    steps[1]["body"]["expires_in_s"] = 300  # the second preview now says another time than the first
    steps[1]["expect"].pop("body")
    steps[6]["expect"] = {"count": 0, "items": []}
    bad, _, _ = replay(rig, {**case, "steps": steps[:2] + steps[2:7]})
    assert any("step 2 (preview): the answer is not the answer of step 1" in b for b in bad)
    assert any("step 7 (peek): 1 invitations, not 0" in b for b in bad)


# -- the contract's job cases (``jobs.json``), one by one ------------------------------------------------------------------

# What each job case of the contract needs that this core does not serve: ``read`` is ``startRead``, whose ops the
# dispatch catalogue does not hold yet; ``deliver`` and ``event`` are the reference's own delivery and device answers,
# which here are the broker worker's and a device's; a second peer is federation the core does not model. job-08 (the
# enrolment lifetime and its expiry on a sweep) is replayed (``REPLAYED``).
JOB_CASES_UNMET = {
    "job-01": "unmet: needs read",
    "job-02": "unmet: needs more than one peer, read, a step at another peer (deliver), a step at another peer (event), "
              "a step at another peer (job), a step at another peer (peek), deliver, event",
    "job-03": "unmet: needs deliver",
    "job-04": "unmet: needs read, deliver, event",
    "job-05": "unmet: needs read, deliver",
    "job-06": "unmet: needs read, deliver",
    "job-07": "unmet: needs read",
}
JOB_CASES = json.loads((CASES / "jobs.json").read_text("utf-8"))["cases"]


@pytest.mark.parametrize("case", JOB_CASES, ids=[c["id"] for c in JOB_CASES])
def test_each_job_case_is_replayed_or_unmet_for_exactly_the_reason_named(rig, case):
    got = classify(rig, case)
    assert got == JOB_CASES_UNMET.get(case["id"], "replayed")


def test_the_job_cases_are_the_eight_of_the_contract():
    assert [c["id"] for c in JOB_CASES] == [f"job-0{i}" for i in range(1, 9)]
    assert set(JOB_CASES_UNMET) | {"job-08"} == {c["id"] for c in JOB_CASES} and "job-08" in REPLAYED


ENROL_60 = {"do": "enrol", "actor": "u-owner-a", "fleet": "fl-a", "idem": "k-s",
            "body": {"role": "companion", "ttl_s": 60}, "expect": {"status": 201}}


def test_a_sweep_step_counts_what_the_cores_sweeps_ended(rig):
    case = {"id": "self-05", "steps": [ENROL_60, {"do": "sweep", "expect": {"expired": 0, "abandoned": 0}},
                                       {"do": "tick", "seconds": 60}, {"do": "sweep", "expect": {"expired": 1}},
                                       {"do": "sweep", "expect": {"expired": 0}},
                                       {"do": "job", "actor": "u-owner-a", "job": "job-1",
                                        "expect": {"status": 200, "body": {"state": "expired"}}}]}
    bad, ran, _ = replay(rig, case)
    assert bad == [] and ran == 5


def test_a_sweep_step_fails_a_wrong_expectation(rig):
    wrong = {"id": "self-06", "steps": [ENROL_60, {"do": "tick", "seconds": 60},
                                        {"do": "sweep", "expect": {"expired": 2, "abandoned": 1}}]}
    bad, ran, _ = replay(rig, wrong)
    assert ran == 2 and bad == ["self-06 step 3 (sweep): expired 1, expected 2",
                                "self-06 step 3 (sweep): abandoned 0, expected 1"]
