"""The device's return after a reboot (contracts/device-management/v1, ``dm-reboot``). Internal to the jobs module.

A reboot job that a manager applied (``dm``) is registered here (``expect``) and ends ``succeeded`` in one way only: a
``hello`` the device signed, asked for after its acknowledgement, whose boot counter is higher than the one it had when
it acknowledged. No other answer of the device ends the job so: its acknowledgement, and any result after it, leaves the
job ``running``. A job never seen to return ends ``unknown`` at the abandon deadline, as any other.

**The boot counter.** A device counts it up at each start, and signs it in every result (``usig_boot``, the ``epoch`` of
its ``hello``). The acknowledgement carries the counter of the very start that ran the request, so that one is the job's
baseline. An acknowledgement that names none leaves a job that nothing can prove, and no ``hello`` is asked for it.

**The hello.** No device sends one by itself over a broker, and a connector agent's ``iface_hello`` is not signed, so it
proves nothing. The core asks: a plain signed ``hello`` request (no job number: it changes nothing), ``hello_first_s``
after the acknowledgement and then every ``hello_every_s`` while the job runs, over whichever transport reaches the
device then. Each is a new request with an id of its own, never a repeat of an earlier one. The answer counts only when
it names a request asked for this job and is signed by its device. One with no higher counter is a reconnect: it is
counted (``jobs_reboots.no_evidence``) and changes nothing.

The caller's right on the device is asked again before every request, as before every delivery.
"""
from __future__ import annotations

import re
import sqlite3

from .signer import SignerRefused

HELLO = {"op": "hello", "args": {}}
_REQ_ID = re.compile(r"rq-([1-9][0-9]{0,17})")


def is_boot(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def expect(c: sqlite3.Connection, job_seq: int) -> None:
    """The job ends ``succeeded`` only by its device's return."""
    c.execute("INSERT INTO jobs_reboots (job_seq) VALUES (?)", (job_seq,))


def awaited(c: sqlite3.Connection, job_seq: int) -> bool:
    return c.execute("SELECT 1 FROM jobs_reboots WHERE job_seq = ?", (job_seq,)).fetchone() is not None


def acknowledged(c: sqlite3.Connection, job_seq: int, now: int, boot: object) -> None:
    """The device took the request, in the start ``boot`` counts."""
    c.execute("UPDATE jobs_reboots SET acked_at = ?, boot_before = ? WHERE job_seq = ?",
              (now, boot if is_boot(boot) else None, job_seq))


def due(c: sqlite3.Connection, now: int, first_s: int, every_s: int) -> list[tuple[str, str]]:
    """(job id, device) of every reboot whose device is to be asked for its hello now."""
    return [(f"job_{seq}", device) for seq, device in c.execute(
        "SELECT j.seq, j.device FROM jobs_reboots b JOIN jobs_jobs j ON j.seq = b.job_seq "
        "WHERE j.state = 'running' AND j.redelivery_halted = 0 AND b.boot_before IS NOT NULL AND ? >= b.acked_at + ? "
        "AND (b.asked_at IS NULL OR ? >= b.asked_at + ?) ORDER BY j.seq", (now, first_s, now, every_s))]


def ask(tx, job_id: str) -> dict:
    """One new signed ``hello`` request for a running reboot, for the caller to hand to a transport (``handover``)."""
    j = tx.find(job_id)
    if j is None or j.state != "running" or j.halted or not awaited(tx.c, j.seq):
        return {"outcome": "idle"}
    if not tx.authority_ok(j):
        j.halted = True
        return {"outcome": "halted"}
    tx.c.execute("UPDATE jobs_reboots SET asked_at = ? WHERE job_seq = ?", (tx.now, j.seq))
    req = tx.next_id("req")
    try:
        data = tx.s.signer.sign(j.device, f"rq-{req}", None, HELLO)
    except SignerRefused as e:
        return {"outcome": "not_signed", "reason": e.reason}
    tx.c.execute("INSERT INTO jobs_hellos (request_seq, job_seq, asked_at) VALUES (?, ?, ?)", (req, j.seq, tx.now))
    return {"outcome": "asked", "handover": {
        "job": j.id, "target": f"hello_{req}", "kind": "hello", "op": "hello", "job_number": None,
        "request_id": f"rq-{req}", "bytes": data, "delivery": 1, "route": {"kind": "direct"}}}


def heard(tx, r: dict) -> dict:
    """The device's signed answer to a ``hello`` request."""
    m = _REQ_ID.fullmatch(r["request_id"]) if isinstance(r.get("request_id"), str) else None
    row = None if m is None else tx.c.execute(
        "SELECT h.job_seq, b.boot_before FROM jobs_hellos h JOIN jobs_reboots b ON b.job_seq = h.job_seq "
        "WHERE h.request_seq = ?", (int(m.group(1)),)).fetchone()
    j = None if row is None else tx.load(row[0])
    if j is None or r.get("signed_by") != j.device or j.state != "running":
        return tx.ignore()
    boot = r.get("boot")
    if not is_boot(boot) or boot <= row[1]:
        tx.c.execute("UPDATE jobs_reboots SET no_evidence = no_evidence + 1 WHERE job_seq = ?", (j.seq,))
        return tx.ignore()
    tx.c.execute("UPDATE jobs_reboots SET boot_after = ? WHERE job_seq = ?", (boot, j.seq))
    tx.set_state(j, "succeeded", "device_final", "hello")
    return {"outcome": "returned", "job_id": j.id, "device": j.device}
