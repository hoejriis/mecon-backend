"""Custody on this peer (contracts/identity-custody/v1): the record of an identity's custody, the copy wrapped at rest,
the status view, the acceptance of an export (``ic-export-accept``) and the KEK's life (``ic-kek-rotate``).

Every function that writes runs in the caller's write transaction (``BEGIN IMMEDIATE`` on the core's file), except
``rotate_kek`` and ``kek_init``, which own theirs because a file is made beside the transaction.

**What is stubbed.** The core has no federated assignment put and no identity job in the job store yet, so:
- the assignment's stamp is ``<this instance id>:<n>`` with ``lamport`` = ``n``, ``n`` being the devices module's own
  increasing assignment sequence (``devices.api.live_assignment``);
- the identity job is a row of this module (``open_identity_job``): it numbers jobs ``job-<n>`` and says which
  recipient (this peer) and stamp the Companion is to answer for. Nothing dispatches it to a Companion yet.
Uses of a copy are ``use``. The end of custody is in the schema (``migrations``, step 4); ``end_for_device`` asks for one.
Federation of a copy to the other peers and cold recovery are not here.
"""
from __future__ import annotations

import hashlib
import secrets
import sqlite3
from dataclasses import dataclass

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.exceptions import InvalidSignature

from ..db import transaction
from ..devices import api as devices
from . import hpke, identity_import, kek as kekmod
from .export import ID, JOB, Export, parse_export, signed_bytes
from .keys import canonical, fingerprint, key_matches, unb64u
from .kek import KekDir, generation_name

STATES = ("pending", "held", "suspended", "unavailable", "ended")
LIMITS = ["history_kept", "companion_copy_until_retired", "operator_copy_unrecallable",
          "isolated_peer_until_it_hears"]
# The order of ic-export-accept, as the README's refusal table has it.
EXPORT_REFUSALS = ("malformed", "foreign_deployment", "wrong_recipient", "unknown_device", "device_revoked",
                   "bad_signature", "unknown_job", "stale_assignment", "replayed_nonce", "custody_unavailable",
                   "seal_failed", "key_mismatch", "custody_exists")


