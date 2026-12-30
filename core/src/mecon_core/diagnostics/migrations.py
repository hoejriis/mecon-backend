"""The diagnostics module's schema steps, in order (``mecon_core.migrations``).

Step 1: ``diagnostics_batches``, one row per accepted batch (the account and the session that sent it and when the core
received it), and ``diagnostics_records``, its records. Both go with the account, and a batch's records go with it.
``session_ref`` is what the hourly limit counts by; it is a reference, not a credential, and may outlive its session.
``at_ms`` is the record's own ``at`` as milliseconds since 1970 (the app's clock); ``received_at`` is the core's.

Step 2: ``diagnostics_audit``, the module's audit log (admin-api ``AuditEntry``): who read which account's records or
access lines, and when; never a filter or a record. An entry is never changed or removed (triggers refuse both), so it
outlives the account it names and holds no reference to it.
"""
from __future__ import annotations

from ..migrations import Step

STEPS: tuple[Step, ...] = (
    Step(
        1,
        up="""
CREATE TABLE diagnostics_batches (
    batch_id    INTEGER PRIMARY KEY,
    account_id  TEXT    NOT NULL REFERENCES identity_accounts (account_id) ON DELETE CASCADE,
    session_ref TEXT    NOT NULL,
    received_at INTEGER NOT NULL
);
CREATE INDEX diagnostics_batches_account ON diagnostics_batches (account_id, received_at);
CREATE INDEX diagnostics_batches_session ON diagnostics_batches (session_ref, received_at);
CREATE INDEX diagnostics_batches_received ON diagnostics_batches (received_at);
CREATE TABLE diagnostics_records (
    batch_id    INTEGER NOT NULL REFERENCES diagnostics_batches (batch_id) ON DELETE CASCADE,
    seq         INTEGER NOT NULL,
    at_ms       INTEGER NOT NULL,
    kind        TEXT    NOT NULL CHECK (kind IN ('phase', 'request', 'stall', 'error')),
    path        TEXT    NOT NULL,
    status      INTEGER,
    duration_ms INTEGER NOT NULL,
    error_class TEXT,
    request_id  TEXT,
    app_version TEXT    NOT NULL,
    app_build   TEXT    NOT NULL,
    PRIMARY KEY (batch_id, seq)
) WITHOUT ROWID;
""",
        down="""
DROP TABLE diagnostics_records;
DROP INDEX diagnostics_batches_received;
DROP INDEX diagnostics_batches_session;
DROP INDEX diagnostics_batches_account;
DROP TABLE diagnostics_batches;
""",
    ),
    Step(
        2,
        up="""
CREATE TABLE diagnostics_audit (
    seq        INTEGER PRIMARY KEY,
    at         INTEGER NOT NULL CHECK (at >= 0),
    actor_id   TEXT    NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
    action     TEXT    NOT NULL CHECK (action IN ('diagnostics_read', 'requests_read')),
    scope      TEXT    NOT NULL CHECK (scope = 'account'),
    subject_id TEXT    NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 128)
);
CREATE TRIGGER diagnostics_audit_no_update BEFORE UPDATE ON diagnostics_audit
BEGIN
    SELECT RAISE(ABORT, 'an audit entry is never changed');
END;
CREATE TRIGGER diagnostics_audit_no_delete BEFORE DELETE ON diagnostics_audit
BEGIN
    SELECT RAISE(ABORT, 'an audit entry is never removed');
END;
""",
        down="""
DROP TRIGGER diagnostics_audit_no_delete;
DROP TRIGGER diagnostics_audit_no_update;
DROP TABLE diagnostics_audit;
""",
    ),
)
