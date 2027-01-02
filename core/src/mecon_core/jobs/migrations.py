"""The jobs module's schema steps, in order (``mecon_core.migrations``).

Step 1: the jobs of contracts/job-lifecycle/v1, their attempts, controls (status reads and ``job.cancel``) and
events, the per-device job numbers and the module's counters. The schema holds the rules no code path may skip:

- A job moves only along the contract's transition table; a terminal job's state and outcome never change.
- An attempt's signed bytes, request id, job number, job and device never change, and its delivery count never goes
  down. A control's bytes, request id and job number never change, and it is delivered once.
- Job numbers of one device strictly increase with the requests (attempts and ``job.cancel`` controls).
- A job has at most one attempt marked ``nothing_ran``: the one new attempt a ``replay`` allows.
- Every id (``job_``, ``att_``, ``rq-``, ``ctl_``) comes from ``jobs_counters``; nothing is ever deleted.

Step 2: device dispatch (contracts/device-dispatch/v1): each signed request handed to routes with its own dispatch
facts (``jobs_requests``), its deliveries per route (``jobs_deliveries``), the origin scheduling of multi-gateway sends
(``jobs_origin_sends``) and a job's named gateway (``jobs_job_gateways``). The schema holds:

- A request's device, command, job number, gateway and signed bytes never change once signed, and are signed once.
- Job numbers of a device strictly increase over attempts, controls and the requests the dispatcher signs itself.
- At most one delivery of a request is open (unsettled) at any time: no second route while a delivery is open.
- A delivery's request, route, time and deadline never change; its relay answer, transport acceptance and settlement
  are set once and never change. A ``lora_relay`` delivery names its gateway and no other kind does.

Step 3: handovers the transport refused before anything was transmitted (``jobs_untransmitted``), one row per refused
delivery of an attempt, beside its delivery count, which never goes down. The schema holds:

- Only the attempt's latest delivery is recorded, and only while no transport took the attempt's bytes and no device
  answered it.
- A record never changes and is recorded once.

Step 4: the caller-facing device-management operations over the store (contracts/device-management/v1): the previews
a caller asked for (``jobs_dm_previews``), the first answer of each apply under its caller's key (``jobs_dm_applies``)
and what the store's job is to a caller (``jobs_dm_jobs``: its operation, its fleet, its preview and whether the audit
of its end is written). The schema holds:

- A preview's caller, device, operation, arguments, revision, expiry and token never change, and a preview is
  consumed once and never back.
- An apply's first answer is kept as it was and never changes; a key is one caller's own.
- A job's operation, fleet and preview never change, and its audit mark only rises.

Step 5: a request with no job number (contracts/device-dispatch/v1, section 1.1: ``deployment.authority_update``, one
plain request the Deployment's authority key signed). An attempt's and a request's ``job_number`` may now be NULL, and
the schema holds the rule that it is NULL exactly for that op: a numbered op's request always has its number, and the
un-numbered op's never does. The two tables are rebuilt (SQLite's table rebuild, ``Step.rebuild``): every row is
copied by column name, and each table's index and triggers are made again as before. Going down rebuilds the tables with
the NOT NULL back, so it is refused (the copy fails, and the step rolls back) while any such request exists.

Step 6: write-only values leave the store when their job closes (``jobs.scrub``). The schema lets a closed job's stored
copies shrink and nothing else:

- An attempt's or a request's signed bytes may become ``redacted``, and a request's command may shrink, only once its
  job is terminal; every other fixed column of an attempt and a request stays fixed.
- A job's arguments may shrink only once the job is terminal; a preview's arguments may only shrink; every other fixed
  column of both stays fixed. A preview carries a ``scrubbed`` mark of its own.

Step 7: which transport each delivery of an attempt was handed to (``jobs_handovers``: ``broker``, or one hold). The
schema holds:

- An attempt's request goes to one transport only: the first that did not refuse it unsent. The row never changes.
- A repeat can be recorded as refused unsent too (``jobs_untransmitted``), judged by its own delivery's facts: no
  transport took it and no device answered it. An attempt with no routed delivery keeps step 3's rule.

Step 8: the ``rf.request`` of each delivery through a gateway (``jobs_relays``: the gateway, its own request id and job
number), and ``relay`` as a transport of ``jobs_handovers``. The schema holds:

- An open ``lora_relay`` delivery has at most one ``rf.request``, to its own gateway, and the row never changes. Its
  request id is no other request's, and a gateway's job numbers only increase.
- A delivery whose gateway answered busy or refused may be recorded as refused unsent.

Step 9: a reboot's confirmation by its device's return (``jobs_reboots``: when it was acknowledged and under which boot
counter; ``jobs_hellos``: each ``hello`` request asked for it). The schema holds:

- The acknowledgement and its counter are written once. A counter after the reboot is higher than the one before.
- A registered reboot is ``succeeded`` only once its device's return is recorded. A ``hello`` request never changes.

Step 10: a second op with no job number, ``deployment.get`` (the read of a device's Deployment record). Only the two
triggers of step 5 change. Going down is refused while a ``deployment.get`` job is open: the code of step 9 does not
know the op.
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
    request_seq       INTEGER NOT NULL UNIQUE,  -- 'rq-' || request_seq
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

_ROUTE_KINDS = "'direct', 'reader_bridge', 'lora_relay'"
_SETTLED = "'device_answered', 'relay_busy', 'relay_refused', 'ineligible', 'deadline_passed'"

STEP_2 = Step(
    2,
    up=f"""
CREATE TABLE jobs_job_gateways (
    job_seq INTEGER PRIMARY KEY REFERENCES jobs_jobs (seq),
    via     TEXT    NOT NULL
);
CREATE TRIGGER jobs_job_gateway_is_fixed BEFORE UPDATE ON jobs_job_gateways
BEGIN
    SELECT RAISE(ABORT, 'jobs_job_gateway_is_fixed');
