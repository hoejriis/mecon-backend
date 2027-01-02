"""Write-only values leave the store when their job closes (contracts/device-management/v1, ``dm_args``).

An open job holds its write-only arguments because they are to be delivered: the job's command, its request body, the
arguments of its job row, its preview's arguments, and the signed bytes of its attempts and requests (the bytes carry the
command). Once the job is terminal nothing is delivered any more and nothing reads those values, so they are removed in
the transaction that ended the job (``JobStore``'s commit): the command, the request body, the job row's and the
preview's arguments are rewritten through ``dm_args.public_args`` (the plain arguments stay, a write-only one is gone,
a keyed one keeps its key), and signed bytes that carried them become ``REDACTED``. What a later read or replay needs
stays: the first answer of an apply (``jobs_dm_applies.body``, which never held a value), the job's state and outcome,
the attempts' numbers, deliveries and dispositions, and the plain arguments.

A preview loses its arguments once it is consumed (the job holds its own copy) or has expired. ``scrub_closed`` runs
when a store is opened and does the same for every job that is already terminal and every preview that is already
consumed or expired, so a database written before this rule is cleaned at its next start; it is idempotent.

The removal reaches the files, not only the rows: a freed byte is overwritten (``secure_delete``), and the write-ahead
log, which keeps earlier versions of a page, is emptied after the commit (``db.empty_wal_after_commit``).

Nothing else holds a value: the audit holds ids only, an apply's answer is the masked view, the log line names the
plain arguments, and a control (``job.get``, ``job.cancel``) names a job number, never an argument.
"""
from __future__ import annotations

import json
import sqlite3

from ..db import empty_wal_after_commit
from . import dm_args

REDACTED = "redacted"
TERMINAL_STATES = ("succeeded", "failed", "refused", "cancelled", "expired", "unknown")
_TERMINAL_SQL = ", ".join(f"'{s}'" for s in TERMINAL_STATES)


def _canon(v: object) -> str:
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _load(text: object) -> object:
    try:
        return json.loads(text) if isinstance(text, str) else None
    except ValueError:
        return None


def may_hold_secret(op: object) -> bool:
    """Whether the table lets an argument of this operation be write-only or keyed (so its signed bytes may carry one)."""
    table = dm_args.ARGUMENTS.get(op) if isinstance(op, str) else None
    return table is None or any(kind != dm_args.PLAIN for kind in table.values())


def ready(c: sqlite3.Connection) -> bool:
    """The schema is the one that allows a scrub (step 6 of the module's migrations)."""
    cols = {r[1] for r in c.execute("PRAGMA table_info(jobs_dm_previews)")}
    return "scrubbed" in cols


def _args_text(op: str, text: object) -> str | None:
    """The stored arguments without their write-only values, or None when there is nothing to change."""
    args = _load(text)
    if not isinstance(args, dict):
        return None
    clean = _canon(dm_args.public_args(op, args))
    return clean if clean != text else None


def scrub_preview_args(c: sqlite3.Connection, seq: int) -> None:
    row = c.execute("SELECT operation, args FROM jobs_dm_previews WHERE seq = ?", (seq,)).fetchone()
    if row is not None:
        clean = _args_text(row[0], row[1])
        if clean is not None:
            c.execute("UPDATE jobs_dm_previews SET args = ? WHERE seq = ?", (clean, seq))
            empty_wal_after_commit(c)
        c.execute("UPDATE jobs_dm_previews SET scrubbed = 1 WHERE seq = ?", (seq,))


def scrub_previews(c: sqlite3.Connection, now: int, *, everything: bool = False) -> int:
    """The arguments of every preview that is consumed or expired. ``everything`` looks at the previews already marked
    as scrubbed too (a table that now names more write-only arguments than when they were scrubbed)."""
    marked = "" if everything else "scrubbed = 0 AND "
    seqs = [r[0] for r in c.execute(
        f"SELECT seq FROM jobs_dm_previews WHERE {marked}(consumed = 1 OR expires_at <= ?) ORDER BY seq", (now,))]
    for seq in seqs:
        scrub_preview_args(c, seq)
    return len(seqs)


def scrub_job(c: sqlite3.Connection, seq: int) -> bool:
    """A device-management job's write-only values, removed from every column that holds them, when the job is
    terminal. Any other job (not terminal, or not one of the device-management operations) is left as it is."""
    row = c.execute(
        "SELECT j.state, j.command, j.request_body, d.operation, d.args, d.preview_seq FROM jobs_jobs j "
        "JOIN jobs_dm_jobs d ON d.job_seq = j.seq WHERE j.seq = ?", (seq,)).fetchone()
    if row is None or row[0] not in TERMINAL_STATES:
        return False
    _, command_text, body_text, op, args_text, preview_seq = row
    command = _load(command_text)
    secret = may_hold_secret(op) or dm_args.holds_secret(command)
    if isinstance(command, dict) and dm_args.holds_secret(command):
        c.execute("UPDATE jobs_jobs SET command = ? WHERE seq = ?", (_canon(dm_args.public_command(command)), seq))
    body = _load(body_text)
    if isinstance(body, dict) and isinstance(body.get("command"), dict) and dm_args.holds_secret(body["command"]):
        body["command"] = dm_args.public_command(body["command"])
        c.execute("UPDATE jobs_jobs SET request_body = ? WHERE seq = ?", (_canon(body), seq))
    clean = _args_text(op, args_text)
    if clean is not None:
        c.execute("UPDATE jobs_dm_jobs SET args = ? WHERE job_seq = ?", (clean, seq))
    if secret or clean is not None:
        empty_wal_after_commit(c)  # the log still holds the pages as they were
    if secret:
        c.execute("UPDATE jobs_attempts SET bytes = ? WHERE job_seq = ? AND bytes <> ?", (REDACTED, seq, REDACTED))
        for rseq, rcommand in c.execute("SELECT request_seq, command FROM jobs_requests WHERE job_seq = ?",
                                        (seq,)).fetchall():
            cmd = _load(rcommand)
            if isinstance(cmd, dict) and dm_args.holds_secret(cmd):
                c.execute("UPDATE jobs_requests SET command = ? WHERE request_seq = ?",
                          (_canon(dm_args.public_command(cmd)), rseq))
            c.execute("UPDATE jobs_requests SET bytes = ? WHERE request_seq = ? AND bytes IS NOT NULL AND bytes <> ?",
                      (REDACTED, rseq, REDACTED))
    if preview_seq is not None:
        pc = c.execute("SELECT consumed FROM jobs_dm_previews WHERE seq = ?", (preview_seq,)).fetchone()
        if pc is not None and pc[0] == 1:
            scrub_preview_args(c, preview_seq)
    return True


def scrub_closed(c: sqlite3.Connection, now: int) -> int:
    """Every job that is already terminal and every preview already consumed or expired (the start of a store: it
    cleans a database written before the rule, and a table that has since named more write-only arguments)."""
    n = 0
    for (seq,) in c.execute(f"SELECT j.seq FROM jobs_jobs j JOIN jobs_dm_jobs d ON d.job_seq = j.seq "
                            f"WHERE j.state IN ({_TERMINAL_SQL}) ORDER BY j.seq").fetchall():
        n += scrub_job(c, seq)
    return n + scrub_previews(c, now, everything=True)