class CustodyRefused(Exception):
    """An operator-level refusal (no assignment, no KEK, a KEK that is still needed). ``code`` is the reason."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Accepted:
    identity_id: str
    state: str


@dataclass(frozen=True)
class Refused:
    code: str


@dataclass(frozen=True)
class Status:
    """``view`` is the status view of the contract (``custody_status``). ``reason`` is None, or ``kek_lost``: the copy
    is wrapped under a KEK generation this peer cannot read, which the view shows as ``unavailable``."""
    view: dict
    reason: str | None


@dataclass(frozen=True)
class Rotation:
    kek_generation: str
    retired_kek_generation: str
    rewrapped: int
    unreadable: int  # copies left under the old generation because it could not be opened


def end_for_device(conn: sqlite3.Connection, device_id: str, ended_by: str, actor: str, now: int) -> None:
    """End every custody of the device that has not ended (``ic-end``), in the caller's write transaction: the wrap is
    deleted, the record is ``ended`` and audited ``custody_ended`` with ``ended_by``. Nothing when there is none."""
    conn.execute("INSERT INTO custody_end_requests (device_id, ended_by, actor, at) VALUES (?, ?, ?, ?)",
                 (device_id, ended_by, actor, now))


class Custody:
    def __init__(self, *, deployment_id: str, instance_id: str, instance_seed: bytes, keks: KekDir) -> None:
        if len(instance_seed) != 32:
            raise ValueError("an Ed25519 seed is 32 bytes")
        self.deployment_id = deployment_id
        self.instance_id = instance_id
        self._seed = instance_seed
        self.keks = keks
        self.instance_public = Ed25519PrivateKey.from_private_bytes(instance_seed).public_key().public_bytes_raw()
        self.instance_fingerprint = fingerprint(self.instance_public)

    def __repr__(self) -> str:  # the instance key's seed is never in a repr
        return f"Custody(instance_id={self.instance_id!r})"

    # -- the identity job and the record ------------------------------------------------------------------------

    def open_identity_job(self, conn: sqlite3.Connection, device_id: str, now: int, *, may_send: bool = True) -> dict:
        """The identity job of the device's live assignment: the record is made ``pending`` and the job numbered, once
        per assignment (asking again answers the same job). ``CustodyRefused('not_assigned')`` without an assignment."""
        a = devices.live_assignment(conn, device_id)
        if a is None:
            raise CustodyRefused("not_assigned")
        event_id = f"{self.instance_id}:{a['seq']}"
        row = conn.execute("SELECT identity_id FROM custody_records WHERE device_id = ? AND assignment_lamport = ?",
                           (device_id, a["seq"])).fetchone()
        if row is None:
            identity_id = f"idn_{secrets.token_hex(16)}"
            conn.execute("INSERT INTO custody_records (identity_id, device_id, user_id, assignment_event_id, "
                         "assignment_lamport, may_send, state, created_at, state_changed_at, instance_id) "
                         "VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
                         (identity_id, device_id, a["account_id"], event_id, a["seq"], int(may_send), now, now,
                          self.instance_id))
            conn.execute("INSERT INTO custody_jobs (device_id, identity_id, assignment_event_id, assignment_lamport, "
                         "created_at) VALUES (?, ?, ?, ?, ?)", (device_id, identity_id, event_id, a["seq"], now))
        else:
            identity_id = row[0]
        job = conn.execute("SELECT job_number FROM custody_jobs WHERE identity_id = ?", (identity_id,)).fetchone()[0]
        state = conn.execute("SELECT state FROM custody_records WHERE identity_id = ?", (identity_id,)).fetchone()[0]
        return {"identity_id": identity_id, "job_id": f"job-{job}", "state": state, "user_id": a["account_id"],
                "assignment": {"event_id": event_id, "lamport": a["seq"]},
                "recipient": {"instance_id": self.instance_id, "instance_key_fingerprint": self.instance_fingerprint}}

    # -- the KEK -------------------------------------------------------------------------------------------------

    def kek_init(self, conn: sqlite3.Connection, now: int) -> str:
        """The first KEK generation: ``custody_keks`` must be empty, and the file is never a replaced one."""
        if conn.execute("SELECT 1 FROM custody_keks").fetchone() is not None:
            raise CustodyRefused("kek_exists")
        try:
            self.keks.create(1)
        except FileExistsError:
            raise CustodyRefused("kek_file_exists") from None
        try:
            with transaction(conn):
                conn.execute("INSERT INTO custody_keks (generation, state, created_at, changed_at) "
                             "VALUES (1, 'current', ?, ?)", (now, now))
        except BaseException:
            self.keks.destroy(1)
            raise
        return generation_name(1)

    def _current(self, conn: sqlite3.Connection) -> tuple[int, bytes] | None:
        """The current generation and its key, or None: no generation, or its file is missing or refused."""
        row = conn.execute("SELECT generation FROM custody_keks WHERE state = 'current'").fetchone()
        if row is None:
            return None
        key = self.keks.read(row[0])
        return None if key is None else (row[0], key)

    def kek_state(self, conn: sqlite3.Connection) -> dict:
        """The generations (ids and states only) and whether the current one can be read."""
        gens = [{"kek_generation": generation_name(g), "state": s} for g, s in conn.execute(
            "SELECT generation, state FROM custody_keks ORDER BY generation")]
        return {"generations": gens, "usable": self._current(conn) is not None}

    def _open(self, conn: sqlite3.Connection, identity_id: str, cache: dict | None = None) -> bytes | None:
        """The 64-byte copy of an identity, or None: no copy, or its generation cannot be read, or it does not open."""
        row = conn.execute("SELECT generation, nonce, wrapped FROM custody_wraps WHERE identity_id = ?",
                           (identity_id,)).fetchone()
        if row is None:
            return None
        gen, nonce, wrapped = row
        cache = {} if cache is None else cache
        if gen not in cache:
            cache[gen] = self.keks.read(gen)
        if cache[gen] is None:
            return None
        return kekmod.unwrap(cache[gen], gen, identity_id, self.instance_id, nonce, wrapped)

    def rotate_kek(self, conn: sqlite3.Connection, now: int, actor: str = "system") -> Rotation:
        """A new generation, and every copy that can be opened re-wrapped under it in one transaction (``ic-kek-rotate``).
        The old generation is retired, kept, and destroyed only by ``destroy_kek``. A copy whose generation cannot be
        read stays as it is, and is counted in ``unreadable``. If the transaction fails the new file is removed."""
        cur = conn.execute("SELECT generation FROM custody_keks WHERE state = 'current'").fetchone()
        if cur is None:
            raise CustodyRefused("no_kek")
        old, new = cur[0], conn.execute("SELECT max(generation) FROM custody_keks").fetchone()[0] + 1
        try:
            new_key = self.keks.create(new)
        except FileExistsError:
            raise CustodyRefused("kek_file_exists") from None
        try:
            with transaction(conn):
                conn.execute("UPDATE custody_keks SET state = 'retired', changed_at = ? WHERE generation = ?",
                             (now, old))
                conn.execute("INSERT INTO custody_keks (generation, state, created_at, changed_at) "
                             "VALUES (?, 'current', ?, ?)", (new, now, now))
                done = lost = 0
                cache: dict = {}
                for identity_id, gen in conn.execute("SELECT identity_id, generation FROM custody_wraps "
                                                     "ORDER BY identity_id").fetchall():
                    secret = self._open(conn, identity_id, cache)
                    if secret is None:
                        lost += 1
                        continue
                    nonce, wrapped = kekmod.wrap(new_key, new, identity_id, self.instance_id, secret)
                    conn.execute("UPDATE custody_wraps SET generation = ?, nonce = ?, wrapped = ? WHERE identity_id = ?",
                                 (new, nonce, wrapped, identity_id))
                    done += 1
                identity_import.rewrap_import_key(self, conn, cache, new, new_key)
                self._audit(conn, now, actor, "kek_rotated", kek_generation=generation_name(new),
                            retired_kek_generation=generation_name(old))
        except BaseException:
            self.keks.destroy(new)
            raise
        return Rotation(generation_name(new), generation_name(old), done, lost)

    def destroy_kek(self, conn: sqlite3.Connection, generation: int, now: int) -> None:
        """Destroy a retired generation's file, once the operator knows no retained backup needs it. Refused for the
        current generation, an unknown one, and one a copy is still wrapped under."""
        row = conn.execute("SELECT state FROM custody_keks WHERE generation = ?", (generation,)).fetchone()
        if row is None:
            raise CustodyRefused("unknown_kek")
        if row[0] == "current":
            raise CustodyRefused("kek_current")
        if conn.execute("SELECT 1 FROM custody_wraps WHERE generation = ?", (generation,)).fetchone() is not None:
            raise CustodyRefused("kek_needed")
        if conn.execute("SELECT 1 FROM custody_import_keys WHERE generation = ?", (generation,)).fetchone() is not None:
            raise CustodyRefused("kek_needed")
        with transaction(conn):
            conn.execute("UPDATE custody_keks SET state = 'destroyed', changed_at = ? WHERE generation = ?",
                         (now, generation))
        self.keks.destroy(generation)

    def hold(self, conn: sqlite3.Connection, identity_id: str, public_key_text: str, secret: bytes, job_id: str | None,
             now: int) -> None:
        """Keep the copy of a pending record: wrapped under the current KEK, the record ``held`` with the identity's
        public key. ``secret`` is the 64-byte expanded key, which the caller has already checked against the public key
        (``ic-key-matches``). ``CustodyRefused('custody_unavailable')`` without a usable KEK (``ic-kek-missing``) and
        ``CustodyRefused('not_pending')`` for a record that is not pending. Nothing of ``secret`` is stored but its wrap."""
        current = self._current(conn)
        if current is None:
            raise CustodyRefused("custody_unavailable")
        gen, key = current
        if conn.execute("SELECT 1 FROM custody_records WHERE identity_id = ? AND state = 'pending'",
                        (identity_id,)).fetchone() is None:
            raise CustodyRefused("not_pending")
        nonce, wrapped = kekmod.wrap(key, gen, identity_id, self.instance_id, secret)
        conn.execute("UPDATE custody_records SET state = 'held', identity_public_key = ?, accepted_job_id = ?, "
                     "state_changed_at = ? WHERE identity_id = ?", (public_key_text, job_id, now, identity_id))
        conn.execute("INSERT INTO custody_wraps (identity_id, generation, nonce, wrapped) VALUES (?, ?, ?, ?)",
                     (identity_id, gen, nonce, wrapped))
        device_id = conn.execute(
            "SELECT device_id FROM custody_records WHERE identity_id = ?", (identity_id,)).fetchone()[0]
        self._audit(conn, now, "system", "custody_held", identity_id=identity_id, device_id=device_id)

    # -- the import of sealed identity secrets (Issue #18) --------------------------------------------------------

    def new_import_key(self, conn: sqlite3.Connection, now: int) -> str:
        """A one-off import key; its public key (base64url). The private half stays wrapped under the KEK."""
        return identity_import.new_import_key(self, conn, now)

    def destroy_import_key(self, conn: sqlite3.Connection, now: int) -> str:
        """Destroy the active import key; its public key."""
        return identity_import.destroy_active_import_key(conn, now)

    def import_identities(self, conn: sqlite3.Connection, doc: object, now: int):
        """All-or-nothing import of the secrets in ``doc`` (``identity_import``); the key is destroyed on success."""
        return identity_import.import_identities(self, conn, doc, now)

    # -- the export ----------------------------------------------------------------------------------------------

    def accept_export(self, conn: sqlite3.Connection, doc: object, now: int) -> Accepted | Refused:
        """``ic-export-accept``: the first failing check refuses, with nothing stored but its audit entry; the checks
        that need no private material come first, then a usable KEK, and only then is the seal opened."""
        x = parse_export(doc)
        if x is None:
            return self._refuse(conn, doc, "malformed", now)
        code = self._pre_checks(conn, x)
        if code is not None:
            return self._refuse(conn, doc, code, now)
        digest = hashlib.sha256(canonical(x.raw)).hexdigest()
        again = conn.execute("SELECT identity_id FROM custody_exports WHERE digest = ?", (digest,)).fetchone()
        if again is not None:  # ic-export-replay: answered as the first time, nothing new
            return Accepted(again[0], "held")
        if conn.execute("SELECT 1 FROM custody_nonces WHERE device_id = ? AND nonce = ?",
                        (x.device_id, x.nonce)).fetchone() is not None:
            return self._refuse(conn, doc, "replayed_nonce", now)
        if self._current(conn) is None:
            return self._refuse(conn, doc, "custody_unavailable", now)
        try:
            plain = hpke.open_sealed(self._seed, x.enc, x.ciphertext,
                                     hpke.info(x.deployment_id, x.identity_public_key_text, self.instance_id))
        except hpke.SealFailed:
            return self._refuse(conn, doc, "seal_failed", now)
        if not key_matches(plain, x.identity_public_key):
            return self._refuse(conn, doc, "key_mismatch", now)
        identity_id, have, state = conn.execute(
            "SELECT identity_id, identity_public_key, state FROM custody_records WHERE device_id = ? "
            "AND assignment_lamport = ?", (x.device_id, x.lamport)).fetchone()
        if have is None and state != "pending":
            return self._refuse(conn, doc, "stale_assignment", now)
        if have is not None and have != x.identity_public_key_text:
            return self._refuse(conn, doc, "custody_exists", now)
        conn.execute("INSERT INTO custody_nonces (device_id, nonce, at) VALUES (?, ?, ?)", (x.device_id, x.nonce, now))
        if have is None:
            self._audit(conn, now, "system", "export_accepted", identity_id=identity_id,
                        fp=fingerprint(x.identity_public_key), device_id=x.device_id, stamp=x.stamp(),
                        job_id=x.job_id)
            self.hold(conn, identity_id, x.identity_public_key_text, plain, x.job_id, now)
        conn.execute("INSERT INTO custody_exports (digest, identity_id, at) VALUES (?, ?, ?)",
                     (digest, identity_id, now))
        return Accepted(identity_id, "held")

    def _pre_checks(self, conn: sqlite3.Connection, x: Export) -> str | None:
        """The checks of ``ic-export-accept`` that need no private material, in the contract's order, up to the
        current assignment; the code of the first that fails, or None."""
        if x.deployment_id != self.deployment_id:
            return "foreign_deployment"
        if x.instance_id != self.instance_id or x.instance_key_fingerprint != self.instance_fingerprint:
            return "wrong_recipient"
        identity = devices.device_identity(conn, x.device_id)
        if identity is None:
            return "unknown_device"
        record = devices.device_record(conn, x.device_id)
        if record is None:
            return "unknown_device"
        if record[1] != "active":
            return "device_revoked"
        if not _signature_ok(identity["node_key"], x):
            return "bad_signature"
        job = conn.execute("SELECT assignment_event_id, assignment_lamport FROM custody_jobs WHERE job_number = ? "
                           "AND device_id = ?", (int(x.job_id[4:]), x.device_id)).fetchone()
        if job is None:
            return "unknown_job"
        live = devices.live_assignment(conn, x.device_id)
        stamp = (x.event_id, x.lamport)
        if live is None or stamp != (f"{self.instance_id}:{live['seq']}", live["seq"]) or stamp != tuple(job):
            return "stale_assignment"
        return None

    def _refuse(self, conn: sqlite3.Connection, doc: object, code: str, now: int) -> Refused:
        device = doc.get("device_id") if isinstance(doc, dict) else None
        job = doc.get("job_id") if isinstance(doc, dict) else None
        self._audit(conn, now, "system", "export_refused", code=code,
                    device_id=device if isinstance(device, str) and ID.fullmatch(device) else "unknown",
                    job_id=job if isinstance(job, str) and JOB.fullmatch(job) else None)
        return Refused(code)

    # -- the audit log -------------------------------------------------------------------------------------------

    def _audit(self, conn: sqlite3.Connection, now: int, actor: str, kind: str, *, identity_id: str | None = None,
               fp: str | None = None, device_id: str | None = None, stamp: dict | None = None,
               job_id: str | None = None, code: str | None = None, kek_generation: str | None = None,
               retired_kek_generation: str | None = None) -> None:
        conn.execute("INSERT INTO custody_audit (at, instance_id, actor, kind, identity_id, "
                     "identity_public_key_fingerprint, device_id, assignment_event_id, assignment_lamport, job_id, "
                     "code, kek_generation, retired_kek_generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                     (now, self.instance_id, actor, kind, identity_id, fp, device_id,
                      None if stamp is None else stamp["event_id"], None if stamp is None else stamp["lamport"],
                      job_id, code, kek_generation, retired_kek_generation))

    def audit(self, conn: sqlite3.Connection) -> list[dict]:
        """The custody audit log, as ``schemas/audit.schema.json`` has it, oldest first; then one ``use_counted``
        entry for each identity, use and day, with the count so far (``ic-use-count``: uses are not logged one by
        one)."""
        out = []
        for r in conn.execute("SELECT at, instance_id, actor, kind, identity_id, identity_public_key_fingerprint, "
                              "device_id, assignment_event_id, assignment_lamport, job_id, code, kek_generation, "
                              "retired_kek_generation, ended_by FROM custody_audit ORDER BY seq"):
            e = {"at": r[0], "instance_id": r[1], "actor": r[2], "kind": r[3]}
            for name, v in (("identity_id", r[4]), ("identity_public_key_fingerprint", r[5]), ("device_id", r[6]),
                            ("job_id", r[9]), ("code", r[10]), ("kek_generation", r[11]),
                            ("retired_kek_generation", r[12]), ("ended_by", r[13])):
                if v is not None:
                    e[name] = v
            if r[7] is not None:
                e["assignment"] = {"event_id": r[7], "lamport": r[8]}
            out.append(e)
        for identity_id, device_id, use, day, count, at in conn.execute(
                "SELECT u.identity_id, r.device_id, u.use, u.day, u.count, u.last_at FROM custody_use_counts u "
                "JOIN custody_records r ON r.identity_id = u.identity_id ORDER BY u.day, u.identity_id, u.use"):
            out.append({"at": at, "instance_id": self.instance_id, "actor": "system", "kind": "use_counted",
                        "identity_id": identity_id, "device_id": device_id, "use": use, "day": day, "count": count})
        return out

    def use_counts(self, conn: sqlite3.Connection, identity_id: str) -> dict[str, int]:
        """How often the identity's copy was used, ``decrypt`` and ``send``, over every day."""
        out = {"decrypt": 0, "send": 0}
        out.update(conn.execute("SELECT use, sum(count) FROM custody_use_counts WHERE identity_id = ? GROUP BY use",
                                (identity_id,)).fetchall())
        return out

    # -- what is read --------------------------------------------------------------------------------------------

    def record(self, conn: sqlite3.Connection, identity_id: str) -> dict | None:
        """The custody record of ``schemas/custody.schema.json``: what this peer stores, no field for a key."""
        r = conn.execute("SELECT identity_id, identity_public_key, device_id, user_id, assignment_event_id, "
                         "assignment_lamport, may_send, state, accepted_job_id, state_changed_at FROM custody_records "
                         "WHERE identity_id = ?", (identity_id,)).fetchone()
        if r is None:
            return None
        doc = {"kind": "custody_record", "identity_id": r[0], "identity_public_key": r[1], "device_id": r[2],
               "user_id": r[3], "assignment": {"event_id": r[4], "lamport": r[5]}, "may_send": bool(r[6]),
               "state": r[7], "custodians": [self.instance_id] if r[7] == "held" else [], "state_changed_at": r[9]}
        if r[8] is not None:
            doc["accepted_job_id"] = r[8]
        return doc

    def status(self, conn: sqlite3.Connection, device_id: str) -> Status | None:
        """The status view of the device's newest custody, or None when it has none. A copy that cannot be opened
        (its KEK generation is lost, or the wrap does not verify) reads as ``unavailable`` with the reason ``kek_lost``;
        that is an answer, not an error."""
        row = conn.execute("SELECT identity_id FROM custody_records WHERE device_id = ? "
                           "ORDER BY assignment_lamport DESC LIMIT 1", (device_id,)).fetchone()
        return None if row is None else self.status_of(conn, row[0])

    def status_of(self, conn: sqlite3.Connection, identity_id: str) -> Status | None:
        rec = self.record(conn, identity_id)
        if rec is None:
            return None
        state, reason, changed = rec["state"], None, rec["state_changed_at"]
        if state in ("held", "suspended", "unavailable") and self._open(conn, identity_id) is None:
            state, reason = "unavailable", "kek_lost"
        key = rec["identity_public_key"]
        fp = None if key is None else fingerprint(unb64u(key))
        view = {"kind": "custody_status", "identity_id": identity_id, "identity_public_key_fingerprint": fp,
                "device_id": rec["device_id"], "user_id": rec["user_id"], "state": state,
                "custodian_count": 1 if state == "held" else 0, "state_changed_at": changed, "limits": list(LIMITS)}
        return Status(view, reason)


def _signature_ok(node_key_hex: str, x: Export) -> bool:
    try:
        Ed25519PublicKey.from_public_bytes(bytes.fromhex(node_key_hex)).verify(x.signature, signed_bytes(x.raw))
    except (InvalidSignature, ValueError):
        return False
    return True