END;
CREATE TABLE jobs_dispatch_counters (
    name  TEXT    PRIMARY KEY CHECK (name IN ('dlv', 'ignored', 'origin')),
    value INTEGER NOT NULL CHECK (value >= 0)
) WITHOUT ROWID;
INSERT INTO jobs_dispatch_counters (name, value) VALUES ('dlv', 0), ('ignored', 0), ('origin', 0);
CREATE TABLE jobs_requests (
    request_seq  INTEGER PRIMARY KEY,  -- 'rq-' || request_seq
    device       TEXT    NOT NULL,
    command      TEXT    NOT NULL,     -- JSON {{op, args}}
    via          TEXT,                 -- the caller's named gateway, or NULL
    job_number   INTEGER NOT NULL CHECK (job_number BETWEEN 1 AND 4294967295),
    plain_read   INTEGER NOT NULL CHECK (plain_read IN (0, 1)),  -- job.get or message.get: names the job it reads
    owner        TEXT    NOT NULL CHECK (owner IN ('dispatch', 'attempt', 'control')),
    job_seq      INTEGER REFERENCES jobs_jobs (seq),  -- the lifecycle job, when the job store owns the request
    bytes        TEXT    CHECK (bytes IS NULL OR length(bytes) >= 1),
    signed_at    INTEGER,
    dispositions TEXT    NOT NULL,     -- JSON, device-dispatch/v1 dispositions
    ended        TEXT    CHECK (ended IN ('nothing_ran', 'device_final')),
    CHECK ((bytes IS NULL) = (signed_at IS NULL)),
    CHECK ((owner = 'dispatch') = (job_seq IS NULL))
);
CREATE TABLE jobs_deliveries (
    seq                INTEGER PRIMARY KEY,  -- 'dlv_' || seq
    request_seq        INTEGER NOT NULL REFERENCES jobs_requests (request_seq),
    kind               TEXT    NOT NULL CHECK (kind IN ({_ROUTE_KINDS})),
    via                TEXT,
    reader             TEXT,
    at                 INTEGER NOT NULL,
    deadline           INTEGER NOT NULL CHECK (deadline > at),
    relay_answer       TEXT    CHECK (relay_answer IN ('relay_accepted', 'relay_busy', 'relay_refused')),
    relay_wait_s       INTEGER CHECK (relay_wait_s >= 1),
    relay_code         TEXT    CHECK (relay_code IN ('too-large', 'unknown-op', 'not-eligible')),
    relay_at           INTEGER,
    transport_accepted INTEGER,
    settled            TEXT    CHECK (settled IN ({_SETTLED})),
    settled_at         INTEGER,
    CHECK ((kind = 'lora_relay') = (via IS NOT NULL)),
    CHECK ((kind = 'reader_bridge') = (reader IS NOT NULL)),
    CHECK (relay_answer IS NULL OR kind = 'lora_relay'),
    CHECK ((relay_answer = 'relay_busy') IS (relay_wait_s IS NOT NULL) OR relay_answer IS NULL),
    CHECK ((relay_answer = 'relay_refused') IS (relay_code IS NOT NULL) OR relay_answer IS NULL),
    CHECK ((relay_answer IS NULL) = (relay_at IS NULL)),
    CHECK ((settled IS NULL) = (settled_at IS NULL)),
    CHECK (relay_answer IS NULL OR relay_answer = 'relay_accepted' OR settled = relay_answer)
);
CREATE UNIQUE INDEX jobs_deliveries_one_open ON jobs_deliveries (request_seq) WHERE settled IS NULL;
CREATE INDEX jobs_deliveries_request ON jobs_deliveries (request_seq, seq);
CREATE INDEX jobs_deliveries_gateway ON jobs_deliveries (via, at) WHERE via IS NOT NULL;
CREATE TABLE jobs_origin_sends (
    seq   INTEGER PRIMARY KEY,
    state TEXT    NOT NULL  -- JSON: the profile's setup, its gateways' facts and the scheduling state
);
CREATE TRIGGER jobs_request_is_fixed BEFORE UPDATE ON jobs_requests
WHEN NEW.request_seq IS NOT OLD.request_seq OR NEW.device IS NOT OLD.device OR NEW.command IS NOT OLD.command
  OR NEW.via IS NOT OLD.via OR NEW.job_number IS NOT OLD.job_number OR NEW.plain_read IS NOT OLD.plain_read
  OR NEW.owner IS NOT OLD.owner OR NEW.job_seq IS NOT OLD.job_seq
  OR (OLD.bytes IS NOT NULL AND (NEW.bytes IS NOT OLD.bytes OR NEW.signed_at IS NOT OLD.signed_at))
BEGIN
    SELECT RAISE(ABORT, 'jobs_request_is_fixed');
END;
CREATE TRIGGER jobs_request_numbers_increase BEFORE INSERT ON jobs_requests
WHEN NEW.owner = 'dispatch' AND NEW.plain_read = 0
 AND (NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_attempts WHERE device = NEW.device), 0)
   OR NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_controls WHERE device = NEW.device), 0)
   OR NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_requests
                                  WHERE device = NEW.device AND plain_read = 0), 0))
BEGIN
    SELECT RAISE(ABORT, 'jobs_job_number_not_increasing');
END;
CREATE TRIGGER jobs_delivery_is_fixed BEFORE UPDATE ON jobs_deliveries
WHEN NEW.seq IS NOT OLD.seq OR NEW.request_seq IS NOT OLD.request_seq OR NEW.kind IS NOT OLD.kind
  OR NEW.via IS NOT OLD.via OR NEW.reader IS NOT OLD.reader OR NEW.at IS NOT OLD.at
  OR NEW.deadline IS NOT OLD.deadline
  OR (OLD.relay_answer IS NOT NULL AND (NEW.relay_answer IS NOT OLD.relay_answer
      OR NEW.relay_wait_s IS NOT OLD.relay_wait_s OR NEW.relay_code IS NOT OLD.relay_code
      OR NEW.relay_at IS NOT OLD.relay_at))
  OR (OLD.transport_accepted IS NOT NULL AND NEW.transport_accepted IS NOT OLD.transport_accepted)
  OR (OLD.settled IS NOT NULL AND (NEW.settled IS NOT OLD.settled OR NEW.settled_at IS NOT OLD.settled_at))
