"""The job store: contracts/job-lifecycle/v1 on SQLite. Internal to the jobs module.

Every operation is one ``BEGIN IMMEDIATE`` transaction on the store's connection (or, when the connection is already
inside one, the caller's: the core's writer runs every job inside its own transaction, ``_unit``): expiry and the
abandon deadline are swept, the operation runs, the sweep runs again, and every job it touched is written back, with
``updated_at`` moved when anything in its creator's view moved. An answer is returned only after the commit, so a
``created`` job is committed in state ``accepted``, and a delivery is counted before it is handed to a transport.

Send safety, held here and by the schema's triggers:
- An attempt's signed bytes are stored before its first delivery and are never signed again; a re-delivery hands over
  the same stored bytes, only while no device answer has opened the job, never after an answer that may mean it ran
  (``duplicate``, a ``message.get`` that found nothing), and at most every ``redeliver_s``.
- A handover the transport refused before anything was transmitted (``handover_refused``) is settled as never
  transmitted: the delivery count stays, the refusal is recorded beside it, and the attempt counts as not yet
  delivered, so a later round hands over the identical stored bytes again. Never once a transport took that handover's
  bytes or a device answered it; a publish that may have reached a transport stays uncertain. A repeat refused so is
  tried again on the same cadence, and never ends the job ``unknown``: when all that went out was answered ``busy``, the
  abandon deadline ends the job ``refused``, ``nothing_ran``.
- A request is repeated only over the transport it first went out on (``deliver``'s ``over``, ``jobs_handovers``).
- A job gets at most one new attempt, and only after a ``replay`` to an attempt delivered exactly once.
- An uncertain outcome ends ``unknown`` (the abandon deadline, ``unknown-job``, a device-reported ``unknown``) and
  is never sent again or sent another way. ``failed`` is only ever the device's own word.
- A result is applied only when it correlates (signed by the job's device, naming the request id and job number of
  the job's current attempt or of one of its controls); a result for a terminal job or a replaced attempt is ignored
  and counted. A terminal job never changes.
- A reboot a manager applied succeeds only when its device is seen to return (``returns``): until then every answer that
  would end another job ``succeeded`` leaves it ``running``.
- The caller's right, the device's fleet and its blocked flag are asked of the ``Authority`` port before every
  delivery and every signing.

An op the Backend delivers as one plain, already signed request (``deployment.authority_update``, device-dispatch/v1
section 1.1) is made only by ``create_backend_job``, which no route calls: its single attempt is stored with exactly the
request text the caller's builder gave for the request id the store chose, has no job number and never goes through
the ``Signer``, and the answer to it correlates by request id and op. ``create`` refuses it from every caller.

Given a ``Reach`` port the store also routes (contracts/device-dispatch/v1, section 7, in ``routes``): each attempt and
control is a request with its own dispatch facts and deliveries, a create may name a gateway (``via``), and every
handover goes out on the first eligible route chosen at that delivery. A delivery the route rules hold back
(``waiting`` with ``no_route`` or ``delivery_open``, ``route_refused`` with ``ineligible``) hands over nothing and
counts nothing; every lifecycle rule above still applies on top. Without the port nothing of this runs.
"""
from __future__ import annotations

import json
import logging
import re
import sqlite3
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from types import SimpleNamespace

from ..db import after_commit, empty_wal_after_commit, transaction
from . import dispatch, dm_args, relay, returns, scrub
from .ports import BACKEND, Authority, Clock, Reach, Signer
from .routes import ROUTE_DEFAULTS, RouteSettings, RouteTx, relayable


@dataclass(frozen=True)
class Settings:
    """The lifecycle's intervals (section 7). ``redeliver_unanswered``: a dispatched job that no device answer has
    opened is re-delivered on the ``redeliver_s`` cadence. A transport that must never publish the same request again
    by itself (contracts/broker/v1, "Commands") turns it off: then only a job the device answered with a plain
    ``busy`` (nothing ran, try later) is delivered again, and an unanswered one is read when quiet and otherwise ends
    ``unknown`` at the abandon deadline. ``hello_first_s`` and ``hello_every_s``: when a device that acknowledged a reboot
    is asked for its hello (``returns``)."""
    lease_s: int = 30
    redeliver_s: int = 60
    read_first_s: int = 900
    read_every_s: int = 300
    abandon_s: int = 3600
    ttl_s: int = 600
    ttl_max_s: int = 86400
    redeliver_unanswered: bool = True
    hello_first_s: int = 15
    hello_every_s: int = 30


DEFAULTS = Settings()
STATES = ("accepted", "dispatched", "running", "succeeded", "failed", "refused", "cancelled", "expired", "unknown")
TERMINAL = frozenset(("succeeded", "failed", "refused", "cancelled", "expired", "unknown"))
OPEN = ("accepted", "dispatched", "running")
TRANSITIONS = {
    "accepted": ("dispatched", "cancelled", "expired", "refused"),
    "dispatched": ("running", "succeeded", "failed", "refused", "cancelled", "unknown"),
    "running": ("succeeded", "failed", "cancelled", "unknown"),
}
ERRORS = {
    "invalid": "The request is not valid.",
    "conflict": "The request conflicts with an earlier request.",
    "not_found": "Not found.",
}
LOG = logging.getLogger("mecon_core.jobs.store")
_NAME = re.compile(r"[a-z0-9_-]{1,64}")
_OP = re.compile(r"[a-z]+\.[a-z]+")
_JOB_ID = re.compile(r"job_([1-9][0-9]{0,17})")
_REQ_ID = re.compile(r"rq-([1-9][0-9]{0,17})")
_BODY_KEYS = frozenset({"device", "command", "ttl_s"})
_READ_ONCE_KINDS = ("busy", "replay", "duplicate", "job_open")


