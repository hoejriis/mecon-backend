"""Enrolment: a device joins a fleet (contracts/device-management/v1, "Enrolment and the first Companion"). Internal
to the devices module; ``api`` exposes ``Enrolments`` and ``http`` its routes.

Three steps and a read, each run in one write transaction of the core file, so a change and its audit entry commit
together or not at all:

1. ``create`` (``enrolment.create``, a Fleet Owner of the fleet; the resolver decides that before this runs): an
   enrolment for a Companion of one account of the fleet (the owner's own by default) or for a Repeater, under the
   caller's ``Idempotency-Key``. Its job is ``accepted`` and lives 900 s unless asked for less. Its nonce is 128 bits
   from a CSPRNG (``secrets``), drawn for it alone. A replay of the same key and request answers 200 with the first
   enrolment as it is now, the nonce in it only while it is ``open``, and is answered before the account and the
   audit are looked at; another request under the key is ``idempotency_conflict``. The key is its caller's own.
2. ``bind`` (``enrolment.complete``): only the account the enrolment names (and still of its fleet) binds it; anyone
   else, its opener included, is told ``not_found``. The device's Ed25519 binding of its id and node key for this
   enrolment's nonce is verified (``proofs.binding_ok``): another key, another nonce, another id is
   ``binding_invalid``. A device whose node key is known, or whose id another node key holds (an enrolled device or a
   bound enrolment), is ``already_enrolled``: one device id, one enrolled key. A first provisioning goes over the
   USB cable only (``cable_required``). The answer carries the provisioning (``Deployment``, the Deployment's record),
   and the nonce is spent: the row leaves ``open`` and never returns (the schema refuses it). The same device
   presenting the same signed answer again gets the same answer.
3. ``confirm`` (``enrolment.complete``): the device's signed read-back, verified by the node key bound at the bind
   (``proofs.open_signed_result``), with ``status`` ``ok`` and a ``result`` that says ``provisioned`` for this
   Deployment, revision 1 and (for the read-back of ``deployment.provision``) this device's id and node key; anything
   else is ``proof_invalid``. Then the device is recorded with its id, its node key and its binding proof
   (``devices_identities``), joins the fleet, and a Companion is assigned to the enrolee.

``read`` (``enrolment.read``): the opener, every owner of the fleet and the enrolee (while of the fleet) read it; to
anyone else it is ``not_found``. Only the enrolee's read carries ``binding_nonce``: the nonce while the enrolment is
``open`` and its opener still owns the fleet, else null. ``cancel``: the opener cancels it before the bind.

An enrolment is the authority of the owner who opened it: once they no longer own the fleet (or are disabled), the
next bind or confirmation voids it (job ``refused``, ``authority``) and answers ``forbidden``. Expiry: an open
enrolment past its time is ``expired``; a bound one not confirmed within 900 s of its bind ends ``failed`` with its
job ``unknown``. Both are applied at the start of each operation (``sweep``).

Not in this slice (contracts/device-management/v1 has them): the contest of a device id that another key claims
(the claim is refused as ``already_enrolled`` and nothing is opened), the local unlock secret, the federated
assignment event, and the generic job reads (``getJob``, ``listJobs``); an enrolment's job lives on its row.
"""
from __future__ import annotations

import json
import re
import secrets
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass, field

from . import proofs
from . import store

ENROLMENT_TTL_S = 900
MAX_DEVICES_PER_ACCOUNT = store.SLOTS
READ_BACK_MAX_BYTES = 4096
PROVISION_MAX_BYTES = 4096
MQTT_CAPABILITY = "mqtt.profile.anchor"  # in a hello if and only if the build has MQTT (the firmware's device interface)
CAPABILITIES_MAX = 256  # a bind carries the device's whole hello, every page joined in order (device management draft.18)
ROLES = ("companion", "repeater")
ID = re.compile(r"(?!\.{1,2}\Z)[A-Za-z0-9._-]{1,64}")
HARDWARE = re.compile(r"[\x20-\x7e]{1,64}")
VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")
DEVICE_REFUSAL = re.compile(r"[a-z][a-z0-9_]{0,47}")
CAPABILITY = re.compile(r"[a-z0-9_.]{1,48}")