BEGIN
    SELECT RAISE(ABORT, 'jobs_delivery_is_fixed');
END;
""",
    down="""
DROP TRIGGER jobs_delivery_is_fixed;
DROP TRIGGER jobs_request_numbers_increase;
DROP TRIGGER jobs_request_is_fixed;
DROP TABLE jobs_origin_sends;
DROP INDEX jobs_deliveries_gateway;
DROP INDEX jobs_deliveries_request;
DROP INDEX jobs_deliveries_one_open;
DROP TABLE jobs_deliveries;
DROP TABLE jobs_requests;
DROP TABLE jobs_dispatch_counters;
DROP TRIGGER jobs_job_gateway_is_fixed;
DROP TABLE jobs_job_gateways;
""",
)

STEP_3 = Step(
    3,
    up="""
CREATE TABLE jobs_untransmitted (
    attempt_seq INTEGER NOT NULL REFERENCES jobs_attempts (seq),
    delivery    INTEGER NOT NULL CHECK (delivery >= 1),  -- the attempt's delivery number the transport refused
    at          INTEGER NOT NULL,
    PRIMARY KEY (attempt_seq, delivery)
) WITHOUT ROWID;
CREATE TRIGGER jobs_untransmitted_before_any_transmission BEFORE INSERT ON jobs_untransmitted
WHEN NEW.delivery IS NOT (SELECT deliveries FROM jobs_attempts WHERE seq = NEW.attempt_seq)
  OR (SELECT answered_at FROM jobs_attempts WHERE seq = NEW.attempt_seq) IS NOT NULL
  OR json_extract((SELECT dispositions FROM jobs_attempts WHERE seq = NEW.attempt_seq), '$.transport_accepted')
     IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'jobs_untransmitted_after_transmission');
END;
CREATE TRIGGER jobs_untransmitted_is_fixed BEFORE UPDATE ON jobs_untransmitted
BEGIN
    SELECT RAISE(ABORT, 'jobs_untransmitted_is_fixed');
END;
""",
    down="""
DROP TRIGGER jobs_untransmitted_is_fixed;
DROP TRIGGER jobs_untransmitted_before_any_transmission;
DROP TABLE jobs_untransmitted;
""",
)

STEP_4 = Step(
    4,
    up="""
CREATE TABLE jobs_dm_previews (
    seq        INTEGER PRIMARY KEY,
    actor      TEXT    NOT NULL,
    device_id  TEXT    NOT NULL,
    operation  TEXT    NOT NULL,
    args       TEXT    NOT NULL,
    rev        INTEGER NOT NULL,
    change     TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    token      TEXT    NOT NULL CHECK (length(token) = 35 AND substr(token, 1, 3) = 'ct_'),
    consumed   INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1))
);
CREATE TRIGGER jobs_dm_preview_is_fixed BEFORE UPDATE OF actor, device_id, operation, args, rev, change, created_at,
    expires_at, token ON jobs_dm_previews
BEGIN
    SELECT RAISE(ABORT, 'preview_fixed');
END;
CREATE TRIGGER jobs_dm_preview_is_used_once BEFORE UPDATE OF consumed ON jobs_dm_previews
WHEN OLD.consumed = 1 OR NEW.consumed != 1
BEGIN
    SELECT RAISE(ABORT, 'preview_consumed');
END;
CREATE TABLE jobs_dm_applies (
    actor       TEXT    NOT NULL,
    idem_key    TEXT    NOT NULL,
    preview_seq INTEGER NOT NULL REFERENCES jobs_dm_previews (seq),
    body        TEXT    NOT NULL,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (actor, idem_key)
) WITHOUT ROWID;
CREATE TRIGGER jobs_dm_apply_is_fixed BEFORE UPDATE ON jobs_dm_applies
BEGIN
    SELECT RAISE(ABORT, 'apply_fixed');
END;
CREATE TABLE jobs_dm_jobs (
    job_seq     INTEGER PRIMARY KEY REFERENCES jobs_jobs (seq),
    operation   TEXT    NOT NULL,
    fleet_id    TEXT    NOT NULL,
    preview_seq INTEGER REFERENCES jobs_dm_previews (seq),
    args        TEXT    NOT NULL,
    audited     INTEGER NOT NULL DEFAULT 0 CHECK (audited IN (0, 1))
);
CREATE TRIGGER jobs_dm_job_is_fixed BEFORE UPDATE OF job_seq, operation, fleet_id, preview_seq, args ON jobs_dm_jobs
BEGIN
    SELECT RAISE(ABORT, 'job_fixed');
END;
CREATE TRIGGER jobs_dm_job_audit_only_rises BEFORE UPDATE OF audited ON jobs_dm_jobs
WHEN NEW.audited < OLD.audited
BEGIN
    SELECT RAISE(ABORT, 'audit_mark_only_rises');
END;
""",
    down="""