def iso(t: int | None) -> str | None:
    return None if t is None else datetime.fromtimestamp(t, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def canon(v: object) -> str:
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def error(code: str) -> dict:
    """The fixed error body: it echoes nothing from the request."""
    return {"outcome": "error", "error": {"code": code, "message": ERRORS[code]}}


def _is_int(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


@contextmanager
def _unit(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """One operation's transaction: its own, or the caller's when the connection is already inside one (a job of the
    core's writer). Either way the answer is returned only after the commit of the transaction it ran in."""
    if conn.in_transaction:
        yield conn
    else:
        with transaction(conn):
            yield conn


def _sent(a: dict) -> int:
    """The attempt's handovers that may have reached a device: every delivery counted, less those its transport refused
    before anything was transmitted."""
    return a["deliveries"] - a["untransmitted"]


def _asked_again(a: dict) -> bool:
    """The device's latest answer to the attempt is a plain ``busy``: nothing ran, and it asks for a later try. The code
    of a ``busy`` to an un-numbered request is only recorded (device-dispatch/v1, section 1.1), so each one is plain."""
    answer = a["dispositions"]["device_answered"]
    return answer is not None and answer["status"] == "busy" and (answer["error"] is None or a["job_number"] is None)


@dataclass
class Answer:
    """What one operation answered, and the deliveries it committed, for the caller to hand to transports."""
    response: dict
    deliveries: list[dict] = field(default_factory=list)
    job: dict | None = None
    reason: str | None = None  # why a create was refused, for the Backend's own use: never in an error body


@dataclass
class _Job:
    seq: int
    caller: str
    device: str
    command: dict
    idempotency_key: str | None
    state: str
    created_at: int
    updated_at: int
    expires_at: int
    cancel_requested_at: int | None
    halted: bool
    need_attempt: bool
    read_wanted: bool
    replay_retried: bool
    claimed_by: str | None
    lease_until: int | None
    lease_boot: int | None
    outcome_reason: str | None
    outcome_status: str | None
    outcome_at: int | None
    via: str | None
    attempts: list[dict]
    controls: list[dict]
    events: list[dict]

    @property
    def id(self) -> str:
        return f"job_{self.seq}"


def view(j: _Job) -> dict:
    """The creator's view of a job. The lease is internal and is not in it."""
    return {
        "id": j.id, "caller": j.caller, "device": j.device, "command": dm_args.public_command(j.command),
        "idempotency_key": j.idempotency_key, "state": j.state, "created_at": iso(j.created_at),
        "updated_at": iso(j.updated_at), "expires_at": iso(j.expires_at),
        "cancel_requested_at": iso(j.cancel_requested_at), "redelivery_halted": j.halted,
        "attempts": [{"id": f"att_{a['seq']}", "request_id": f"rq-{a['request_seq']}", "job_number": a["job_number"],
                      "bytes": None if dm_args.holds_secret(j.command) or a["bytes"] == scrub.REDACTED else a["bytes"],
                      "deliveries": a["deliveries"], "nothing_ran": a["nothing_ran"],
                      "dispositions": a["dispositions"]} for a in j.attempts],
        "controls": [{"id": f"ctl_{c['seq']}", "op": c["op"], "request_id": f"rq-{c['request_seq']}",
                      "job_number": c["job_number"], "target_job_number": c["target_job_number"],
                      "attempt": f"att_{c['attempt_seq']}", "bytes": c["bytes"], "deliveries": c["deliveries"],
                      "transport_accepted": c["transport_accepted"], "device_answered": c["device_answered"]}
                     for c in j.controls],
        "events": [{"at": iso(e["at"]), "status": e["status"], "state": e["state"], "data": e["data"]}
                   for e in j.events],
        "outcome": None if j.outcome_reason is None else {
            "reason": j.outcome_reason, "device_status": j.outcome_status, "at": iso(j.outcome_at)},
    }


_JOB_COLUMNS = ("seq, caller, device, command, idempotency_key, state, created_at, updated_at, expires_at, "
                "cancel_requested_at, redelivery_halted, need_attempt, read_wanted, replay_retried, claimed_by, "
                "lease_until, lease_boot, outcome_reason, outcome_status, outcome_at")


class JobStore:
    """The authoritative job store over one SQLite connection. Opening it is a boot: every lease taken before it is
    void (its worker is gone), and nothing else in the persisted state changes."""

    def __init__(self, conn: sqlite3.Connection, *, clock: Clock, authority: Authority, signer: Signer,
                 settings: Settings = DEFAULTS, reach: Reach | None = None,
                 routes: RouteSettings = ROUTE_DEFAULTS) -> None:
        self.conn, self.clock, self.authority, self.signer, self.settings = conn, clock, authority, signer, settings
        self.reach, self.routes = reach, routes
        with _unit(conn):
            self.boot = _bump(conn, "boot")
            if scrub.ready(conn):  # a job closed before the rule held its write-only values: remove them
                scrub.scrub_closed(conn, int(clock()))
                empty_wal_after_commit(conn)  # a process that ended between a removal's commit and this

    # -- the operations ---------------------------------------------------------------------------------------------

    def create(self, caller: str, body: object, idempotency_key: str | None = None) -> Answer:
        return self._run(lambda tx: tx.create(caller, body, idempotency_key))

    def create_backend_job(self, device: str, request_for: Callable[[str], str], ttl_s: int | None = None) -> Answer:
        """The Backend's own job of an un-numbered op (``deployment.authority_update``, ``deployment.get``). ``request_for(request_id)``
        gives the request text for the request id the store chose; it must be the plain device request
        ``{"v":1,"id":<request id>,"op":<the op>,"args":{...}}`` (``federation.api.authority_update_request``). The
        text is stored as the attempt's bytes exactly as given, with no job number and no signing, and the job is
        ``accepted`` with its attempt already made: the deliverer's first handover sends it. Refused ``not_found`` for a
        device the Backend may not act on, ``invalid`` (with ``reason``) for a text that is not such a request. An
        exception from ``request_for`` leaves nothing recorded."""
        return self._run(lambda tx: tx.create_backend(device, request_for, ttl_s))

    def read(self, caller: str, job_id: str) -> Answer:
        return self._run(lambda tx: tx.read(caller, job_id))

    def list(self, caller: str) -> Answer:
        return self._run(lambda tx: tx.list(caller))

    def claim(self, worker: str, job_id: str) -> Answer:
        return self._run(lambda tx: tx.claim(worker, job_id))

    def sign(self, worker: str, job_id: str) -> Answer:
        return self._run(lambda tx: tx.sign(worker, job_id))

    def deliver(self, worker: str, job_id: str, over: str | None = None, gateways: Iterable[str] = ()) -> Answer:
        """``over``: the transport the caller will hand the delivery to, by a name that is never used for another
        (``broker``, or one hold). A request that went out on another is not delivered: ``pinned``, with its name.
        ``relay`` goes through one of ``gateways`` (those the caller can reach now) and nothing else; the delivery then
        carries its ``rf.request`` (``relay.ask``)."""
        def op(tx: _Tx) -> dict:
            if over == relay.RELAY and tx.rt is not None:
                tx.rt.links = frozenset(gateways)
            return tx.deliver(worker, job_id, over)
        return self._run(op)

    def gateways(self, job_id: str) -> list[str]:
        """The gateways that may carry the open job's next request now; none for a command that is not relayable."""
        tx = _Tx(self)
        j = tx.find(job_id)
        if j is None or tx.rt is None or j.state in TERMINAL or not relayable(j.command["op"]):
            return []
        return tx.rt.relays_for(j.device, j.via)

    def transport_ack(self, job_id: str, target: str) -> Answer:
        return self._run(lambda tx: tx.transport_ack(job_id, target))

    def handover_refused(self, job_id: str, target: str, delivery: int) -> Answer:
        """The transport refused the attempt's latest handover before anything was transmitted
        (contracts/device-dispatch/v1, section 7.6: a route that turned ineligible before a transport took it). Only the
        deliverer calls it, and only for a refusal that means nothing was published; never for a publish that may have
        reached a broker."""
        return self._run(lambda tx: tx.handover_refused(job_id, target, delivery))

    def device_answer(self, result: object) -> Answer:
        return self._run(lambda tx: tx.result(result, is_event=False))

    def device_event(self, result: object) -> Answer:
        return self._run(lambda tx: tx.result(result, is_event=True))

    def cancel(self, caller: str, job_id: str) -> Answer:
        return self._run(lambda tx: tx.cancel(caller, job_id))

    def relay_answer(self, delivery_id: str, answer: object, *, wait_s: object = None, code: object = None) -> Answer:
        """A gateway's own answer to a ``lora_relay`` delivery: never a device result (needs the ``Reach`` port)."""
        return self._run(lambda tx: tx.relay_answer(delivery_id, answer, wait_s, code))

    def end_waiting(self, device: str) -> Answer:
        """A device's credentials ended: every job of the device that nothing was sent for ends ``refused`` at once
        (reason ``nothing_ran``), whoever made it. A job already sent is left to end ``unknown`` at its abandon
        deadline (the authority check stops every delivery after this). The answer lists the ``jobs`` it ended."""
        return self._run(lambda tx: tx.end_waiting(device))

    def hellos_due(self) -> list[tuple[str, str]]:
        """(job id, device) of every acknowledged reboot whose device is to be asked for its hello now."""
        return returns.due(self.conn, int(self.clock()), self.settings.hello_first_s, self.settings.hello_every_s)

    def ask_hello(self, job_id: str) -> Answer:
        """A new ``hello`` request for a reboot that waits for its device's return (``returns.ask``)."""
        return self._run(lambda tx: returns.ask(tx, job_id))

    def tick(self) -> Answer:
        """Expiry and the abandon deadline at the clock's time, with nothing else."""
        return self._run(lambda tx: {"outcome": "idle"})

    # -- reads for operators and tests ----------------------------------------------------------------------------

    def views(self) -> list[dict]:
        """Every job's creator view, in id order (not caller-scoped: for the operator and the tests)."""
        seqs = [r[0] for r in self.conn.execute("SELECT seq FROM jobs_jobs ORDER BY seq")]
        return [view(_load(self.conn, s)) for s in seqs]

    def ignored_results(self) -> int:
        return self.conn.execute("SELECT value FROM jobs_counters WHERE name = 'ignored'").fetchone()[0]

    def open_jobs(self) -> list[tuple[str, str]]:
        """(job id, device) of every job not yet terminal, in id order: what a deliverer looks at each round."""
        return [(f"job_{s}", d) for s, d in self.conn.execute(
            "SELECT seq, device FROM jobs_jobs WHERE state IN ('accepted', 'dispatched', 'running') ORDER BY seq")]

    def _run(self, op) -> Answer:
        with _unit(self.conn):
            tx = _Tx(self)
            tx.sweep()
            response = op(tx)
            tx.sweep()
            tx.commit()
        job = response.pop("_view", None) if isinstance(response, dict) else None
        reason = response.pop("_reason", None) if isinstance(response, dict) else None
        return Answer(response, tx.out, job, reason)


def _bump(conn: sqlite3.Connection, name: str) -> int:
    conn.execute("UPDATE jobs_counters SET value = value + 1 WHERE name = ?", (name,))
    return conn.execute("SELECT value FROM jobs_counters WHERE name = ?", (name,)).fetchone()[0]


def _load(conn: sqlite3.Connection, seq: int) -> _Job | None:
    row = conn.execute(f"SELECT {_JOB_COLUMNS} FROM jobs_jobs WHERE seq = ?", (seq,)).fetchone()
    if row is None:
        return None
    (seq, caller, device, command, key, state, created, updated, expires, cancel_at, halted, need, read_wanted,
     retried, claimed_by, lease_until, lease_boot, reason, status, outcome_at) = row
    attempts = [{"seq": a[0], "request_seq": a[1], "job_number": a[2], "bytes": a[3], "deliveries": a[4],
                 "nothing_ran": bool(a[5]), "read_only": bool(a[6]), "dispositions": json.loads(a[7]),
                 "signed_at": a[8], "first_delivery_at": a[9], "last_delivery_at": a[10], "answered_at": a[11],
                 "untransmitted": a[12], "new": False}
                for a in conn.execute(
                    "SELECT seq, request_seq, job_number, bytes, deliveries, nothing_ran, read_only, dispositions, "
                    "signed_at, first_delivery_at, last_delivery_at, answered_at, "
                    "(SELECT count(*) FROM jobs_untransmitted u WHERE u.attempt_seq = jobs_attempts.seq) "
                    "FROM jobs_attempts "
                    "WHERE job_seq = ? ORDER BY seq", (seq,))]
    controls = [{"seq": c[0], "op": c[1], "request_seq": c[2], "job_number": c[3], "target_job_number": c[4],
                 "attempt_seq": c[5], "bytes": c[6], "deliveries": c[7], "delivered_at": c[8],
                 "transport_accepted": c[9], "device_answered": None if c[10] is None else json.loads(c[10]),
                 "new": False}
                for c in conn.execute(
                    "SELECT seq, op, request_seq, job_number, target_job_number, attempt_seq, bytes, deliveries, "
                    "delivered_at, transport_accepted, device_answered FROM jobs_controls "
                    "WHERE job_seq = ? ORDER BY seq", (seq,))]
    events = [{"at": e[0], "status": e[1], "state": e[2], "data": e[3], "new": False}
              for e in conn.execute("SELECT at, status, state, data FROM jobs_events WHERE job_seq = ? ORDER BY seq",
                                    (seq,))]
    via = conn.execute("SELECT via FROM jobs_job_gateways WHERE job_seq = ?", (seq,)).fetchone()
    return _Job(seq, caller, device, json.loads(command), key, state, created, updated, expires, cancel_at,
                bool(halted), bool(need), bool(read_wanted), bool(retried), claimed_by, lease_until, lease_boot,
                reason, status, outcome_at, None if via is None else via[0], attempts, controls, events)


def create_job(conn: sqlite3.Connection, caller: str, body: object, idempotency_key: str, *, clock: Clock,
               authority: Authority, settings: Settings = DEFAULTS) -> Answer:
    """One create inside the caller's transaction, for a producer that is not the deliverer: no boot (opening a
    ``JobStore`` voids every lease the worker holds), no sweep and nothing signed."""
    store = SimpleNamespace(conn=conn, clock=clock, authority=authority, signer=None, settings=settings, reach=None,
                            routes=ROUTE_DEFAULTS)
    with _unit(conn):
        response = _Tx(store).create(caller, body, idempotency_key)
    return Answer(response, reason=response.pop("_reason", None))


class _Tx:
    """One operation's unit of work, inside the store's transaction, at one clock reading."""

    def __init__(self, store: JobStore) -> None:
        self.s = store
        self.c = store.conn
        self.cfg = store.settings
        self.now = int(store.clock())
        self.cache: dict[int, _Job] = {}
        self.before: dict[int, str] = {}
        self.opened: set[int] = set()  # the jobs this operation found not yet terminal
        self.out: list[dict] = []
        self.rt = None if store.reach is None else RouteTx(self.c, self.now, store.reach, store.signer, store.routes)

    # -- loading and writing ----------------------------------------------------------------------------------------

    def load(self, seq: int) -> _Job | None:
        if seq in self.cache:
            return self.cache[seq]
        j = _load(self.c, seq)
        if j is not None:
            self.cache[seq] = j
            self.before[seq] = self._snap(j)
            if j.state not in TERMINAL:
                self.opened.add(seq)
        return j

    def find(self, job_id: object) -> _Job | None:
        m = _JOB_ID.fullmatch(job_id) if isinstance(job_id, str) else None
        return None if m is None else self.load(int(m.group(1)))

    @staticmethod
    def _snap(j: _Job) -> str:
        v = view(j)
        v["updated_at"] = None
        return canon(v)

    def _write(self, j: _Job) -> None:
        self.c.execute(
            "UPDATE jobs_jobs SET state = ?, updated_at = ?, cancel_requested_at = ?, redelivery_halted = ?, "
            "need_attempt = ?, read_wanted = ?, replay_retried = ?, claimed_by = ?, lease_until = ?, lease_boot = ?, "
            "outcome_reason = ?, outcome_status = ?, outcome_at = ? WHERE seq = ?",
            (j.state, j.updated_at, j.cancel_requested_at, int(j.halted), int(j.need_attempt), int(j.read_wanted),
             int(j.replay_retried), j.claimed_by, j.lease_until, j.lease_boot,
             j.outcome_reason, j.outcome_status, j.outcome_at, j.seq))
        for a in j.attempts:
            if a["new"]:
                self.c.execute(
                    "INSERT INTO jobs_attempts (seq, job_seq, device, request_seq, job_number, bytes, deliveries, "
                    "nothing_ran, read_only, dispositions, signed_at, first_delivery_at, last_delivery_at, "
                    "answered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (a["seq"], j.seq, j.device, a["request_seq"], a["job_number"], a["bytes"], a["deliveries"],
                     int(a["nothing_ran"]), int(a["read_only"]), canon(a["dispositions"]), a["signed_at"],
                     a["first_delivery_at"], a["last_delivery_at"], a["answered_at"]))
                a["new"] = False
            else:
                self.c.execute(
                    "UPDATE jobs_attempts SET deliveries = ?, nothing_ran = ?, read_only = ?, dispositions = ?, "
                    "first_delivery_at = ?, last_delivery_at = ?, answered_at = ? WHERE seq = ?",
                    (a["deliveries"], int(a["nothing_ran"]), int(a["read_only"]), canon(a["dispositions"]),
                     a["first_delivery_at"], a["last_delivery_at"], a["answered_at"], a["seq"]))
        for ctl in j.controls:
            answered = None if ctl["device_answered"] is None else canon(ctl["device_answered"])
            if ctl["new"]:
                self.c.execute(
                    "INSERT INTO jobs_controls (seq, job_seq, attempt_seq, device, op, request_seq, job_number, "
                    "target_job_number, bytes, deliveries, delivered_at, transport_accepted, device_answered) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (ctl["seq"], j.seq, ctl["attempt_seq"], j.device, ctl["op"], ctl["request_seq"],
                     ctl["job_number"], ctl["target_job_number"], ctl["bytes"], ctl["deliveries"],
                     ctl["delivered_at"], ctl["transport_accepted"], answered))
                ctl["new"] = False
            else:
                self.c.execute("UPDATE jobs_controls SET transport_accepted = ?, device_answered = ? WHERE seq = ?",
                               (ctl["transport_accepted"], answered, ctl["seq"]))
        for e in j.events:
            if e["new"]:
                self.c.execute("INSERT INTO jobs_events (job_seq, at, status, state, data) VALUES (?, ?, ?, ?, ?)",
                               (j.seq, e["at"], e["status"], e["state"], e["data"]))
                e["new"] = False

    def flush(self) -> None:
        for j in self.cache.values():
            self._write(j)

    def commit(self) -> None:
        for seq, j in self.cache.items():
            if self._snap(j) != self.before.get(seq):
                j.updated_at = self.now  # updated_at moves when anything in the creator's view moves
        self.flush()
        for seq in sorted(self.opened):  # a job that ended in this operation loses its write-only values with it
            if self.cache[seq].state in TERMINAL:
                scrub.scrub_job(self.c, seq)

    # -- counters, numbers, authority -------------------------------------------------------------------------------

    def next_id(self, name: str) -> int:
        return _bump(self.c, name)

    def next_number(self, device: str) -> int:
        row = self.c.execute("SELECT last FROM jobs_device_numbers WHERE device = ?", (device,)).fetchone()
        n = (row[0] if row else 0) + 1
        self.c.execute("INSERT INTO jobs_device_numbers (device, last) VALUES (?, ?) "
                       "ON CONFLICT (device) DO UPDATE SET last = excluded.last", (device, n))
        return n

    def raise_number(self, device: str, mark: int) -> None:
        """The device has seen ``mark``: the next job number is above it."""
        self.c.execute("INSERT INTO jobs_device_numbers (device, last) VALUES (?, ?) "
                       "ON CONFLICT (device) DO UPDATE SET last = max(last, excluded.last)", (device, mark))

    def authority_ok(self, j: _Job) -> bool:
        return self.s.authority.role(j.device) is not None and bool(self.s.authority.allowed(j.caller, j.device))

    def ignore(self) -> dict:
        self.next_id("ignored")
        return {"outcome": "ignored"}

    # -- state ------------------------------------------------------------------------------------------------------

    def set_state(self, j: _Job, to: str, reason: str | None = None, device_status: str | None = None) -> None:
        if to not in TRANSITIONS.get(j.state, ()):
            raise RuntimeError(f"{j.id}: {j.state} to {to} is not a transition")
        self.log_state(j, to, reason)
        j.state = to
        if to in TERMINAL:
            j.outcome_reason, j.outcome_status, j.outcome_at = reason, device_status, self.now
            j.claimed_by = j.lease_until = j.lease_boot = None

    def log_state(self, j: _Job, to: str, reason: str | None = None) -> None:
        """One line per state a job enters, once the change is committed: ids and the store's own words, never the
        command (it may carry a write-only argument)."""
        fields = {"job": j.id, "device": j.device, "state": to, "reason": reason}
        after_commit(self.c, lambda: LOG.info("job %s is %s", fields["job"], to, extra=fields))

    def has_lease(self, j: _Job, worker: str) -> bool:
        return (j.claimed_by == worker and j.lease_boot == self.s.boot and j.lease_until is not None
                and j.lease_until > self.now)

    def sweep(self) -> None:
        """Section 7: a job never delivered ends at ``expires_at`` (``expired``, or ``refused`` when only a new attempt
        was awaited); a delivered job that nothing settled ends ``unknown`` at the abandon deadline, counted from the
        signing of its current attempt. Never ``failed``. With routes, the route sweep runs first."""
        if self.rt is not None:
            self.rt.sweep()
        seqs = [r[0] for r in self.c.execute(
            "SELECT seq FROM jobs_jobs WHERE state IN ('accepted', 'dispatched', 'running') ORDER BY seq")]
        for seq in sorted(set(seqs) | {s for s, j in self.cache.items() if j.state not in TERMINAL}):
            j = self.load(seq)
            if j is None or j.state in TERMINAL:
                continue
            cur = j.attempts[-1] if j.attempts else None
            undelivered = j.need_attempt or cur is None or cur["deliveries"] == 0 or _sent(cur) == 0
            if undelivered and self.now >= j.expires_at:
                if j.state == "accepted":
                    self.set_state(j, "expired", "expiry")
                else:
                    answered = cur["dispositions"]["device_answered"] if cur else None
                    self.set_state(j, "refused", "nothing_ran", answered["status"] if answered else None)
            elif not undelivered and self.now >= cur["signed_at"] + self.cfg.abandon_s:
                if self.nothing_left(cur):
                    self.set_state(j, "refused", "nothing_ran", "busy")
                else:
                    self.set_state(j, "unknown", "abandon_deadline")

    # -- attempts and controls --------------------------------------------------------------------------------------

    def make_attempt(self, j: _Job) -> dict:
        seq, req = self.next_id("att"), self.next_id("req")
        number = self.next_number(j.device)
        rid = f"rq-{req}"
        disp = dispatch.new_dispositions()
        disp["signed"] = iso(self.now)
        a = {"seq": seq, "request_seq": req, "job_number": number,
             "bytes": self.s.signer.sign(j.device, rid, number, j.command), "deliveries": 0, "nothing_ran": False,
             "read_only": False, "dispositions": disp, "signed_at": self.now, "first_delivery_at": None,
             "last_delivery_at": None, "answered_at": None, "untransmitted": 0, "new": True}
        j.attempts.append(a)
        j.need_attempt = False
        if self.rt is not None:  # the same request, with its own dispatch facts and deliveries
            self.rt.declare(req, j.device, j.command, number, via=j.via, owner="attempt", job_seq=j.seq,
                            bytes_=a["bytes"])
        return a

    def emit(self, j: _Job, target: str, kind: str, op: str, request_seq: int, job_number: int | None, data: str,
             delivery: int) -> None:
        h = {"job": j.id, "target": target, "kind": kind, "op": op, "job_number": job_number,
             "request_id": f"rq-{request_seq}", "bytes": data, "delivery": delivery}
        if self.rt is not None:  # the route this handover goes out on
            routed = self.rt.out.pop()
            assert routed["request_id"] == h["request_id"] and routed["bytes"] == data
            h["route"], h["route_delivery"] = routed["route"], routed["delivery"]
            if "relay" in routed:
                h["relay"] = routed["relay"]
        self.out.append(h)

    def route(self, j: _Job, request_seq: int) -> dict | None:
        """With routes: one delivery of the stored request over the first eligible route, or why none went out."""
        if self.rt is None:
            return None
        r = self.rt.deliver(self.rt.request(request_seq), job=j.id)
        if r["outcome"] == "sent":
            return None
        if r["outcome"] == "refused":
            return {"outcome": "route_refused", "reason": r["reason"]}
        return r

    def send_attempt(self, j: _Job, a: dict, over: str | None = None) -> dict | None:
        """Hand the attempt's stored bytes to a transport: never new ones. With routes, None when it went out, else
        why the route rules held it back (nothing is counted then)."""
        held = self.route(j, a["request_seq"])
        if held is not None:
            return held
        a["deliveries"] += 1
        if a["first_delivery_at"] is None:
            a["first_delivery_at"] = self.now
        a["last_delivery_at"] = self.now
        self.emit(j, f"att_{a['seq']}", "attempt", j.command["op"], a["request_seq"], a["job_number"], a["bytes"],
                  a["deliveries"])
        if j.state == "accepted":
            self.set_state(j, "dispatched")
        if over is not None:
            self.flush()
            self.c.execute("INSERT INTO jobs_handovers (attempt_seq, delivery, transport) VALUES (?, ?, ?)",
                           (a["seq"], a["deliveries"], over))
        return None

    def send_control(self, j: _Job, a: dict, op: str) -> dict:
        """A ``job.get`` or ``message.get`` is a plain read with no job number; a ``job.cancel`` is a signed request
        and takes the device's next one."""
        args = {"message": f"msg_{a['job_number']}"} if op == "message.get" else {"target_job_number": a["job_number"]}
        command = {"op": op, "args": args}
        if dispatch.validate_command(command, self.s.authority.role(j.device), "backend") is not None:
            raise RuntimeError(f"{j.id}: {op} is not a catalogue command for this device")
        via = j.via if relayable(op) else None
        if self.rt is not None:  # nothing is signed for a control no route can carry now
            route, _, refusal = self.rt.choose({"request_seq": 0, "device": j.device, "command": command, "via": via})
            if refusal is not None:
                return {"outcome": "route_refused", "reason": refusal}
            if route is None:
                return {"outcome": "waiting", "reason": "no_route"}
        seq, req = self.next_id("ctl"), self.next_id("req")
        number = self.next_number(j.device) if op == "job.cancel" else None
        ctl = {"seq": seq, "op": op, "request_seq": req, "job_number": number, "target_job_number": a["job_number"],
               "attempt_seq": a["seq"], "bytes": self.s.signer.sign(j.device, f"rq-{req}", number, command),
               "deliveries": 1, "delivered_at": self.now, "transport_accepted": None, "device_answered": None,
               "new": True}
        j.controls.append(ctl)
        if self.rt is not None:
            self.rt.declare(req, j.device, command, number if number is not None else a["job_number"], via=via,
                            owner="control", job_seq=j.seq, bytes_=ctl["bytes"])
            held = self.route(j, req)
            if held is not None:
                raise RuntimeError(f"{j.id}: the route of {op} went away inside one transaction")
        self.emit(j, f"ctl_{seq}", "control", op, req, number, ctl["bytes"], 1)
        return {"outcome": "sent", "control": f"ctl_{seq}", "op": op}

    def other_open(self, j: _Job) -> bool:
        """Another request to the same device is open: another of its jobs is dispatched or running."""
        self.flush()
        row = self.c.execute("SELECT 1 FROM jobs_jobs WHERE device = ? AND seq != ? "
                             "AND state IN ('dispatched', 'running') LIMIT 1", (j.device, j.seq)).fetchone()
        return row is not None

    # -- steps ------------------------------------------------------------------------------------------------------

    def create(self, caller: str, body: object, key: str | None) -> dict:
        if not isinstance(body, dict) or not isinstance(caller, str):
            return error("invalid")
        ttl = body.get("ttl_s", self.cfg.ttl_s)
        normal = canon({**body, "ttl_s": ttl})
        if key is not None:
            if not isinstance(key, str) or not 1 <= len(key) <= 128:
                return error("invalid")
            prior = self.c.execute("SELECT seq, request_body FROM jobs_jobs WHERE caller = ? AND idempotency_key = ?",
                                   (caller, key)).fetchone()
            if prior is not None:  # a key already used is answered before anything else
                return {"outcome": "replayed", "job_id": f"job_{prior[0]}"} if prior[1] == normal else error("conflict")
        device, command = body.get("device"), body.get("command")
        via = body.get("via")
        keys = _BODY_KEYS | {"via"} if self.rt is not None else _BODY_KEYS
        if "via" in body and not (isinstance(via, str) and _NAME.fullmatch(via)):
            return error("invalid")
        if (not set(body) <= keys or not isinstance(device, str) or not _NAME.fullmatch(device)
                or not isinstance(command, dict) or set(command) != {"op", "args"}
                or not isinstance(command["op"], str) or not _OP.fullmatch(command["op"])
                or not isinstance(command["args"], dict)
                or not _is_int(ttl) or not 1 <= ttl <= self.cfg.ttl_max_s):
            return error("invalid")
        role = self.s.authority.role(device)
        if role is None or not self.s.authority.allowed(caller, device):
            return error("not_found")  # authority first, the same answer as any other id
        reason = dispatch.validate_command(command, role, "caller")
        if reason is not None:
            return {**error("invalid"), "_reason": reason}
        if via is not None and not relayable(command["op"]):
            return {**error("invalid"), "_reason": "not_relayable"}  # section 7.3: before anything is signed
        seq = self.next_id("job")
        self.c.execute(
            "INSERT INTO jobs_jobs (seq, caller, device, command, idempotency_key, request_body, state, created_at, "
            "updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'accepted', ?, ?, ?)",
            (seq, caller, device, canon(command), key, normal, self.now, self.now, self.now + ttl))
        if via is not None:
            self.c.execute("INSERT INTO jobs_job_gateways (job_seq, via) VALUES (?, ?)", (seq, via))
        self.log_state(self.load(seq), "accepted")
        return {"outcome": "created", "job_id": f"job_{seq}"}

    def create_backend(self, device: str, request_for: Callable[[str], str], ttl_s: int | None) -> dict:
        ttl = self.cfg.ttl_s if ttl_s is None else ttl_s
        if not _is_int(ttl) or not 1 <= ttl <= self.cfg.ttl_max_s or not callable(request_for):
            return error("invalid")
        role = self.s.authority.role(device) if isinstance(device, str) else None
        if role is None or not self.s.authority.allowed(BACKEND, device):
            return error("not_found")
        # The request id the store will give, read before anything is counted: a refusal consumes no id.
        rid = f"rq-{self.c.execute('SELECT value FROM jobs_counters WHERE name = ?', ('req',)).fetchone()[0] + 1}"
        text = request_for(rid)
        command, reason = _unsigned_command(text, rid)
        if command is None or (reason := dispatch.validate_command(command, role, "backend")) is not None:
            return {**error("invalid"), "_reason": reason}
        seq, att, req = self.next_id("job"), self.next_id("att"), self.next_id("req")
        assert rid == f"rq-{req}"
        body = canon({"device": device, "command": command, "ttl_s": ttl})
        self.c.execute(
            "INSERT INTO jobs_jobs (seq, caller, device, command, idempotency_key, request_body, state, created_at, "
            "updated_at, expires_at, need_attempt) VALUES (?, ?, ?, ?, NULL, ?, 'accepted', ?, ?, ?, 0)",
            (seq, BACKEND, device, canon(command), body, self.now, self.now, self.now + ttl))
        j = self.load(seq)
        disp = dispatch.new_dispositions()
        disp["signed"] = iso(self.now)  # the request was signed by the authority key before it came here
        j.attempts.append({
            "seq": att, "request_seq": req, "job_number": None, "bytes": text, "deliveries": 0, "nothing_ran": False,
            "read_only": False, "dispositions": disp, "signed_at": self.now, "first_delivery_at": None,
            "last_delivery_at": None, "answered_at": None, "untransmitted": 0, "new": True})
        self.flush()  # the job row and its attempt exist before the request that names them
        if self.rt is not None:
            self.rt.declare(req, device, command, None, owner="attempt", job_seq=seq, bytes_=text)
        return {"outcome": "created", "job_id": f"job_{seq}"}

    def read(self, caller: str, job_id: str) -> dict:
        j = self.find(job_id)
        if j is None or j.caller != caller:
            return error("not_found")
        return {"outcome": "read", "job_id": j.id, "_view": view(j)}

    def list(self, caller: str) -> dict:
        seqs = [r[0] for r in self.c.execute("SELECT seq FROM jobs_jobs WHERE caller = ? ORDER BY seq", (caller,))]
        return {"outcome": "listed", "job_ids": [f"job_{s}" for s in seqs]}

    def claim(self, worker: str, job_id: str) -> dict:
        """The lease: one deliverer at a time. A lease from an earlier boot is void."""
        j = self.find(job_id)
        if j is None:
            return {"outcome": "unknown_job"}
        if j.state in TERMINAL:
            return {"outcome": "not_claimable"}
        if j.claimed_by is not None and j.claimed_by != worker and j.lease_boot == self.s.boot \
                and j.lease_until is not None and j.lease_until > self.now:
            return {"outcome": "held"}
        j.claimed_by, j.lease_until, j.lease_boot = worker, self.now + self.cfg.lease_s, self.s.boot
        return {"outcome": "claimed"}

    def sign(self, worker: str, job_id: str) -> dict:
        """Section 5: the signed bytes are stored with the attempt before anything is delivered."""
        j = self.find(job_id)
        if j is None:
            return {"outcome": "unknown_job"}
        if j.state in TERMINAL:
            return {"outcome": "terminal"}
        if not self.has_lease(j, worker):
            return {"outcome": "not_leased"}
        if not j.need_attempt:
            return {"outcome": "already_signed"}
        if not self.authority_ok(j):
            self.set_state(j, "refused", "authority")
            return {"outcome": "refused"}
        return {"outcome": "signed", "attempt": f"att_{self.make_attempt(j)['seq']}"}

    def deliver(self, worker: str, job_id: str, over: str | None = None) -> dict:
        j = self.find(job_id)
        if j is None:
            return {"outcome": "unknown_job"}
        if j.state in TERMINAL:
            return {"outcome": "terminal"}
        if not self.has_lease(j, worker):
            return {"outcome": "not_leased"}
        if j.halted:
            return {"outcome": "halted"}
        first = j.need_attempt or _sent(j.attempts[-1]) == 0
        # Section 8: the authority check comes before every delivery, the first and each repeat, and a new signing.
        if not self.authority_ok(j):
            if first:
                self.set_state(j, "refused", "authority")
                return {"outcome": "refused"}
            j.halted = True  # and it stays halted, even if the authority returns
            return {"outcome": "halted"}
        if first:
            if over == relay.RELAY and self.rt is not None:  # nothing is numbered or signed that no gateway can carry now
                req = 0 if j.need_attempt else j.attempts[-1]["request_seq"]
                if self.rt.choose({"request_seq": req, "device": j.device, "command": j.command, "via": j.via})[0] is None:
                    return {"outcome": "waiting", "reason": "no_route"}
            a = self.make_attempt(j) if j.need_attempt else j.attempts[-1]
            held = self.send_attempt(j, a, over)
            if held is not None:
                return held
            return {"outcome": "delivered", "attempt": f"att_{a['seq']}", "delivery": a["deliveries"]}
        cur = j.attempts[-1]
        answer = cur["dispositions"]["device_answered"]
        # Section 8: a cancel goes out only once the device has acknowledged the job, while its latest state can still
        # be cancelled, and while no other request to the device is open. It goes ahead of any re-delivery.
        if (j.cancel_requested_at is not None and not any(c["op"] == "job.cancel" for c in j.controls)
                and answer is not None and answer["status"] == "ok"
                and dispatch.cancellable(j.command["op"], answer["state"]) and not self.other_open(j)):
            return self.send_control(j, cur, "job.cancel")
        # Section 7: the first status read after 900 s of quiet, later ones at most every 300 s; quiet runs from the
        # latest answer, or from the first delivery when there is none.
        reads = [c for c in j.controls if c["op"] != "job.cancel"]
        quiet_since = max(cur["first_delivery_at"], cur["answered_at"] or 0)
        due = (self.now - quiet_since >= self.cfg.read_first_s
               and all(self.now - c["delivered_at"] >= self.cfg.read_every_s for c in reads))
        if cur["job_number"] is not None and (j.read_wanted or due):  # a request with no job number has no status read
            r = self.send_control(j, cur, dispatch.status_read(j.command["op"]))
            if r["outcome"] == "sent":
                j.read_wanted = False
            return r
        # A transport retry of the identical bytes: only while no answer opened the job or may mean it ran.
        if j.state == "dispatched" and not cur["read_only"] \
                and self.now - cur["last_delivery_at"] >= self.cfg.redeliver_s \
                and (self.cfg.redeliver_unanswered or _asked_again(cur)):
            pin, _ = self.handed(cur)
            if over is not None and pin != over:
                return {"outcome": "pinned", "transport": pin}
            held = self.send_attempt(j, cur, over)
            if held is not None:
                return held
            return {"outcome": "redelivered", "attempt": f"att_{cur['seq']}", "delivery": cur["deliveries"]}
        later = j.state == "dispatched" and not cur["read_only"] \
            and (self.cfg.redeliver_unanswered or _asked_again(cur))
        return {"outcome": "too_soon" if later else "idle"}

    def handed(self, a: dict) -> tuple[str | None, set[int]]:
        """(the transport the request first went out on, None before that; the deliveries refused unsent)."""
        unsent = {d for (d,) in self.c.execute("SELECT delivery FROM jobs_untransmitted WHERE attempt_seq = ?",
                                               (a["seq"],))}
        if _sent(a) == 0:
            return None, unsent
        row = self.c.execute("SELECT transport FROM jobs_handovers h WHERE attempt_seq = ? AND NOT EXISTS (SELECT 1 FROM "
                             "jobs_untransmitted u WHERE u.attempt_seq = h.attempt_seq AND u.delivery = h.delivery) "
                             "ORDER BY delivery LIMIT 1", (a["seq"],)).fetchone()
        return ("broker" if row is None else row[0]), unsent  # no row: sent before holds carried jobs

    def nothing_left(self, a: dict) -> bool:
        """Every delivery that went out was answered ``busy``, and any other was refused before it was sent: nothing of
        the attempt can have run. Without the route table (no ``Reach`` port) only one delivery can be matched to its
        answer, so more than one that went out leaves the end unknown."""
        if not _asked_again(a):
            return False
        if self.rt is None:
            return _sent(a) == 1 and self.c.execute("SELECT 1 FROM jobs_controls WHERE attempt_seq = ?",
                                                    (a["seq"],)).fetchone() is None
        _, unsent = self.handed(a)
        return all(n in unsent or d["settled"] == "device_answered"
                   for n, d in enumerate(self.rt.deliveries(a["request_seq"]), 1))

    def transport_ack(self, job_id: str, target: str) -> dict:
        j = self.find(job_id)
        if j is not None:
            for a in j.attempts:
                if f"att_{a['seq']}" == target and a["deliveries"] > 0:
                    if a["dispositions"]["transport_accepted"] is None:
                        a["dispositions"]["transport_accepted"] = iso(self.now)
                    self.route_accepted(a["request_seq"])
                    return {"outcome": "recorded"}
            for c in j.controls:
                if f"ctl_{c['seq']}" == target:
                    if c["transport_accepted"] is None:
                        c["transport_accepted"] = iso(self.now)
                    self.route_accepted(c["request_seq"])
                    return {"outcome": "recorded"}
        return {"outcome": "unknown_target"}

    def handover_refused(self, job_id: str, target: str, delivery: object) -> dict:
        j = self.find(job_id)
        a = None if j is None or not j.attempts else j.attempts[-1]
        if (a is None or j.state in TERMINAL or target != f"att_{a['seq']}" or not _is_int(delivery)
                or delivery != a["deliveries"] or delivery < 1):
            return {"outcome": "unknown_target"}  # only the current attempt's latest handover
        if self.c.execute("SELECT 1 FROM jobs_untransmitted WHERE attempt_seq = ? AND delivery = ?",
                          (a["seq"], delivery)).fetchone() is not None:
            return {"outcome": "settled", "attempt": target, "delivery": delivery}
        ds = [] if self.rt is None else self.rt.deliveries(a["request_seq"])
        d = ds[-1] if ds else None
        if self.rt is not None and d is None:
            return {"outcome": "unknown_target"}
        # Send safety: once a transport took this handover's bytes or a device answered it, it is never undone. An
        # earlier handover that went out says nothing about this one, which only its own delivery's facts can tell.
        if (a["dispositions"]["transport_accepted"] is not None or a["answered_at"] is not None) if d is None \
                else (d["transport_accepted"] is not None or d["settled"] not in (None, "ineligible")):
            return {"outcome": "transmitted"}
        if d is not None and d["settled"] is None:
            self.rt.settle(d, "ineligible")  # section 7.6: its route went before a transport took it; nothing was sent
        self.untransmitted(j, a)
        return {"outcome": "settled", "attempt": target, "delivery": delivery}

    def untransmitted(self, j: _Job, a: dict) -> None:
        """The attempt's latest handover is known to have transmitted nothing."""
        self.flush()
        self.c.execute("INSERT INTO jobs_untransmitted (attempt_seq, delivery, at) VALUES (?, ?, ?)",
                       (a["seq"], a["deliveries"], self.now))
        a["untransmitted"] += 1
        if j.cancel_requested_at is not None and _sent(a) == 0:
            self.set_state(j, "cancelled", "caller_before_dispatch")  # asked while the handover was in flight

    def route_accepted(self, request_seq: int) -> None:
        """The broker, the hold relay or the Reader took the open ``direct`` or ``reader_bridge`` delivery."""
        if self.rt is not None:
            d = self.rt.open_delivery(request_seq)
            if d is not None and d["kind"] != "lora_relay":
                self.rt.transport_accept(d)

    def relay_answer(self, delivery_id: str, answer: object, wait_s: object, code: object) -> dict:
        """Section 7.5: kept on the delivery; ``relay_accepted`` is the transport taking the attempt or control.
        A gateway that was busy or refused transmitted nothing, so the attempt may be delivered again (section 7.6).
        Nothing else of the job moves."""
        if self.rt is None:
            return {"outcome": "unknown_delivery"}
        d = self.rt.delivery(delivery_id)
        r = self.rt.relay_answer(d, answer, wait_s, code)
        u = None if d is None else self.rt.request(d["request_seq"])
        if r["outcome"] == "recorded" and answer == "relay_accepted" and u["job_seq"] is not None:
            j = self.load(u["job_seq"])
            for a in j.attempts:
                if a["request_seq"] == u["request_seq"] and a["dispositions"]["transport_accepted"] is None:
                    a["dispositions"]["transport_accepted"] = iso(self.now)
            for c in j.controls:
                if c["request_seq"] == u["request_seq"] and c["transport_accepted"] is None:
                    c["transport_accepted"] = iso(self.now)
        elif r["outcome"] == "recorded" and answer != "relay_accepted" and u["job_seq"] is not None:
            j = self.load(u["job_seq"])
            a = j.attempts[-1]
            if a["request_seq"] == u["request_seq"] and j.state not in TERMINAL:
                self.untransmitted(j, a)
        return r

    def gateway_answer(self, r: object) -> dict | None:
        """A gateway's answer to an ``rf.request`` of ours, or None when the result is not one."""
        m = _REQ_ID.fullmatch(r["request_id"]) if isinstance(r, dict) and isinstance(r.get("request_id"), str) else None
        hit = None if m is None else relay.asked(self.c, int(m.group(1)))
        if hit is None:
            return None
        delivery, gateway, number = hit
        if not relay.correlates(gateway, int(m.group(1)), number, r):
            return self.ignore()
        said = relay.answer(r)
        if said is None:
            return self.ignore()
        if r["status"] == "refused" and said[0] == "relay_busy":  # a replay with its mark (``relay.answer``)
            self.raise_number(gateway, r["mark"])
        return self.relay_answer(f"dlv_{delivery}", *said)

    def _correlate(self, r: dict) -> tuple[_Job, dict, dict | None] | None:
        m = _REQ_ID.fullmatch(r["request_id"]) if isinstance(r.get("request_id"), str) else None
        if m is None:
            return None
        req = int(m.group(1))
        self.flush()
        row = self.c.execute("SELECT job_seq, seq, NULL FROM jobs_attempts WHERE request_seq = ? UNION ALL "
                             "SELECT job_seq, attempt_seq, seq FROM jobs_controls WHERE request_seq = ?",
                             (req, req)).fetchone()
        if row is None:
            return None
        j = self.load(row[0])
        a = next(x for x in j.attempts if x["seq"] == row[1])
        c = None if row[2] is None else next(x for x in j.controls if x["seq"] == row[2])
        if c is None:
            ok = dispatch.correlates(j.device, f"rq-{a['request_seq']}", a["job_number"], r,
                                     None if a["job_number"] is not None else j.command["op"])
        else:  # a status read names the job it reads, since it has no job number of its own
            number = c["job_number"] if c["job_number"] is not None else c["target_job_number"]
            ok = dispatch.correlates(j.device, f"rq-{c['request_seq']}", number, r)
        return (j, a, c) if ok else None

    def result(self, r: object, is_event: bool) -> dict:
        """Sections 4 and 6: correlate, then let the device's answer move the job, never backwards. With routes the
        answer also settles the request's open delivery and is kept in its dispatch facts (``routes``). The answer to
        a ``hello`` is of no job's own request (``returns``)."""
        if isinstance(r, dict) and r.get("hello") is True and not is_event:
            return returns.heard(self, r)
        if self.rt is not None:
            said = None if is_event else self.gateway_answer(r)
            if said is not None:
                return said
            hit = self._correlate(r) if isinstance(r, dict) else None
            self.rt.result(r, None if hit is None or hit[2] is not None else _sent(hit[1]))
        return self.apply(r, is_event)

    def apply(self, r: object, is_event: bool) -> dict:
        if not isinstance(r, dict):
            return self.ignore()
        hit = self._correlate(r)
        if hit is None:
            return self.ignore()
        j, a, c = hit
        kind = dispatch.classify(r, j.command, _sent(a))
        if kind is None or j.state in TERMINAL or a["nothing_ran"] or a is not j.attempts[-1]:
            return self.ignore()  # a forged, malformed or late result never changes a settled job
        if (kind == "cancelled" and j.cancel_requested_at is None) \
                or (kind in _READ_ONCE_KINDS and j.state != "dispatched"):
            return self.ignore()
        if kind == "final_success" and returns.awaited(self.c, j.seq):
            kind = "open"  # a result is not a return: only the device's hello ends a reboot so
        at = iso(self.now)
        if c is not None and c["op"] == "message.get" and kind == "unknown_state":
            # The message is not on the device: evicted, lost to a reboot or never sent. It settles nothing, and the
            # message is never delivered again (an evicted entry may already have been sent).
            c["device_answered"] = {"status": r["status"], "error": None, "state": "unknown", "outcome": None,
                                    "duty_held": False, "epoch": _epoch(r), "at": at}
            a["answered_at"] = self.now
            a["read_only"] = True
            return {"outcome": "applied"}
        dispatch.apply_result(a["dispositions"], r, at)
        if c is not None:
            c["device_answered"] = {"status": r["status"], "error": r.get("error"), "state": r.get("state"),
                                    "outcome": r.get("outcome"), "duty_held": r.get("duty_held") is True,
                                    "epoch": _epoch(r), "at": at}
        a["answered_at"] = self.now
        if is_event:
            data = r.get("data")
            data = data if isinstance(data, str) and len(data) <= 200 else None
            # After the device left the caller's reach, the event stays readable but carries no data.
            j.events.append({"at": self.now, "status": r["status"], "state": r.get("state"),
                             "data": data if self.authority_ok(j) else None, "new": True})
        final = r.get("outcome") if r.get("outcome") is not None else r.get("state")
        final = r["status"] if final is None else final  # the answer to an un-numbered op has no state
        if kind == "open":
            if j.state == "dispatched":
                self.set_state(j, "running")
                returns.acknowledged(self.c, j.seq, self.now, r.get("boot"))
        elif kind == "final_success":
            self.set_state(j, "succeeded", "device_final", final)
        elif kind == "final_failure":
            self.set_state(j, "failed", "device_final", final)
        elif kind == "failed":
            self.set_state(j, "failed", "device_final", "failed")
        elif kind == "cancelled":
            self.set_state(j, "cancelled", "device_confirmed", "cancelled")
        elif kind == "unknown_state":
            self.set_state(j, "unknown", "device_reported_unknown", "unknown")
        elif kind == "unknown_job":
            self.set_state(j, "unknown", "device_lost_job")
        elif kind in ("nothing_ran", "job_open"):
            self.set_state(j, "refused", "nothing_ran", r["status"])
        elif kind == "duplicate":
            # The job number ran, or a power cut lost its answer: never sign again; read it.
            a["read_only"] = True
            j.read_wanted = True
        elif kind == "replay":
            if a["deliveries"] == 1 and not j.replay_retried:
                # Nothing ran from it: one new attempt, numbered above the device's mark, signed and delivered by the
                # next delivery.
                a["nothing_ran"] = True
                j.replay_retried = True
                j.need_attempt = True
                self.raise_number(j.device, r["mark"])
            else:
                a["read_only"] = True
                j.read_wanted = True
        # busy: the attempt is kept; the next delivery on the re-delivery cadence repeats the identical bytes.
        return {"outcome": "applied"}

    def cancel(self, caller: str, job_id: str) -> dict:
        j = self.find(job_id)
        if j is None or j.caller != caller:
            return error("not_found")
        if j.state in TERMINAL or j.cancel_requested_at is not None:
            return error("conflict")
        if j.state == "accepted" or j.need_attempt:
            self.set_state(j, "cancelled", "caller_before_dispatch")
            return {"outcome": "cancelled"}
        if _sent(j.attempts[-1]) == 0:  # every handover was refused before anything was transmitted
            self.set_state(j, "cancelled", "caller_before_dispatch")
            return {"outcome": "cancelled"}
        j.cancel_requested_at = self.now  # recorded; the job moves only when the device reports
        return {"outcome": "cancel_requested"}

    def end_waiting(self, device: str) -> dict:
        ended = []
        for (seq,) in self.c.execute("SELECT seq FROM jobs_jobs WHERE device = ? AND state IN ('accepted', "
                                     "'dispatched', 'running') ORDER BY seq", (device,)).fetchall():
            j = self.load(seq)
            if j is None or j.state in TERMINAL:
                continue
            cur = j.attempts[-1] if j.attempts else None
            if j.need_attempt or cur is None or _sent(cur) == 0:
                self.set_state(j, "refused", "nothing_ran")
                ended.append(j.id)
        return {"outcome": "ended", "jobs": ended}


def _unsigned_command(text: object, request_id: str) -> tuple[dict | None, str | None]:
    """The command of an un-numbered request's text, or why it is not one: exactly ``v`` 1, the request id the store
    chose, an op the catalogue delivers as one plain request, and its args, in that order."""
    try:
        doc = json.loads(text) if isinstance(text, str) else None
    except ValueError:
        doc = None
    if not isinstance(doc, dict) or list(doc) != ["v", "id", "op", "args"] or doc["v"] != 1 or doc["id"] != request_id:
        return None, "not_a_request"
    if not dispatch.un_numbered(doc["op"]) or not isinstance(doc["args"], dict):
        return None, "not_an_unsigned_op"
    return {"op": doc["op"], "args": doc["args"]}, None


def _epoch(r: dict) -> int | None:
    e = r.get("epoch")
    return e if _is_int(e) and e >= 0 else None
