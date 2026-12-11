"""The jobs module's schema steps, in order (``mecon_core.migrations``).

Step 1: the jobs of contracts/job-lifecycle/v1, their attempts, controls (status reads and ``job.cancel``) and
events, the per-device job numbers and the module's counters. The schema holds the rules no code path may skip:

- A job moves only along the contract's transition table; a terminal job's state and outcome never change.
- An attempt's signed bytes, request id, job number, job and device never change, and its delivery count never goes
  down. A control's bytes, request id and job number never change, and it is delivered once.
- Job numbers of one device strictly increase with the requests (attempts and ``job.cancel`` controls).
- A job has at most one attempt marked ``nothing_ran``: the one new attempt a ``replay`` allows.
- Every id (``job_``, ``att_``, ``rq_``, ``ctl_``) comes from ``jobs_counters``; nothing is ever deleted.
"""
from __future__ import annotations

from ..migrations import Step

_TERMINAL = "'succeeded', 'failed', 'refused', 'cancelled', 'expired', 'unknown'"
_STATES = "'accepted', 'dispatched', 'running', " + _TERMINAL
_MOVES = ", ".join(f"'{a}>{b}'" for a, bs in (
    ("accepted", ("dispatched", "cancelled", "expired", "refused")),
    ("dispatched", ("running", "succeeded", "failed", "refused", "cancelled", "unknown")),
    ("running", ("succeeded", "failed", "cancelled", "unknown")),
) for b in bs)
_REASONS = ("'device_final', 'authority', 'nothing_ran', 'caller_before_dispatch', 'device_confirmed', 'expiry', "
            "'abandon_deadline', 'device_lost_job', 'device_reported_unknown'")
_REASON_FITS = """
    (state = 'succeeded' AND outcome_reason = 'device_final')
 OR (state = 'failed' AND outcome_reason = 'device_final')
 OR (state = 'refused' AND outcome_reason IN ('authority', 'nothing_ran'))
 OR (state = 'cancelled' AND outcome_reason IN ('caller_before_dispatch', 'device_confirmed'))
 OR (state = 'expired' AND outcome_reason = 'expiry')
 OR (state = 'unknown' AND outcome_reason IN ('abandon_deadline', 'device_lost_job', 'device_reported_unknown'))"""