DROP TRIGGER jobs_dm_job_audit_only_rises;
DROP TRIGGER jobs_dm_job_is_fixed;
DROP TABLE jobs_dm_jobs;
DROP TRIGGER jobs_dm_apply_is_fixed;
DROP TABLE jobs_dm_applies;
DROP TRIGGER jobs_dm_preview_is_used_once;
DROP TRIGGER jobs_dm_preview_is_fixed;
DROP TABLE jobs_dm_previews;
""",
)

STEPS = STEPS + (STEP_2, STEP_3, STEP_4)


_UNNUMBERED_OP = "deployment.authority_update"  # step 5's one op with no job number


# Step 5 changes two tables by SQLite's table rebuild (sqlite.org/lang_altertable.html, "Making Other Kinds Of
# Table Schema Changes"): a new table with the changed column, the rows copied by name, the old table dropped, the new
# one renamed, and its index and triggers made again as steps 1 to 4 made them. The runner turns foreign keys off and
# ``legacy_alter_table`` on outside the step's transaction and refuses the step when ``foreign_key_check`` finds a
# row (``Step.rebuild``). Neither table uses AUTOINCREMENT (the store takes every seq from ``jobs_counters``), so no
# ``sqlite_sequence`` value has to be carried across the copy.
_STEP_5_REBUILD_UP = """
CREATE TABLE jobs_attempts_rebuilt (
    seq               INTEGER PRIMARY KEY,  -- 'att_' || seq
    job_seq           INTEGER NOT NULL REFERENCES jobs_jobs (seq),
    device            TEXT    NOT NULL,
    request_seq       INTEGER NOT NULL UNIQUE,  -- 'rq-' || request_seq
    job_number        INTEGER CHECK (job_number IS NULL OR job_number BETWEEN 1 AND 4294967295),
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
INSERT INTO jobs_attempts_rebuilt (seq, job_seq, device, request_seq, job_number, bytes, deliveries, nothing_ran,
    read_only, dispositions, signed_at, first_delivery_at, last_delivery_at, answered_at)
    SELECT seq, job_seq, device, request_seq, job_number, bytes, deliveries, nothing_ran, read_only, dispositions,
        signed_at, first_delivery_at, last_delivery_at, answered_at FROM jobs_attempts;
DROP TABLE jobs_attempts;
ALTER TABLE jobs_attempts_rebuilt RENAME TO jobs_attempts;
CREATE INDEX jobs_attempts_job ON jobs_attempts (job_seq, seq);
CREATE TRIGGER jobs_attempt_is_fixed BEFORE UPDATE ON jobs_attempts
WHEN NEW.bytes IS NOT OLD.bytes OR NEW.request_seq IS NOT OLD.request_seq OR NEW.job_number IS NOT OLD.job_number
  OR NEW.job_seq IS NOT OLD.job_seq OR NEW.device IS NOT OLD.device OR NEW.signed_at IS NOT OLD.signed_at
  OR NEW.deliveries < OLD.deliveries OR (OLD.nothing_ran = 1 AND NEW.nothing_ran = 0)
BEGIN
    SELECT RAISE(ABORT, 'jobs_attempt_is_fixed');
END;
CREATE TRIGGER jobs_attempt_numbers_increase BEFORE INSERT ON jobs_attempts
WHEN NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_attempts WHERE device = NEW.device), 0)
  OR NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_controls WHERE device = NEW.device), 0)
BEGIN
    SELECT RAISE(ABORT, 'jobs_job_number_not_increasing');
END;
CREATE TRIGGER jobs_one_new_attempt BEFORE INSERT ON jobs_attempts
WHEN (SELECT count(*) FROM jobs_attempts WHERE job_seq = NEW.job_seq) >= 2
BEGIN
    SELECT RAISE(ABORT, 'jobs_one_new_attempt_only');
END;
CREATE TABLE jobs_requests_rebuilt (
    request_seq  INTEGER PRIMARY KEY,  -- 'rq-' || request_seq
    device       TEXT    NOT NULL,
    command      TEXT    NOT NULL,     -- JSON {op, args}
    via          TEXT,                 -- the caller's named gateway, or NULL
    job_number   INTEGER CHECK (job_number IS NULL OR job_number BETWEEN 1 AND 4294967295),
    plain_read   INTEGER NOT NULL CHECK (plain_read IN (0, 1)),  -- job.get or message.get: names the job it reads
    owner        TEXT    NOT NULL CHECK (owner IN ('dispatch', 'attempt', 'control')),
    job_seq      INTEGER REFERENCES jobs_jobs (seq),  -- the lifecycle job, when the job store owns the request
    bytes        TEXT    CHECK (bytes IS NULL OR length(bytes) >= 1),
    signed_at    INTEGER,
    dispositions TEXT    NOT NULL,     -- JSON, device-dispatch/v1 dispositions
    ended        TEXT    CHECK (ended IN ('nothing_ran', 'device_final')),
    CHECK ((bytes IS NULL) = (signed_at IS NULL)),
    CHECK ((owner = 'dispatch') = (job_seq IS NULL))
);
INSERT INTO jobs_requests_rebuilt (request_seq, device, command, via, job_number, plain_read, owner, job_seq, bytes,
    signed_at, dispositions, ended)
    SELECT request_seq, device, command, via, job_number, plain_read, owner, job_seq, bytes, signed_at,
        dispositions, ended FROM jobs_requests;
DROP TABLE jobs_requests;
ALTER TABLE jobs_requests_rebuilt RENAME TO jobs_requests;
CREATE TRIGGER jobs_request_is_fixed BEFORE UPDATE ON jobs_requests
WHEN NEW.request_seq IS NOT OLD.request_seq OR NEW.device IS NOT OLD.device OR NEW.command IS NOT OLD.command
  OR NEW.via IS NOT OLD.via OR NEW.job_number IS NOT OLD.job_number OR NEW.plain_read IS NOT OLD.plain_read
  OR NEW.owner IS NOT OLD.owner OR NEW.job_seq IS NOT OLD.job_seq
  OR (OLD.bytes IS NOT NULL AND (NEW.bytes IS NOT OLD.bytes OR NEW.signed_at IS NOT OLD.signed_at))
BEGIN
    SELECT RAISE(ABORT, 'jobs_request_is_fixed');
END;
CREATE TRIGGER jobs_request_numbers_increase BEFORE INSERT ON jobs_requests
WHEN NEW.owner = 'dispatch' AND NEW.plain_read = 0
 AND (NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_attempts WHERE device = NEW.device), 0)
   OR NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_controls WHERE device = NEW.device), 0)
   OR NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_requests
                                  WHERE device = NEW.device AND plain_read = 0), 0))
BEGIN
    SELECT RAISE(ABORT, 'jobs_job_number_not_increasing');
