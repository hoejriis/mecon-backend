"""What starts the delivery of the Deployment's authority set to the devices behind it (contracts/device-dispatch/v1,
section 1.1). Internal to the jobs module; the broker worker runs it when ``[deployment] deliver_updates`` is on.

What a device holds is only what it said: its record (``devices.api.authority_record``), written from its enrolment's
read-back and from its answers. For each active enrolled device a broker can reach now, and with no open job of the two
ops, a round makes at most one job:

- ``deployment.get`` for a device with no record, or whose last job of either op ended after its record was taken. So an
  update that ended ``unknown`` is settled by a read: the job stays ``unknown``, and the record then says what the device
  holds. Never a guess, and never a second update before the read.
- ``deployment.authority_update`` for a device whose record is of this Deployment and behind the held set, with the
  rotation statements from its epoch on.
- Nothing for a device at the held revision or above it.

A device the Backend cannot help (it holds no record or a corrupt one, it belongs to another Deployment, or it needs the
cable) is held back: the reason is logged once per change, and it is read again a day after its record.

Only the set this core signs under is delivered: after a rotation or a revocation by the operator's command, the
manager's requests still name the older revision until the core restarts with the new one, so nothing starts before.

A job that did not help is not repeated at once: the next read after a failed one, and the next update of the same set,
wait an hour, then twice as long each time, at most a day. A job that expired unsent counts for nothing.
"""
from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass

from ..devices import api as devices_api
from ..federation import api as federation_api
from .device_ports import BACKEND
from .dispatch import RECORD_OP, UPDATE_OP
from .store import TERMINAL, JobStore

LOG = logging.getLogger("mecon_core.jobs.authority_delivery")
EVERY_S = 30          # how often the worker looks
PER_ROUND = 5         # jobs made in one round, so that a first start does not reach every device at once
WAIT_FIRST_S = 3600
WAIT_MAX_S = 86400
REREAD_S = 86400      # a device held back is read again this long after its record
_LOOK_BACK = 50       # the latest jobs of a device a decision looks at


@dataclass(frozen=True)
class Next:
    """What to do for a device now: the op to send, or None; ``why`` it is held back, when it is."""
    op: str | None
    why: str | None = None
    statements: tuple = ()


NOTHING = Next(None)


def wait_s(failed: int) -> int:
    """How long after the last of ``failed`` jobs that did not help the next may start."""
    return 0 if failed == 0 else min(WAIT_FIRST_S * 2 ** min(failed - 1, 10), WAIT_MAX_S)


def _jobs(c: sqlite3.Connection, device: str) -> list[dict]:
    """The Backend's latest jobs of the two ops to the device, newest first; ``revision`` is an update's set."""
    out = []
    for state, command, ended in c.execute(
            "SELECT state, command, COALESCE(outcome_at, updated_at) FROM jobs_jobs WHERE caller = ? AND device = ? "
            "AND json_extract(command, '$.op') IN (?, ?) ORDER BY seq DESC LIMIT ?",
            (BACKEND, device, RECORD_OP, UPDATE_OP, _LOOK_BACK)):
        cmd = json.loads(command)
        revision = json.loads(cmd["args"]["authority_set"])["authority_revision"] if cmd["op"] == UPDATE_OP else None
        out.append({"op": cmd["op"], "state": state, "ended": ended, "revision": revision})
    return out


def _failed_reads(jobs: list[dict]) -> list[dict]:
    """The reads that failed since the last one that succeeded, newest first."""
    out = []
    for j in jobs:
        if j["op"] == RECORD_OP:
            if j["state"] == "succeeded":
                break
            out.append(j)
    return out


def _unless_waiting(do: Next, failed: list[dict], now: int) -> Next:
    return Next(None, do.why) if failed and now - failed[0]["ended"] < wait_s(len(failed)) else do