STEPS: tuple[Step, ...] = (
    Step(
        1,
        up=f"""
CREATE TABLE jobs_counters (
    name  TEXT    PRIMARY KEY CHECK (name IN ('job', 'att', 'req', 'ctl', 'ignored', 'boot')),
    value INTEGER NOT NULL CHECK (value >= 0)
) WITHOUT ROWID;
INSERT INTO jobs_counters (name, value) VALUES ('job', 0), ('att', 0), ('req', 0), ('ctl', 0), ('ignored', 0),
    ('boot', 0);
CREATE TABLE jobs_device_numbers (
    device TEXT    PRIMARY KEY,
    last   INTEGER NOT NULL CHECK (last BETWEEN 0 AND 4294967295)
) WITHOUT ROWID;
CREATE TABLE jobs_jobs (
    seq                 INTEGER PRIMARY KEY,  -- the job id is 'job_' || seq
    caller              TEXT    NOT NULL,
    device              TEXT    NOT NULL,
    command             TEXT    NOT NULL,     -- JSON {{op, args}}
    idempotency_key     TEXT,
    request_body        TEXT    NOT NULL,     -- canonical JSON of device, command and ttl_s, for a replayed key
    state               TEXT    NOT NULL CHECK (state IN ({_STATES})),
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL,
    expires_at          INTEGER NOT NULL,
    cancel_requested_at INTEGER,
    redelivery_halted   INTEGER NOT NULL DEFAULT 0 CHECK (redelivery_halted IN (0, 1)),
    need_attempt        INTEGER NOT NULL DEFAULT 1 CHECK (need_attempt IN (0, 1)),
    read_wanted         INTEGER NOT NULL DEFAULT 0 CHECK (read_wanted IN (0, 1)),
    replay_retried      INTEGER NOT NULL DEFAULT 0 CHECK (replay_retried IN (0, 1)),
    claimed_by          TEXT,                 -- the lease: internal, never in the creator's view
    lease_until         INTEGER,
    lease_boot          INTEGER,              -- a lease holds only in the boot that took it
    outcome_reason      TEXT    CHECK (outcome_reason IN ({_REASONS})),
    outcome_status      TEXT,
    outcome_at          INTEGER,
    UNIQUE (caller, idempotency_key),
    CHECK ((state IN ({_TERMINAL})) = (outcome_reason IS NOT NULL AND outcome_at IS NOT NULL)),
    CHECK (outcome_reason IS NULL OR {_REASON_FITS.strip()}),
    CHECK ((claimed_by IS NULL) = (lease_until IS NULL) AND (claimed_by IS NULL) = (lease_boot IS NULL))
);
CREATE INDEX jobs_jobs_caller ON jobs_jobs (caller, seq);
CREATE INDEX jobs_jobs_open ON jobs_jobs (device, state) WHERE state IN ('accepted', 'dispatched', 'running');
CREATE TABLE jobs_attempts (
    seq               INTEGER PRIMARY KEY,  -- 'att_' || seq
    job_seq           INTEGER NOT NULL REFERENCES jobs_jobs (seq),
    device            TEXT    NOT NULL,
    request_seq       INTEGER NOT NULL UNIQUE,  -- 'rq_' || request_seq
    job_number        INTEGER NOT NULL CHECK (job_number BETWEEN 1 AND 4294967295),
    bytes             TEXT    NOT NULL CHECK (length(bytes) >= 1),
    deliveries        INTEGER NOT NULL DEFAULT 0 CHECK (deliveries >= 0),
    nothing_ran       INTEGER NOT NULL DEFAULT 0 CHECK (nothing_ran IN (0, 1)),
    read_only         INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
    dispositions      TEXT    NOT NULL,     -- JSON, device-dispatch/v1 dispositions
    signed_at         INTEGER NOT NULL,
    first_delivery_at INTEGER,
    last_delivery_at  INTEGER,
    answered_at       INTEGER
);
CREATE INDEX jobs_attempts_job ON jobs_attempts (job_seq, seq);
CREATE TABLE jobs_controls (
    seq                INTEGER PRIMARY KEY,  -- 'ctl_' || seq
    job_seq            INTEGER NOT NULL REFERENCES jobs_jobs (seq),
    attempt_seq        INTEGER NOT NULL REFERENCES jobs_attempts (seq),
    device             TEXT    NOT NULL,
    op                 TEXT    NOT NULL CHECK (op IN ('job.get', 'job.cancel', 'message.get')),
    request_seq        INTEGER NOT NULL UNIQUE,
    job_number         INTEGER CHECK (job_number BETWEEN 1 AND 4294967295),
    target_job_number  INTEGER NOT NULL,
    bytes              TEXT    NOT NULL CHECK (length(bytes) >= 1),
    deliveries         INTEGER NOT NULL DEFAULT 1 CHECK (deliveries = 1),
    delivered_at       INTEGER NOT NULL,
    transport_accepted TEXT,
    device_answered    TEXT,                 -- JSON or NULL
    CHECK ((op = 'job.cancel') = (job_number IS NOT NULL))
);
CREATE INDEX jobs_controls_job ON jobs_controls (job_seq, seq);
CREATE TABLE jobs_events (
    seq     INTEGER PRIMARY KEY,
    job_seq INTEGER NOT NULL REFERENCES jobs_jobs (seq),
    at      INTEGER NOT NULL,
    status  TEXT    NOT NULL,
    state   TEXT,
    data    TEXT
);
CREATE INDEX jobs_events_job ON jobs_events (job_seq, seq);
CREATE TRIGGER jobs_state_moves_by_the_table BEFORE UPDATE OF state ON jobs_jobs
WHEN NEW.state IS NOT OLD.state AND (OLD.state || '>' || NEW.state) NOT IN ({_MOVES})
BEGIN
    SELECT RAISE(ABORT, 'jobs_transition_not_allowed');
END;
CREATE TRIGGER jobs_terminal_is_final BEFORE UPDATE ON jobs_jobs
WHEN OLD.state IN ({_TERMINAL})
 AND (NEW.state IS NOT OLD.state OR NEW.outcome_reason IS NOT OLD.outcome_reason
      OR NEW.outcome_status IS NOT OLD.outcome_status OR NEW.outcome_at IS NOT OLD.outcome_at)
BEGIN
    SELECT RAISE(ABORT, 'jobs_terminal_is_final');
END;
CREATE TRIGGER jobs_attempt_is_fixed BEFORE UPDATE ON jobs_attempts
WHEN NEW.bytes IS NOT OLD.bytes OR NEW.request_seq IS NOT OLD.request_seq OR NEW.job_number IS NOT OLD.job_number
  OR NEW.job_seq IS NOT OLD.job_seq OR NEW.device IS NOT OLD.device OR NEW.signed_at IS NOT OLD.signed_at
  OR NEW.deliveries < OLD.deliveries OR (OLD.nothing_ran = 1 AND NEW.nothing_ran = 0)
BEGIN
    SELECT RAISE(ABORT, 'jobs_attempt_is_fixed');
END;
CREATE TRIGGER jobs_control_is_fixed BEFORE UPDATE ON jobs_controls
WHEN NEW.bytes IS NOT OLD.bytes OR NEW.request_seq IS NOT OLD.request_seq OR NEW.job_number IS NOT OLD.job_number
  OR NEW.op IS NOT OLD.op OR NEW.attempt_seq IS NOT OLD.attempt_seq OR NEW.deliveries IS NOT OLD.deliveries
BEGIN
    SELECT RAISE(ABORT, 'jobs_control_is_fixed');
END;
CREATE TRIGGER jobs_attempt_numbers_increase BEFORE INSERT ON jobs_attempts
WHEN NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_attempts WHERE device = NEW.device), 0)
  OR NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_controls WHERE device = NEW.device), 0)
BEGIN
    SELECT RAISE(ABORT, 'jobs_job_number_not_increasing');
END;
CREATE TRIGGER jobs_control_numbers_increase BEFORE INSERT ON jobs_controls
WHEN NEW.job_number IS NOT NULL
 AND (NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_attempts WHERE device = NEW.device), 0)
   OR NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_controls WHERE device = NEW.device), 0))
BEGIN
    SELECT RAISE(ABORT, 'jobs_job_number_not_increasing');
END;
CREATE TRIGGER jobs_one_new_attempt BEFORE INSERT ON jobs_attempts
WHEN (SELECT count(*) FROM jobs_attempts WHERE job_seq = NEW.job_seq) >= 2
BEGIN
    SELECT RAISE(ABORT, 'jobs_one_new_attempt_only');
END;
""",
        down="""
DROP TRIGGER jobs_one_new_attempt;
DROP TRIGGER jobs_control_numbers_increase;
DROP TRIGGER jobs_attempt_numbers_increase;
DROP TRIGGER jobs_control_is_fixed;
DROP TRIGGER jobs_attempt_is_fixed;
DROP TRIGGER jobs_terminal_is_final;
DROP TRIGGER jobs_state_moves_by_the_table;
DROP INDEX jobs_events_job;
DROP TABLE jobs_events;
DROP INDEX jobs_controls_job;
DROP TABLE jobs_controls;
DROP INDEX jobs_attempts_job;
DROP TABLE jobs_attempts;
DROP INDEX jobs_jobs_open;
DROP INDEX jobs_jobs_caller;
DROP TABLE jobs_jobs;
DROP TABLE jobs_device_numbers;
DROP TABLE jobs_counters;
""",
    ),
)