END;
"""

_STEP_5_REBUILD_DOWN = """
CREATE TABLE jobs_requests_rebuilt (
    request_seq  INTEGER PRIMARY KEY,  -- 'rq-' || request_seq
    device       TEXT    NOT NULL,
    command      TEXT    NOT NULL,     -- JSON {op, args}
    via          TEXT,                 -- the caller's named gateway, or NULL
    job_number   INTEGER NOT NULL CHECK (job_number BETWEEN 1 AND 4294967295),
    plain_read   INTEGER NOT NULL CHECK (plain_read IN (0, 1)),  -- job.get or message.get: names the job it reads
    owner        TEXT    NOT NULL CHECK (owner IN ('dispatch', 'attempt', 'control')),
    job_seq      INTEGER REFERENCES jobs_jobs (seq),  -- the lifecycle job, when the job store owns the request
    bytes        TEXT    CHECK (bytes IS NULL OR length(bytes) >= 1),
    signed_at    INTEGER,
    dispositions TEXT    NOT NULL,     -- JSON, device-dispatch/v1 dispositions
    ended        TEXT    CHECK (ended IN ('nothing_ran', 'device_final')),
    CHECK ((bytes IS NULL) = (signed_at IS NULL)),
    CHECK ((owner = 'dispatch') = (job_seq IS NULL))
);
INSERT INTO jobs_requests_rebuilt (request_seq, device, command, via, job_number, plain_read, owner, job_seq, bytes,
    signed_at, dispositions, ended)
    SELECT request_seq, device, command, via, job_number, plain_read, owner, job_seq, bytes, signed_at,
        dispositions, ended FROM jobs_requests;
DROP TABLE jobs_requests;
ALTER TABLE jobs_requests_rebuilt RENAME TO jobs_requests;
CREATE TRIGGER jobs_request_is_fixed BEFORE UPDATE ON jobs_requests
WHEN NEW.request_seq IS NOT OLD.request_seq OR NEW.device IS NOT OLD.device OR NEW.command IS NOT OLD.command
  OR NEW.via IS NOT OLD.via OR NEW.job_number IS NOT OLD.job_number OR NEW.plain_read IS NOT OLD.plain_read
  OR NEW.owner IS NOT OLD.owner OR NEW.job_seq IS NOT OLD.job_seq
  OR (OLD.bytes IS NOT NULL AND (NEW.bytes IS NOT OLD.bytes OR NEW.signed_at IS NOT OLD.signed_at))
BEGIN
    SELECT RAISE(ABORT, 'jobs_request_is_fixed');
END;
CREATE TRIGGER jobs_request_numbers_increase BEFORE INSERT ON jobs_requests
WHEN NEW.owner = 'dispatch' AND NEW.plain_read = 0
 AND (NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_attempts WHERE device = NEW.device), 0)
   OR NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_controls WHERE device = NEW.device), 0)
   OR NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_requests
                                  WHERE device = NEW.device AND plain_read = 0), 0))
BEGIN
    SELECT RAISE(ABORT, 'jobs_job_number_not_increasing');
END;
CREATE TABLE jobs_attempts_rebuilt (
    seq               INTEGER PRIMARY KEY,  -- 'att_' || seq
    job_seq           INTEGER NOT NULL REFERENCES jobs_jobs (seq),
    device            TEXT    NOT NULL,
    request_seq       INTEGER NOT NULL UNIQUE,  -- 'rq-' || request_seq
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
INSERT INTO jobs_attempts_rebuilt (seq, job_seq, device, request_seq, job_number, bytes, deliveries, nothing_ran,
    read_only, dispositions, signed_at, first_delivery_at, last_delivery_at, answered_at)
    SELECT seq, job_seq, device, request_seq, job_number, bytes, deliveries, nothing_ran, read_only, dispositions,
        signed_at, first_delivery_at, last_delivery_at, answered_at FROM jobs_attempts;
DROP TABLE jobs_attempts;
ALTER TABLE jobs_attempts_rebuilt RENAME TO jobs_attempts;
CREATE INDEX jobs_attempts_job ON jobs_attempts (job_seq, seq);
CREATE TRIGGER jobs_attempt_is_fixed BEFORE UPDATE ON jobs_attempts
WHEN NEW.bytes IS NOT OLD.bytes OR NEW.request_seq IS NOT OLD.request_seq OR NEW.job_number IS NOT OLD.job_number
  OR NEW.job_seq IS NOT OLD.job_seq OR NEW.device IS NOT OLD.device OR NEW.signed_at IS NOT OLD.signed_at
  OR NEW.deliveries < OLD.deliveries OR (OLD.nothing_ran = 1 AND NEW.nothing_ran = 0)
BEGIN
    SELECT RAISE(ABORT, 'jobs_attempt_is_fixed');
END;
CREATE TRIGGER jobs_attempt_numbers_increase BEFORE INSERT ON jobs_attempts
WHEN NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_attempts WHERE device = NEW.device), 0)
  OR NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_controls WHERE device = NEW.device), 0)
BEGIN
    SELECT RAISE(ABORT, 'jobs_job_number_not_increasing');
END;
CREATE TRIGGER jobs_one_new_attempt BEFORE INSERT ON jobs_attempts
WHEN (SELECT count(*) FROM jobs_attempts WHERE job_seq = NEW.job_seq) >= 2
BEGIN
    SELECT RAISE(ABORT, 'jobs_one_new_attempt_only');
END;
"""

STEP_5 = Step(
    5,
    up=_STEP_5_REBUILD_UP + f"""
CREATE TRIGGER jobs_attempt_number_fits_its_op BEFORE INSERT ON jobs_attempts
WHEN (NEW.job_number IS NULL) IS NOT (COALESCE(json_extract((SELECT command FROM jobs_jobs WHERE seq = NEW.job_seq),
                                                           '$.op'), '') = '{_UNNUMBERED_OP}')
BEGIN
    SELECT RAISE(ABORT, 'jobs_job_number_and_op');