STATUS = {
    "bad_request": 400, "unauthenticated": 401, "forbidden": 403, "not_found": 404, "already_enrolled": 409,
    "wrong_fleet": 409, "enrolment_state": 409, "assignment_limit": 409, "not_cancellable": 409,
    "idempotency_conflict": 409, "invalid_value": 422, "user_not_in_fleet": 422, "role_mismatch": 422,
    "proof_invalid": 422, "binding_invalid": 422, "cable_required": 422, "unavailable": 503,
}


class Refused(Exception):
    """An operation the contract refuses. Nothing is written: the transaction rolls back."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def error(code: str) -> tuple[int, dict]:
    """The core's answer to a refusal: ``{code, retryable}``; the facade adds ``message`` and ``request_id``."""
    return STATUS[code], {"code": code, "retryable": code == "unavailable"}


def canon(v: object) -> str:
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def draw_nonce(enrolment_id: str) -> str:
    """128 bits from the operating system's CSPRNG, for this enrolment alone."""
    return secrets.token_hex(16)


@dataclass
class Enrolments:
    """The enrolment operations of one peer. ``peer_id`` names the peer that owns the enrolment jobs; ``deployment``
    is the Deployment's record every provisioning carries (its id and name, ``dak``, ``authority_epoch``,
    ``authority_set`` and ``authority_set_sig``, and ``broker``: ``profile``, ``role``, ``keys`` and exactly one of
    ``ca`` and ``fingerprint``). ``nonce`` draws a nonce; only a test replaces it."""
    peer_id: str
    deployment: dict
    nonce: Callable[[str], str] = field(default=draw_nonce)
    broker_enrolment: object | None = None  # a ``broker_admin.DeviceEnrolment``; None: the core administers no broker

    # ---- who is who, read now, through the module's principals view (enabled accounts only) ----------------------

    @staticmethod
    def _owns(c: sqlite3.Connection, account: str, fleet: str) -> bool:
        """An enabled owner of the fleet now."""
        return c.execute("SELECT 1 FROM devices_v_fleet_principals WHERE account_id = ? AND fleet_id = ? AND "
                         "principal = 'fleet_owner'", (account, fleet)).fetchone() is not None

    @staticmethod
    def _of_fleet(c: sqlite3.Connection, account: str, fleet: str) -> bool:
        """An enabled owner or member of the fleet now."""
        return c.execute("SELECT 1 FROM devices_v_fleet_principals WHERE account_id = ? AND fleet_id = ?",
                         (account, fleet)).fetchone() is not None

    @staticmethod
    def _assigned(c: sqlite3.Connection, account: str) -> int:
        return c.execute("SELECT count(*) FROM devices_assignments WHERE account_id = ? AND ended_at IS NULL",
                         (account,)).fetchone()[0]

    # ---- rows and views -------------------------------------------------------------------------------------------

    _COLS = ("enrolment_id", "job_id", "fleet_id", "role", "enrolee_id", "created_by", "idem_key", "request", "nonce",
             "state", "job_state", "job_reason", "job_ended_at", "device_status", "created_audit", "created_at",
             "updated_at", "expires_at", "device_id", "device_uid", "node_key", "binding_sig", "hello", "bound_with",
             "bound_audit", "dispatched_at", "provisioning_expires_at", "refusal")

    def _row(self, c: sqlite3.Connection, where: str, arg: object) -> dict | None:
        r = c.execute(f"SELECT {', '.join(self._COLS)} FROM devices_enrolments WHERE {where} = ?", (arg,)).fetchone()
        return None if r is None else dict(zip(self._COLS, r))

    def job_view(self, en: dict) -> dict:
        outcome = None
        if en["job_reason"] is not None:
            outcome = {"reason": en["job_reason"], "device_status": en["device_status"], "at": en["job_ended_at"]}
        return {"id": en["job_id"], "operation": "device.enrol", "device_id": en["device_id"],
                "fleet_id": en["fleet_id"], "state": en["job_state"], "created_at": en["created_at"],
                "updated_at": en["updated_at"], "expires_at": en["expires_at"], "peer_id": self.peer_id,
                "caller_id": en["created_by"], "outcome": outcome, "cancel_requested_at": None,
                "args": {"role": en["role"], "enrolee_id": en["enrolee_id"]}, "enrolment_id": en["enrolment_id"]}

    def job(self, c: sqlite3.Connection, actor: str, job_id: str, now: int,
            fleet_scope: str | None = None) -> dict | None:
        """The enrolment's job as ``getJob`` reads it: to the owner who opened the enrolment and to the account it
        names, and to no one else (None); with ``fleet_scope`` (an agent token's fleet), of that fleet only."""
        self.sweep(c, now)
        en = self._row(c, "job_id", job_id) if isinstance(job_id, str) else None
        if en is None or actor not in (en["created_by"], en["enrolee_id"]) \
                or (fleet_scope is not None and en["fleet_id"] != fleet_scope):
            return None
        return self.job_view(en)

    def jobs(self, c: sqlite3.Connection, actor: str, now: int, device_id: str | None = None,
             fleet_scope: str | None = None) -> list[dict]:
        """The enrolment jobs ``listJobs`` shows ``actor``, oldest first, for one device when ``device_id`` is given and
        of one fleet with ``fleet_scope``."""
        self.sweep(c, now)
        rows = c.execute("SELECT job_id FROM devices_enrolments WHERE (created_by = ? OR enrolee_id = ?) "
                         "AND (? IS NULL OR device_id = ?) AND (? IS NULL OR fleet_id = ?) ORDER BY seq",
                         (actor, actor, device_id, device_id, fleet_scope, fleet_scope))
        return [self.job_view(self._row(c, "job_id", r[0])) for r in rows.fetchall()]

    def cancel_job(self, c: sqlite3.Connection, actor: str, job_id: str, now: int) -> tuple[int, dict]:
        """``cancelJob`` of an enrolment's job, answered as ``{status, body}`` (a refusal is the answer, not an error)."""
        try:
            return self.cancel(c, actor, job_id, now)
        except Refused as r:
            return error(r.code)

    @staticmethod
    def view(en: dict) -> dict:
        """An answer to the opener or the enrolee of what they just did (``EnrolmentView``)."""
        return {"enrolment_id": en["enrolment_id"], "fleet_id": en["fleet_id"], "role": en["role"],
                "enrolee_id": en["enrolee_id"], "state": en["state"], "expires_at": en["expires_at"],
                "device_id": en["device_id"], "job_id": en["job_id"], "binding_nonce": en["nonce"],
                "device_refusal": en["refusal"]}

    @staticmethod
    def state_view(en: dict) -> dict:
        """A read of an enrolment (``EnrolmentState``): no secret."""
        return {"enrolment_id": en["enrolment_id"], "fleet_id": en["fleet_id"], "role": en["role"],
                "enrolee_id": en["enrolee_id"],
                "assignee_id": en["enrolee_id"] if en["role"] == "companion" else None, "state": en["state"],
                "expires_at": en["expires_at"], "device_id": en["device_id"], "job_id": en["job_id"],
                "device_refusal": en["refusal"]}

    def _answer(self, c, en_id: str, audit_seq: int, **extra) -> dict:
        en = self._row(c, "enrolment_id", en_id)
        return {**self.view(en), "job": self.job_view(en), "audit_id": f"aud-{audit_seq}", **extra}

    def provisioning(self, en: dict) -> dict:
        """What the Reader writes over the same cable, in order: the broker profile and its anchor as typed steps,
        then ``deployment.provision`` with ``deployment_text``, the exact text of ``deployment``. A device whose
        ``hello`` does not list ``mqtt.profile.anchor`` has no MQTT in its build (the firmware's device interface lists
        it if and only if it has): it gets no step and no ``broker_roles`` member, only the ``deployment`` and its text."""
        r = self.deployment
        b = r["broker"]
        mqtt = MQTT_CAPABILITY in json.loads(en["hello"])["capabilities"]
        deployment = {"contract_version": 1, "deployment_id": r["deployment_id"],
                      "deployment_name": r["deployment_name"], "node_public_key": en["node_key"],
                      "provision_revision": 1, "dak": r["dak"], "authority_epoch": r["authority_epoch"],
                      "authority_set": r["authority_set"], "authority_set_sig": r["authority_set_sig"]}
        if mqtt:
            deployment["broker_roles"] = [{"profile": b["profile"], "role": b["role"]}]
        anchor = {"step": 2, "kind": "ca_anchor", "profile": b["profile"]}
        anchor.update({"ca": b["ca"]} if "ca" in b else {"fingerprint": b["fingerprint"]})
        text = json.dumps(deployment, separators=(",", ":"), ensure_ascii=False)
        if len(text.encode("utf-8")) > PROVISION_MAX_BYTES:
            raise Refused("unavailable")
        return {"expires_at": en["provisioning_expires_at"],
                "before": [{"step": 1, "kind": "broker_profile", "profile": b["profile"], "keys": dict(b["keys"])},
                           anchor] if mqtt else [],
                "deployment": deployment, "deployment_text": text}

    # ---- the audit, in the caller's transaction ---------------------------------------------------------------------

    @staticmethod
    def _audit(c: sqlite3.Connection, now: int, actor: str, action: str, **ids) -> int:
        """An audit entry, ids only. An audit that cannot be written refuses the whole change (``unavailable``)."""
        try:
            return store.audit(c, now, actor, action, **ids)
        except sqlite3.DatabaseError:
            raise Refused("unavailable") from None

    # ---- the lifetime ---------------------------------------------------------------------------------------------

    def sweep(self, c: sqlite3.Connection, now: int) -> None:
        """An open enrolment past its time is ``expired`` (its job too, audited by this peer); a bound one not
        confirmed within ``ENROLMENT_TTL_S`` of its bind ends ``failed``, its job ``unknown``. Run in a savepoint:
        when it cannot be written (the audit refuses), the operation goes on without it, and it is tried again."""
        c.execute("SAVEPOINT enrolment_sweep")
        try:
            for en_id, job_id, fleet in c.execute(
                    "SELECT enrolment_id, job_id, fleet_id FROM devices_enrolments "
                    "WHERE state = 'open' AND job_state = 'accepted' AND ? >= expires_at ORDER BY seq", (now,)
                    ).fetchall():
                c.execute("UPDATE devices_enrolments SET state = 'expired', job_state = 'expired', "
                          "job_reason = 'expiry', job_ended_at = ?, updated_at = ? WHERE enrolment_id = ?",
                          (now, now, en_id))
                store.audit(c, now, self.peer_id, "job_expired", fleet_id=fleet, enrolment_id=en_id, job_id=job_id)
            c.execute("UPDATE devices_enrolments SET state = 'failed', job_state = 'unknown', "
                      "job_reason = 'abandon_deadline', job_ended_at = ?, updated_at = ? "
                      "WHERE state = 'bound' AND job_state = 'dispatched' AND ? >= dispatched_at + ?",
                      (now, now, now, ENROLMENT_TTL_S))
            c.execute("RELEASE enrolment_sweep")
        except sqlite3.DatabaseError:
            c.execute("ROLLBACK TO enrolment_sweep")
            c.execute("RELEASE enrolment_sweep")

    def _creator_lost(self, c: sqlite3.Connection, en: dict, now: int) -> tuple[int, dict] | None:
        """The enrolment is the authority of the owner who opened it: when they no longer own the fleet, or are
        disabled, it is void, its job ``refused`` on authority, and the answer is ``forbidden`` (committed)."""
        if self._owns(c, en["created_by"], en["fleet_id"]):
            return None
        c.execute("UPDATE devices_enrolments SET state = 'failed', job_state = 'refused', job_reason = 'authority', "
                  "job_ended_at = ?, updated_at = ? WHERE enrolment_id = ?", (now, now, en["enrolment_id"]))
        self._audit(c, now, self.peer_id, "job_refused", fleet_id=en["fleet_id"], enrolment_id=en["enrolment_id"],
                    job_id=en["job_id"])
        return error("forbidden")

    def _enrolee_row(self, c, actor: str, enrolment_id: str, fleet_scope: str | None) -> dict:
        """The enrolment, for the account it names while that account is still of its fleet; else ``not_found``."""
        en = self._row(c, "enrolment_id", enrolment_id) if isinstance(enrolment_id, str) else None
        if en is None or en["enrolee_id"] != actor or not self._of_fleet(c, actor, en["fleet_id"]) \
                or (fleet_scope is not None and en["fleet_id"] != fleet_scope):
            raise Refused("not_found")
        return en

    # ---- the operations -------------------------------------------------------------------------------------------

    def create(self, c: sqlite3.Connection, actor: str, fleet_id: str, idem: str, body: object,
               now: int) -> tuple[int, dict]:
        """``createEnrolment``. The resolver has checked the session and that ``actor`` owns ``fleet_id``."""
        self.sweep(c, now)
        if not isinstance(body, dict) or not set(body) <= {"role", "assign_to", "ttl_s"}:
            raise Refused("invalid_value")
        role, assign_to, ttl = body.get("role"), body.get("assign_to"), body.get("ttl_s")
        if role not in ROLES or ("assign_to" in body and not (isinstance(assign_to, str) and ID.fullmatch(assign_to))):
            raise Refused("invalid_value")
        if role == "repeater" and "assign_to" in body:
            raise Refused("invalid_value")
        if "ttl_s" in body and (isinstance(ttl, bool) or not isinstance(ttl, int) or not 1 <= ttl <= ENROLMENT_TTL_S):
            raise Refused("invalid_value")
        request = canon({"op": "enrolment.create", "fleet": fleet_id, "role": role, "assign_to": assign_to,
                         "ttl_s": ttl})
        seen = c.execute("SELECT enrolment_id, request FROM devices_enrolments WHERE created_by = ? AND idem_key = ?",
                         (actor, idem)).fetchone()
        if seen is not None:
            if seen[1] != request:
                raise Refused("idempotency_conflict")
            en = self._row(c, "enrolment_id", seen[0])
            return 200, {**self.view(en), "binding_nonce": en["nonce"] if en["state"] == "open" else None,
                         "job": self.job_view(en), "audit_id": f"aud-{en['created_audit']}"}
        enrolee = assign_to if assign_to is not None else actor
        if role == "companion":
            if not self._of_fleet(c, enrolee, fleet_id):
                raise Refused("user_not_in_fleet")
            if self._assigned(c, enrolee) >= MAX_DEVICES_PER_ACCOUNT:
                raise Refused("assignment_limit")
        seq = c.execute("SELECT coalesce(max(seq), 0) + 1 FROM devices_enrolments").fetchone()[0]
        en_id, job_id = f"enr-{seq}", f"job-{seq}"
        audit_seq = self._audit(c, now, actor, "enrolment_created", fleet_id=fleet_id, enrolment_id=en_id,
                                job_id=job_id, account_id=enrolee)
        c.execute("INSERT INTO devices_enrolments (seq, enrolment_id, job_id, fleet_id, role, enrolee_id, created_by, "
                  "idem_key, request, nonce, created_audit, created_at, updated_at, expires_at) "
                  "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                  (seq, en_id, job_id, fleet_id, role, enrolee, actor, idem, request, self.nonce(en_id), audit_seq,
                   now, now, now + (ttl if ttl is not None else ENROLMENT_TTL_S)))
        return 201, self._answer(c, en_id, audit_seq)

    def read(self, c: sqlite3.Connection, actor: str, enrolment_id: str, now: int,
             fleet_scope: str | None = None) -> tuple[int, dict]:
        """``getEnrolment``: to its opener, every owner of its fleet and its enrolee (while of the fleet)."""
        self.sweep(c, now)
        en = self._row(c, "enrolment_id", enrolment_id) if isinstance(enrolment_id, str) else None
        if en is None or (fleet_scope is not None and en["fleet_id"] != fleet_scope):
            raise Refused("not_found")
        enrolee = en["enrolee_id"] == actor and self._of_fleet(c, actor, en["fleet_id"])
        if not (en["created_by"] == actor or enrolee or self._owns(c, actor, en["fleet_id"])):
            raise Refused("not_found")
        out = self.state_view(en)
        if enrolee:
            live = en["state"] == "open" and self._owns(c, en["created_by"], en["fleet_id"])
            out["binding_nonce"] = en["nonce"] if live else None
        return 200, out

    def listing(self, c: sqlite3.Connection, actor: str, now: int, fleet_scope: str | None = None) -> tuple[int, dict]:
        """``listEnrolments``: every enrolment ``read`` shows ``actor``, oldest first, with no nonce in any."""
        self.sweep(c, now)
        rows = c.execute(
            "SELECT e.enrolment_id FROM devices_enrolments e WHERE (e.created_by = ? OR EXISTS (SELECT 1 FROM "
            "devices_v_fleet_principals p WHERE p.fleet_id = e.fleet_id AND p.account_id = ? AND "
            "(p.principal = 'fleet_owner' OR e.enrolee_id = ?))) AND (? IS NULL OR e.fleet_id = ?) ORDER BY e.seq",
            (actor, actor, actor, fleet_scope, fleet_scope)).fetchall()
        return 200, {"enrolments": [self.state_view(self._row(c, "enrolment_id", r[0])) for r in rows]}

    def bind(self, c: sqlite3.Connection, actor: str, enrolment_id: str, body: object, now: int,
             fleet_scope: str | None = None) -> tuple[int, dict]:
        """``bindEnrolment``."""
        en = self._enrolee_row(c, actor, enrolment_id, fleet_scope)
        self.sweep(c, now)
        en = self._row(c, "enrolment_id", en["enrolment_id"])
        d = body.get("device") if isinstance(body, dict) else None
        shaped = self._bind_shaped(body)
        repeat = en["state"] == "bound" and shaped and en["bound_with"] == canon(body)
        if en["state"] != "open" and not repeat:
            raise Refused("enrolment_state")
        lost = self._creator_lost(c, en, now)
        if lost is not None:
            return lost
        if repeat:
            return 200, self._bound_answer(en)
        if not shaped:
            raise Refused("invalid_value")
        if body["fleet_id"] != en["fleet_id"]:
            raise Refused("wrong_fleet")
        if body["binding_nonce"] != en["nonce"] \
                or not proofs.binding_ok(d["device_uid"], d["node_key"], en["nonce"], d["device_id_sig_nonce"]):
            raise Refused("binding_invalid")
        if d["deployment_state"] == "provisioned" or self._key_known(c, d["node_key"]):
            raise Refused("already_enrolled")
        if self._id_held(c, d["device_uid"], d["node_key"]):
            raise Refused("already_enrolled")
        if d["deployment_state"] == "corrupt":
            raise Refused("invalid_value")
        if body["connection"]["transport"] != "usb":
            raise Refused("cable_required")
        if d["role"] != en["role"]:
            raise Refused("role_mismatch")
        if en["role"] == "companion" and self._assigned(c, en["enrolee_id"]) >= MAX_DEVICES_PER_ACCOUNT:
            raise Refused("assignment_limit")
        audit_seq = self._audit(c, now, actor, "enrolment_bound", fleet_id=en["fleet_id"],
                                enrolment_id=en["enrolment_id"], job_id=en["job_id"])
        hello = {k: d[k] for k in ("hardware", "variant", "firmware_version", "capabilities") if k in d}
        try:
            c.execute("UPDATE devices_enrolments SET state = 'bound', job_state = 'dispatched', device_id = ?, "
                      "device_uid = ?, node_key = ?, binding_sig = ?, hello = ?, bound_with = ?, bound_audit = ?, "
                      "dispatched_at = ?, provisioning_expires_at = ?, updated_at = ? WHERE enrolment_id = ?",
                      (store.new_id("dev"), d["device_uid"], d["node_key"], d["device_id_sig_nonce"], canon(hello),
                       canon(body), audit_seq, now, now + ENROLMENT_TTL_S, now, en["enrolment_id"]))
        except sqlite3.IntegrityError as e:
            if "UNIQUE" in str(e):  # another bind took this id or key in the meantime
                raise Refused("already_enrolled") from None
            raise
        return 200, self._bound_answer(self._row(c, "enrolment_id", en["enrolment_id"]))

    def _bound_answer(self, en: dict) -> dict:
        """The answer of the bind, the same bytes for a repeat of it: the enrolment and its job as the bind left them,
        and the provisioning."""
        at_bind = {**en, "state": "bound", "job_state": "dispatched", "job_reason": None, "job_ended_at": None,
                   "device_status": None, "refusal": None, "updated_at": en["dispatched_at"]}
        return {**self.view(at_bind), "job": self.job_view(at_bind), "provisioning": self.provisioning(at_bind),
                "audit_id": f"aud-{en['bound_audit']}"}

    @staticmethod
    def _bind_shaped(body: object) -> bool:
        if not isinstance(body, dict):
            return False
        d, conn = body.get("device"), body.get("connection")
        if not (isinstance(body.get("fleet_id"), str) and isinstance(body.get("binding_nonce"), str)
                and proofs.NONCE.fullmatch(body["binding_nonce"]) and isinstance(conn, dict)
                and conn.get("transport") in ("ble", "usb") and isinstance(d, dict)):
            return False
        caps = d.get("capabilities")

        def s(k, rx):
            return isinstance(d.get(k), str) and rx.fullmatch(d[k]) is not None
        return (s("device_uid", proofs.HEX32) and s("node_key", proofs.HEX64) and s("device_id_sig_nonce", proofs.SIG64)
                and s("hardware", HARDWARE) and ("variant" not in d or s("variant", ID)) and d.get("role") in ROLES
                and d.get("deployment_state") in ("none", "provisioned", "corrupt") and s("firmware_version", VERSION)
                and isinstance(caps, list) and len(caps) <= CAPABILITIES_MAX and all(isinstance(x, str) for x in caps))

    @staticmethod
    def _key_known(c: sqlite3.Connection, node_key: str) -> bool:
        """A device with this node key is known to the Deployment: enrolled, or bound to an enrolment."""
        return c.execute("SELECT 1 FROM devices_identities WHERE node_key = ? UNION ALL "
                         "SELECT 1 FROM devices_enrolments WHERE state = 'bound' AND node_key = ? LIMIT 1",
                         (node_key, node_key)).fetchone() is not None

    @staticmethod
    def _id_held(c: sqlite3.Connection, device_uid: str, node_key: str) -> bool:
        """Another node key holds this device id: an enrolled device (whatever its lifecycle) or a bound enrolment."""
        return c.execute("SELECT 1 FROM devices_identities WHERE device_uid = ? AND node_key != ? UNION ALL "
                         "SELECT 1 FROM devices_enrolments WHERE state = 'bound' AND device_uid = ? AND node_key != ? "
                         "LIMIT 1", (device_uid, node_key, device_uid, node_key)).fetchone() is not None

    def confirm(self, c: sqlite3.Connection, actor: str, enrolment_id: str, body: object, now: int,
                fleet_scope: str | None = None) -> tuple[int, dict]:
        """``confirmEnrolment``."""
        en = self._enrolee_row(c, actor, enrolment_id, fleet_scope)
        self.sweep(c, now)
        en = self._row(c, "enrolment_id", en["enrolment_id"])
        if en["state"] != "bound":
            raise Refused("enrolment_state")
        lost = self._creator_lost(c, en, now)
        if lost is not None:
            return lost
        b = body if isinstance(body, dict) else {}
        outcome = b.get("outcome")
        shaped = (outcome == "provisioned" and isinstance(b.get("read_back"), str)
                  and len(b["read_back"].encode("utf-8")) <= READ_BACK_MAX_BYTES) \
            or (outcome == "refused" and isinstance(b.get("code"), str) and DEVICE_REFUSAL.fullmatch(b["code"])) \
            or (outcome == "not_provisioned" and b.get("deployment_state") in ("none", "corrupt"))
        if not shaped:
            raise Refused("invalid_value")
        rb = None
        if outcome == "provisioned":
            rb = self._proof(en, b["read_back"])
            if rb is None:
                raise Refused("proof_invalid")
            if en["role"] == "companion" and self._assigned(c, en["enrolee_id"]) >= MAX_DEVICES_PER_ACCOUNT:
                raise Refused("assignment_limit")
        ids = {"fleet_id": en["fleet_id"], "enrolment_id": en["enrolment_id"], "job_id": en["job_id"]}
        if outcome == "refused" and b["code"] != "wrong_device":
            # a write the Reader may make again: the enrolment stays bound, and the refusal is recorded
            audit_seq = self._audit(c, now, actor, "enrolment_refused", **ids)
            c.execute("UPDATE devices_enrolments SET refusal = ? WHERE enrolment_id = ?",
                      (b["code"], en["enrolment_id"]))
            return 200, self._answer(c, en["enrolment_id"], audit_seq)
        if outcome != "provisioned":
            audit_seq = self._audit(c, now, actor, "enrolment_failed", **ids)
            c.execute("UPDATE devices_enrolments SET state = 'failed', job_state = 'failed', job_reason = "
                      "'device_final', device_status = ?, job_ended_at = ?, updated_at = ? WHERE enrolment_id = ?",
                      (b["code"] if outcome == "refused" else b["deployment_state"], now, now, en["enrolment_id"]))
            return 200, self._answer(c, en["enrolment_id"], audit_seq)
        hello = json.loads(en["hello"])
        device_id = en["device_id"]
        assignee = en["enrolee_id"] if en["role"] == "companion" else None
        try:
            c.execute("INSERT INTO devices_devices (device_id, fleet_id, role, label, created_at, updated_at) "
                      "VALUES (?, ?, ?, ?, ?, ?)", (device_id, en["fleet_id"], en["role"], hello["hardware"], now, now))
            c.execute("INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, "
                      "enrolment_id, usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                      (device_id, en["device_uid"], en["node_key"], en["nonce"], en["binding_sig"],
                       en["enrolment_id"], rb["usig_boot"], rb["usig_seq"], now))
        except sqlite3.IntegrityError as e:
            if "UNIQUE" in str(e):
                raise Refused("already_enrolled") from None
            raise
        holds = proofs.deployment_record(rb)
        if holds is not None:
            store.record_authority(c, device_id, holds, now)
        if assignee is not None:
            try:
                store.assign(c, device_id, assignee, now, actor)
            except store.DevicesRefused as e:
                raise Refused("assignment_limit" if e.code == "assignment_limit" else "user_not_in_fleet") from None
        c.execute("UPDATE devices_enrolments SET state = 'completed', refusal = NULL, job_state = 'succeeded', "
                  "job_reason = 'device_final', device_status = 'provisioned', job_ended_at = ?, updated_at = ? "
                  "WHERE enrolment_id = ?", (now, now, en["enrolment_id"]))
        audit_seq = self._audit(c, now, actor, "enrolment_completed", device_id=device_id, account_id=assignee, **ids)
        return 200, self._answer(c, en["enrolment_id"], audit_seq)

    def broker_target(self, c: sqlite3.Connection, status: int, answer: dict) -> tuple[str, str, str] | None:
        """After ``confirm`` has committed: the (core device id, id on the topics, node key) of the device it enrolled, when a broker
        administration hook is set and the enrolment completed; else None. The broker is administered by the caller
        with ``broker_enrolment.enrolled`` outside any transaction. A refusal there is logged by name and does not
        undo the enrolment."""
        if self.broker_enrolment is None or status != 200 or answer.get("state") != "completed" \
                or answer.get("device_id") is None:
            return None
        row = c.execute("SELECT device_uid, node_key FROM devices_identities WHERE device_id = ?",
                        (answer["device_id"],)).fetchone()
        return None if row is None else (answer["device_id"], row[0], row[1])

    def _proof(self, en: dict, read_back: str) -> dict | None:
        """The read-back's ``result`` (with the envelope's ``op``, ``usig_boot`` and ``usig_seq``) when it proves the
        provisioning of this enrolment, else None."""
        env = proofs.open_signed_result(read_back, en["node_key"])
        if env is None:
            return None

        def count(v):
            return isinstance(v, int) and not isinstance(v, bool) and v >= 0
        if not (count(env.get("usig_boot")) and count(env.get("usig_seq"))):
            return None
        v, result = env.get("v"), env.get("result")
        if isinstance(v, bool) or v != 1 or env.get("status") != "ok" or not isinstance(result, dict):
            return None
        rb = {**result, "op": env.get("op"), "usig_boot": env["usig_boot"], "usig_seq": env["usig_seq"]}
        names = rb["op"] == "deployment.get" or (rb["op"] == "deployment.provision" and
                                                 rb.get("device_id") == en["device_uid"]
                                                 and rb.get("node_key") == en["node_key"])
        rev = rb.get("provision_revision")
        if not names or rb.get("state") != "provisioned" or rb.get("deployment_id") != self.deployment["deployment_id"] \
                or isinstance(rev, bool) or rev != 1:
            return None
        return rb

    def cancel(self, c: sqlite3.Connection, actor: str, job_id: str, now: int) -> tuple[int, dict]:
        """``cancelJob`` of an enrolment's job: its opener's, before the bind."""
        self.sweep(c, now)
        en = self._row(c, "job_id", job_id) if isinstance(job_id, str) else None
        if en is None or en["created_by"] != actor:
            raise Refused("not_found")
        if en["job_state"] != "accepted":
            raise Refused("not_cancellable")
        self._audit(c, now, actor, "job_cancelled", fleet_id=en["fleet_id"], enrolment_id=en["enrolment_id"],
                    job_id=en["job_id"])
        c.execute("UPDATE devices_enrolments SET state = 'cancelled', job_state = 'cancelled', job_reason = "
                  "'caller_before_dispatch', job_ended_at = ?, updated_at = ? WHERE enrolment_id = ?",
                  (now, now, en["enrolment_id"]))
        return 200, self.job_view(self._row(c, "enrolment_id", en["enrolment_id"]))