def decide(c: sqlite3.Connection, held: federation_api.HeldSet, device: str, now: int) -> Next:
    """What the device needs now, from its record and its jobs so far."""
    jobs = _jobs(c, device)
    if any(j["state"] not in TERMINAL for j in jobs):
        return NOTHING
    jobs = [j for j in jobs if j["state"] not in ("expired", "cancelled")]
    record = devices_api.authority_record(c, device)
    if record is None or (jobs and jobs[0]["ended"] > record["seen_at"]):
        return _unless_waiting(Next(RECORD_OP), _failed_reads(jobs), now)
    why, statements = None, ()
    if record["state"] != "provisioned":
        why = f"the device's Deployment record is {record['state']}"
    elif record["deployment_id"] != held.firmware_deployment_id:
        why = "foreign_deployment"
    elif record["authority_revision"] >= held.authority_revision:
        return NOTHING
    else:
        try:
            statements = tuple(federation_api.statements_from(c, record["authority_epoch"]))
        except federation_api.AuthorityRefused as e:
            why = e.code
    if why is not None:
        return Next(RECORD_OP if now - record["seen_at"] >= REREAD_S else None, why)
    updates = [j for j in jobs if j["op"] == UPDATE_OP and j["revision"] == held.authority_revision]
    return _unless_waiting(Next(UPDATE_OP, statements=statements), updates, now)


def record_request(request_id: str) -> str:
    return json.dumps({"v": 1, "id": request_id, "op": RECORD_OP, "args": {}}, separators=(",", ":"))


class AuthorityDelivery:
    """The round over every device. ``revision`` is the authority-set revision this core's manager signs under."""

    def __init__(self, revision: int, *, log: logging.Logger = LOG) -> None:
        self.revision, self.log = revision, log
        self.looked_at: int | None = None
        self.held_back: dict[str, str] = {}  # device -> the reason last logged
        self.other_set: int | None = None

    def due(self, now: int) -> bool:
        if self.looked_at is not None and 0 <= now - self.looked_at < EVERY_S:
            return False
        self.looked_at = now
        return True

    def held(self, c: sqlite3.Connection) -> federation_api.HeldSet | None:
        """The held set when it is the one this core signs under; else None, logged once per set."""
        held = federation_api.held_set(c)
        if held is None or held.authority_revision == self.revision:
            return held
        if self.other_set != held.authority_revision:
            self.other_set = held.authority_revision
            self.log.warning("authority set %d is held, and this core signs under %d: it is delivered after a restart "
                             "with signer.authority_revision = %d", held.authority_revision, self.revision,
                             held.authority_revision)
        return None

    def hold_back(self, device: str, why: str) -> None:
        if self.held_back.get(device) != why:
            self.log.warning("device %s gets no authority update: %s", device, why)
        self.held_back[device] = why

    def wanting(self, store: JobStore) -> list[str]:
        """The active enrolled devices that need a job now."""
        now, held = int(store.clock()), self.held(store.conn)
        if held is None:
            return []
        out = []
        for device in sorted(devices_api.topic_ids(store.conn)):
            do = decide(store.conn, held, device, now)
            if do.why is not None:
                self.hold_back(device, do.why)
            if do.op is not None:
                out.append(device)
        return out

    def start(self, store: JobStore, device: str) -> str | None:
        """The job the device needs, decided again in this transaction; its id, or None. The store refuses a device whose
        credentials ended after the look."""
        held = self.held(store.conn)
        if held is None:
            return None
        do = decide(store.conn, held, device, int(store.clock()))
        if do.op is None:
            return None
        build = record_request if do.op == RECORD_OP else (
            lambda rid: federation_api.authority_update_request(held, rid, statements=do.statements))
        try:
            r = store.create_backend_job(device, build).response
        except federation_api.AuthorityRefused as e:  # too large for a broker: nothing was recorded
            self.hold_back(device, e.code)
            return None
        if r["outcome"] != "created":
            self.hold_back(device, f"its {do.op} job was refused")
            return None
        if do.why is None:
            self.held_back.pop(device, None)
        self.log.info("%s: %s to device %s (authority set %d)", r["job_id"], do.op, device, held.authority_revision)
        return r["job_id"]

    def round(self, on_store: Callable, reachable: Callable[[str], bool], now: int) -> list[str]:
        """One look, when due: ``on_store(op)`` runs ``op`` on the job store in one write. Returns the jobs made."""
        if not self.due(now):
            return []
        made: list[str] = []
        for device in on_store(self.wanting):
            if len(made) == PER_ROUND:
                break
            if reachable(device):
                job = on_store(lambda s, d=device: self.start(s, d))
                if job is not None:
                    made.append(job)
        return made