END;
CREATE TRIGGER jobs_request_number_fits_its_op BEFORE INSERT ON jobs_requests
WHEN (NEW.job_number IS NULL) IS NOT (COALESCE(json_extract(NEW.command, '$.op'), '') = '{_UNNUMBERED_OP}')
BEGIN
    SELECT RAISE(ABORT, 'jobs_job_number_and_op');
END;
""",
    down="""
DROP TRIGGER jobs_request_number_fits_its_op;
DROP TRIGGER jobs_attempt_number_fits_its_op;
""" + _STEP_5_REBUILD_DOWN,
    rebuild=True,
)


_ENDED = f"(SELECT state FROM jobs_jobs WHERE seq = OLD.job_seq) IN ({_TERMINAL})"

STEP_6 = Step(
    6,
    up=f"""
DROP TRIGGER jobs_attempt_is_fixed;
CREATE TRIGGER jobs_attempt_is_fixed BEFORE UPDATE ON jobs_attempts
WHEN (NEW.bytes IS NOT OLD.bytes AND NOT (NEW.bytes = 'redacted' AND {_ENDED}))
  OR NEW.request_seq IS NOT OLD.request_seq OR NEW.job_number IS NOT OLD.job_number
  OR NEW.job_seq IS NOT OLD.job_seq OR NEW.device IS NOT OLD.device OR NEW.signed_at IS NOT OLD.signed_at
  OR NEW.deliveries < OLD.deliveries OR (OLD.nothing_ran = 1 AND NEW.nothing_ran = 0)
BEGIN
    SELECT RAISE(ABORT, 'jobs_attempt_is_fixed');
END;
DROP TRIGGER jobs_request_is_fixed;
CREATE TRIGGER jobs_request_is_fixed BEFORE UPDATE ON jobs_requests
WHEN NEW.request_seq IS NOT OLD.request_seq OR NEW.device IS NOT OLD.device
  OR (NEW.command IS NOT OLD.command
      AND NOT (length(NEW.command) < length(OLD.command) AND OLD.job_seq IS NOT NULL AND {_ENDED}))
  OR NEW.via IS NOT OLD.via OR NEW.job_number IS NOT OLD.job_number OR NEW.plain_read IS NOT OLD.plain_read
  OR NEW.owner IS NOT OLD.owner OR NEW.job_seq IS NOT OLD.job_seq
  OR (OLD.bytes IS NOT NULL AND (NEW.signed_at IS NOT OLD.signed_at
      OR (NEW.bytes IS NOT OLD.bytes AND NOT (NEW.bytes = 'redacted' AND OLD.job_seq IS NOT NULL AND {_ENDED}))))
BEGIN
    SELECT RAISE(ABORT, 'jobs_request_is_fixed');
END;
DROP TRIGGER jobs_dm_preview_is_fixed;
CREATE TRIGGER jobs_dm_preview_is_fixed BEFORE UPDATE OF actor, device_id, operation, rev, change, created_at,
    expires_at, token ON jobs_dm_previews
BEGIN
    SELECT RAISE(ABORT, 'preview_fixed');
END;
CREATE TRIGGER jobs_dm_preview_args_only_shrink BEFORE UPDATE OF args ON jobs_dm_previews
WHEN NEW.args IS NOT OLD.args AND length(NEW.args) >= length(OLD.args)
BEGIN
    SELECT RAISE(ABORT, 'preview_fixed');
END;
DROP TRIGGER jobs_dm_job_is_fixed;
CREATE TRIGGER jobs_dm_job_is_fixed BEFORE UPDATE OF job_seq, operation, fleet_id, preview_seq ON jobs_dm_jobs
BEGIN
    SELECT RAISE(ABORT, 'job_fixed');
END;
CREATE TRIGGER jobs_dm_job_args_shrink_when_ended BEFORE UPDATE OF args ON jobs_dm_jobs
WHEN NEW.args IS NOT OLD.args
 AND (length(NEW.args) >= length(OLD.args)
      OR (SELECT state FROM jobs_jobs WHERE seq = OLD.job_seq) NOT IN ({_TERMINAL}))
BEGIN
    SELECT RAISE(ABORT, 'job_fixed');
END;
ALTER TABLE jobs_dm_previews ADD COLUMN scrubbed INTEGER NOT NULL DEFAULT 0 CHECK (scrubbed IN (0, 1));
CREATE INDEX jobs_dm_previews_unscrubbed ON jobs_dm_previews (expires_at) WHERE scrubbed = 0;
""",
    down="""
DROP INDEX jobs_dm_previews_unscrubbed;
ALTER TABLE jobs_dm_previews DROP COLUMN scrubbed;
DROP TRIGGER jobs_dm_job_args_shrink_when_ended;
DROP TRIGGER jobs_dm_job_is_fixed;
CREATE TRIGGER jobs_dm_job_is_fixed BEFORE UPDATE OF job_seq, operation, fleet_id, preview_seq, args ON jobs_dm_jobs
BEGIN
    SELECT RAISE(ABORT, 'job_fixed');
END;
DROP TRIGGER jobs_dm_preview_args_only_shrink;
DROP TRIGGER jobs_dm_preview_is_fixed;
CREATE TRIGGER jobs_dm_preview_is_fixed BEFORE UPDATE OF actor, device_id, operation, args, rev, change, created_at,
    expires_at, token ON jobs_dm_previews
BEGIN
    SELECT RAISE(ABORT, 'preview_fixed');
END;
DROP TRIGGER jobs_request_is_fixed;
CREATE TRIGGER jobs_request_is_fixed BEFORE UPDATE ON jobs_requests
WHEN NEW.request_seq IS NOT OLD.request_seq OR NEW.device IS NOT OLD.device OR NEW.command IS NOT OLD.command
  OR NEW.via IS NOT OLD.via OR NEW.job_number IS NOT OLD.job_number OR NEW.plain_read IS NOT OLD.plain_read
  OR NEW.owner IS NOT OLD.owner OR NEW.job_seq IS NOT OLD.job_seq
  OR (OLD.bytes IS NOT NULL AND (NEW.bytes IS NOT OLD.bytes OR NEW.signed_at IS NOT OLD.signed_at))
BEGIN
    SELECT RAISE(ABORT, 'jobs_request_is_fixed');
END;
DROP TRIGGER jobs_attempt_is_fixed;
CREATE TRIGGER jobs_attempt_is_fixed BEFORE UPDATE ON jobs_attempts
WHEN NEW.bytes IS NOT OLD.bytes OR NEW.request_seq IS NOT OLD.request_seq OR NEW.job_number IS NOT OLD.job_number
  OR NEW.job_seq IS NOT OLD.job_seq OR NEW.device IS NOT OLD.device OR NEW.signed_at IS NOT OLD.signed_at
  OR NEW.deliveries < OLD.deliveries OR (OLD.nothing_ran = 1 AND NEW.nothing_ran = 0)
BEGIN
    SELECT RAISE(ABORT, 'jobs_attempt_is_fixed');
END;
""",
)

STEPS = STEPS + (STEP_5, STEP_6)


_UNTRANSMITTED_FIRST = STEP_3.up[STEP_3.up.index("CREATE TRIGGER jobs_untransmitted_before"):
                               STEP_3.up.index("CREATE TRIGGER jobs_untransmitted_is_fixed")]

STEP_7 = Step(
    7,
    up="""
CREATE TABLE jobs_handovers (
    attempt_seq INTEGER NOT NULL REFERENCES jobs_attempts (seq),
    delivery    INTEGER NOT NULL CHECK (delivery >= 1),
    transport   TEXT    NOT NULL CHECK (transport = 'broker' OR transport GLOB 'hold:?*'),
    PRIMARY KEY (attempt_seq, delivery)
) WITHOUT ROWID;
CREATE TRIGGER jobs_handover_stays_on_its_transport BEFORE INSERT ON jobs_handovers
WHEN EXISTS (SELECT 1 FROM jobs_handovers h WHERE h.attempt_seq = NEW.attempt_seq AND h.transport IS NOT NEW.transport
             AND NOT EXISTS (SELECT 1 FROM jobs_untransmitted u
                             WHERE u.attempt_seq = h.attempt_seq AND u.delivery = h.delivery))
BEGIN
    SELECT RAISE(ABORT, 'jobs_handover_on_another_transport');
END;
CREATE TRIGGER jobs_handover_is_fixed BEFORE UPDATE ON jobs_handovers
BEGIN
    SELECT RAISE(ABORT, 'jobs_handover_is_fixed');
END;
DROP TRIGGER jobs_untransmitted_before_any_transmission;
CREATE TRIGGER jobs_untransmitted_before_any_transmission BEFORE INSERT ON jobs_untransmitted
WHEN NEW.delivery IS NOT (SELECT deliveries FROM jobs_attempts WHERE seq = NEW.attempt_seq)
  OR EXISTS (SELECT 1 FROM jobs_deliveries d WHERE d.seq = (
                 SELECT max(x.seq) FROM jobs_deliveries x JOIN jobs_attempts a ON a.request_seq = x.request_seq
                 WHERE a.seq = NEW.attempt_seq)
             AND (d.transport_accepted IS NOT NULL OR d.settled IS NOT NULL AND d.settled IS NOT 'ineligible'))
  OR (NOT EXISTS (SELECT 1 FROM jobs_deliveries x JOIN jobs_attempts a ON a.request_seq = x.request_seq
                  WHERE a.seq = NEW.attempt_seq)
      AND ((SELECT answered_at FROM jobs_attempts WHERE seq = NEW.attempt_seq) IS NOT NULL
           OR json_extract((SELECT dispositions FROM jobs_attempts WHERE seq = NEW.attempt_seq),
                           '$.transport_accepted') IS NOT NULL))
BEGIN
    SELECT RAISE(ABORT, 'jobs_untransmitted_after_transmission');
END;
""",
    down="""
DROP TRIGGER jobs_untransmitted_before_any_transmission;
""" + _UNTRANSMITTED_FIRST + """
DROP TRIGGER jobs_handover_is_fixed;
DROP TRIGGER jobs_handover_stays_on_its_transport;
DROP TABLE jobs_handovers;
""",
)


def _handovers(transports: str) -> str:
    """``jobs_handovers`` made again with another list of transports: SQLite cannot change a CHECK in place."""
    made = STEP_7.up[:STEP_7.up.index("DROP TRIGGER jobs_untransmitted_before_any_transmission;")]
    old = "CHECK (transport = 'broker' OR transport GLOB 'hold:?*')"
    assert made.count(old) == 1
    return """
DROP TRIGGER jobs_handover_is_fixed;
DROP TRIGGER jobs_handover_stays_on_its_transport;
CREATE TEMP TABLE jobs_handovers_kept AS SELECT * FROM jobs_handovers;
DROP TABLE jobs_handovers;
""" + made.replace(old, f"CHECK ({transports})") + """
INSERT INTO jobs_handovers SELECT * FROM jobs_handovers_kept;
DROP TABLE jobs_handovers_kept;
"""


_UNTRANSMITTED_STEP_7 = STEP_7.up[STEP_7.up.index("CREATE TRIGGER jobs_untransmitted_before_any_transmission"):]
_UNTRANSMITTED_STEP_8 = _UNTRANSMITTED_STEP_7.replace(
    "d.settled IS NOT 'ineligible'", "d.settled NOT IN ('ineligible', 'relay_busy', 'relay_refused')")
assert _UNTRANSMITTED_STEP_8 != _UNTRANSMITTED_STEP_7

STEP_8 = Step(
    8,
    up="""
CREATE TABLE jobs_relays (
    delivery_seq INTEGER PRIMARY KEY REFERENCES jobs_deliveries (seq),
    gateway      TEXT    NOT NULL,
    request_seq  INTEGER NOT NULL UNIQUE,  -- 'rq-' || request_seq: the rf.request's own id
    job_number   INTEGER NOT NULL CHECK (job_number BETWEEN 1 AND 4294967294)
);
CREATE INDEX jobs_relays_gateway ON jobs_relays (gateway, job_number);
CREATE TRIGGER jobs_relay_is_of_its_delivery BEFORE INSERT ON jobs_relays
WHEN NOT EXISTS (SELECT 1 FROM jobs_deliveries d WHERE d.seq = NEW.delivery_seq AND d.kind = 'lora_relay'
                 AND d.via = NEW.gateway AND d.settled IS NULL AND d.transport_accepted IS NULL)
  OR EXISTS (SELECT 1 FROM jobs_requests r WHERE r.request_seq = NEW.request_seq)
BEGIN
    SELECT RAISE(ABORT, 'jobs_relay_is_of_its_delivery');
END;
CREATE TRIGGER jobs_relay_numbers_increase BEFORE INSERT ON jobs_relays
WHEN NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_relays WHERE gateway = NEW.gateway), 0)
  OR NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_attempts WHERE device = NEW.gateway), 0)
  OR NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_controls WHERE device = NEW.gateway), 0)
BEGIN
    SELECT RAISE(ABORT, 'jobs_job_number_not_increasing');
END;
CREATE TRIGGER jobs_relay_is_fixed BEFORE UPDATE ON jobs_relays
BEGIN
    SELECT RAISE(ABORT, 'jobs_relay_is_fixed');
END;
""" + _handovers("transport IN ('broker', 'relay') OR transport GLOB 'hold:?*'") + """
DROP TRIGGER jobs_untransmitted_before_any_transmission;
""" + _UNTRANSMITTED_STEP_8,
    down="""
DROP TRIGGER jobs_untransmitted_before_any_transmission;
""" + _UNTRANSMITTED_STEP_7 + _handovers("transport = 'broker' OR transport GLOB 'hold:?*'").replace(
        "SELECT * FROM jobs_handovers;", "SELECT * FROM jobs_handovers WHERE transport IS NOT 'relay';") + """
DROP TRIGGER jobs_relay_is_fixed;
DROP TRIGGER jobs_relay_numbers_increase;
DROP TRIGGER jobs_relay_is_of_its_delivery;
DROP INDEX jobs_relays_gateway;
DROP TABLE jobs_relays;
""",
)

STEP_9 = Step(
    9,
    up="""
CREATE TABLE jobs_reboots (
    job_seq     INTEGER PRIMARY KEY REFERENCES jobs_jobs (seq),
    acked_at    INTEGER,
    boot_before INTEGER CHECK (boot_before >= 0),
    asked_at    INTEGER,
    no_evidence INTEGER NOT NULL DEFAULT 0 CHECK (no_evidence >= 0),
    boot_after  INTEGER CHECK (boot_after IS NULL OR (boot_before IS NOT NULL AND boot_after > boot_before)),
    CHECK (boot_before IS NULL OR acked_at IS NOT NULL)
);
CREATE TRIGGER jobs_reboot_baseline_is_fixed BEFORE UPDATE OF job_seq, acked_at, boot_before ON jobs_reboots
WHEN OLD.acked_at IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'jobs_reboot_baseline_is_fixed');
END;
CREATE TRIGGER jobs_reboot_succeeds_by_its_return BEFORE UPDATE OF state ON jobs_jobs
WHEN NEW.state = 'succeeded' AND EXISTS (SELECT 1 FROM jobs_reboots WHERE job_seq = NEW.seq AND boot_after IS NULL)
BEGIN
    SELECT RAISE(ABORT, 'jobs_reboot_not_returned');
END;
CREATE TABLE jobs_hellos (
    request_seq INTEGER PRIMARY KEY,
    job_seq     INTEGER NOT NULL REFERENCES jobs_reboots (job_seq),
    asked_at    INTEGER NOT NULL
);
CREATE TRIGGER jobs_hello_is_fixed BEFORE UPDATE ON jobs_hellos
BEGIN
    SELECT RAISE(ABORT, 'jobs_hello_is_fixed');
END;
""",
    down="""
DROP TRIGGER jobs_hello_is_fixed;
DROP TABLE jobs_hellos;
DROP TRIGGER jobs_reboot_succeeds_by_its_return;
DROP TRIGGER jobs_reboot_baseline_is_fixed;
DROP TABLE jobs_reboots;
""",
)

STEPS = STEPS + (STEP_7, STEP_8, STEP_9)


_UNNUMBERED_OPS = "IN ('deployment.authority_update', 'deployment.get')"


def _number_fits_its_op(fits: str) -> str:
    return f"""
DROP TRIGGER jobs_request_number_fits_its_op;
DROP TRIGGER jobs_attempt_number_fits_its_op;
CREATE TRIGGER jobs_attempt_number_fits_its_op BEFORE INSERT ON jobs_attempts
WHEN (NEW.job_number IS NULL) IS NOT (COALESCE(json_extract((SELECT command FROM jobs_jobs WHERE seq = NEW.job_seq),
                                                           '$.op'), '') {fits})
BEGIN
    SELECT RAISE(ABORT, 'jobs_job_number_and_op');
END;
CREATE TRIGGER jobs_request_number_fits_its_op BEFORE INSERT ON jobs_requests
WHEN (NEW.job_number IS NULL) IS NOT (COALESCE(json_extract(NEW.command, '$.op'), '') {fits})
BEGIN
    SELECT RAISE(ABORT, 'jobs_job_number_and_op');
END;
"""


STEP_10 = Step(
    10,
    up=_number_fits_its_op(_UNNUMBERED_OPS),
    down="""
CREATE TABLE jobs_no_open_read (n INTEGER CHECK (n = 0));
INSERT INTO jobs_no_open_read SELECT count(*) FROM jobs_jobs
 WHERE state IN ('accepted', 'dispatched', 'running') AND json_extract(command, '$.op') = 'deployment.get';
DROP TABLE jobs_no_open_read;
""" + _number_fits_its_op(f"= '{_UNNUMBERED_OP}'"),
)

STEPS = STEPS + (STEP_10,)
