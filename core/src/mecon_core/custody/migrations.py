"""The custody module's schema steps, in order (``mecon_core.migrations``).

Step 1: the custody record of an identity, its wrapped copy, the key-encryption key generations, the identity jobs the
core made and the audit log. Step 2: the nonces and the exports it accepted (the acceptance of an export). Step 3: the
import key (Issue #18): its public key, and its private half wrapped under the KEK until it is destroyed. Step 4: the
use counts and the end of custody. It depends on the devices step: a trigger on ``devices_assignments`` ends custody in
the statement that ends an assignment (``ic-follows-assignment``). The schema holds the rules no code path may skip:

- No column of any table can hold plain key material. The record holds the identity's public key only (32 bytes as
  43 base64url characters). The copy is in ``custody_wraps`` as a ChaCha20-Poly1305 ciphertext of exactly
  80 bytes (the 64-byte expanded key and the 16-byte tag) under a 12-byte nonce, so a 64-byte plaintext does not fit.
- A copy exists only for a record that has a public key and is not ended; an end deletes the copy.
- An end is one insert into the view ``custody_end_requests``, whose trigger audits it, deletes the wrap and marks the
  record ``ended``, whole or not at all. Every assignment end makes one, whatever code ends the assignment.
- A state is one of the contract's five; an assignment has at most one record; one KEK generation is current.
- An audit entry has the audit schema's columns and no more: ids, fingerprints and codes, never a key, a sealed value,
  a KEK or a nonce.
"""
from __future__ import annotations

from ..migrations import Step

STEPS: tuple[Step, ...] = (
    Step(
        1,
        up="""
CREATE TABLE custody_records (
    identity_id         TEXT    PRIMARY KEY CHECK (identity_id GLOB 'idn_*' AND length(identity_id) BETWEEN 12 AND 68),
    device_id           TEXT    NOT NULL CHECK (length(device_id) BETWEEN 1 AND 64),
    user_id             TEXT    NOT NULL CHECK (length(user_id) >= 1),
    assignment_event_id TEXT    NOT NULL,
    assignment_lamport  INTEGER NOT NULL CHECK (assignment_lamport >= 1),
    may_send            INTEGER NOT NULL CHECK (may_send IN (0, 1)),
    state               TEXT    NOT NULL CHECK (state IN ('pending', 'held', 'suspended', 'unavailable', 'ended')),
    identity_public_key TEXT    CHECK (identity_public_key IS NULL OR length(identity_public_key) = 43),
    accepted_job_id     TEXT,
    created_at          INTEGER NOT NULL,
    state_changed_at    INTEGER NOT NULL,
    UNIQUE (device_id, assignment_lamport),
    CHECK ((state = 'pending') = (identity_public_key IS NULL) OR state = 'ended')
);
CREATE INDEX custody_records_device ON custody_records (device_id, assignment_lamport);
CREATE TABLE custody_keks (
    generation INTEGER PRIMARY KEY CHECK (generation >= 1),
    state      TEXT    NOT NULL CHECK (state IN ('current', 'retired', 'destroyed')),
    created_at INTEGER NOT NULL,
    changed_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX custody_keks_one_current ON custody_keks (state) WHERE state = 'current';
CREATE TABLE custody_wraps (
    identity_id TEXT    PRIMARY KEY REFERENCES custody_records (identity_id),
    generation  INTEGER NOT NULL REFERENCES custody_keks (generation),
    nonce       BLOB    NOT NULL CHECK (length(nonce) = 12),
    wrapped     BLOB    NOT NULL CHECK (length(wrapped) = 80)
);
CREATE TRIGGER custody_wraps_need_a_held_record BEFORE INSERT ON custody_wraps
WHEN NOT EXISTS (SELECT 1 FROM custody_records WHERE identity_id = NEW.identity_id
                 AND identity_public_key IS NOT NULL AND state NOT IN ('pending', 'ended'))
BEGIN
    SELECT RAISE(ABORT, 'no_copy_for_this_record');
END;
CREATE TABLE custody_jobs (
    job_number          INTEGER PRIMARY KEY,
    device_id           TEXT    NOT NULL,
    identity_id         TEXT    NOT NULL REFERENCES custody_records (identity_id),
    assignment_event_id TEXT    NOT NULL,
    assignment_lamport  INTEGER NOT NULL,
    created_at          INTEGER NOT NULL,
    UNIQUE (identity_id)
);
CREATE TABLE custody_audit (
    seq                             INTEGER PRIMARY KEY,
    at                              INTEGER NOT NULL,
    instance_id                     TEXT    NOT NULL,
    actor                           TEXT    NOT NULL,
    kind                            TEXT    NOT NULL CHECK (kind IN ('export_accepted', 'export_refused', 'custody_held',
                                    'custody_unavailable', 'kek_rotated')),
    identity_id                     TEXT,
    identity_public_key_fingerprint TEXT,
    device_id                       TEXT,
    assignment_event_id             TEXT,
    assignment_lamport              INTEGER,
    job_id                          TEXT,
    code                            TEXT,
    kek_generation                  TEXT,
    retired_kek_generation          TEXT
);
CREATE TRIGGER custody_audit_is_history_u BEFORE UPDATE ON custody_audit BEGIN SELECT RAISE(ABORT, 'audit_is_history'); END;
CREATE TRIGGER custody_audit_is_history_d BEFORE DELETE ON custody_audit BEGIN SELECT RAISE(ABORT, 'audit_is_history'); END;
""",
        down="""
DROP TABLE custody_audit;
DROP TABLE custody_jobs;
DROP TABLE custody_wraps;
DROP TABLE custody_keks;
DROP TABLE custody_records;
""",
    ),
    Step(
        2,
        up="""
CREATE TABLE custody_nonces (
    device_id TEXT    NOT NULL,
    nonce     TEXT    NOT NULL,
    at        INTEGER NOT NULL,
    PRIMARY KEY (device_id, nonce)
) WITHOUT ROWID;
CREATE TABLE custody_exports (
    digest      TEXT    PRIMARY KEY CHECK (length(digest) = 64),
    identity_id TEXT    NOT NULL REFERENCES custody_records (identity_id),
    at          INTEGER NOT NULL
) WITHOUT ROWID;
""",
        down="""
DROP TABLE custody_exports;
DROP TABLE custody_nonces;
""",
    ),
    Step(
        3,
        up="""
CREATE TABLE custody_import_keys (
    key_number   INTEGER PRIMARY KEY,
    public_key   TEXT    NOT NULL UNIQUE CHECK (length(public_key) = 43),
    state        TEXT    NOT NULL CHECK (state IN ('active', 'destroyed')),
    generation   INTEGER REFERENCES custody_keks (generation),
    nonce        BLOB    CHECK (nonce IS NULL OR length(nonce) = 12),
    wrapped      BLOB    CHECK (wrapped IS NULL OR length(wrapped) = 48),
    created_at   INTEGER NOT NULL,
    destroyed_at INTEGER,
    CHECK ((state = 'active') = (wrapped IS NOT NULL)),
    CHECK ((wrapped IS NULL) = (nonce IS NULL) AND (wrapped IS NULL) = (generation IS NULL)),
    CHECK ((state = 'destroyed') = (destroyed_at IS NOT NULL))
);
CREATE UNIQUE INDEX custody_import_keys_one_active ON custody_import_keys (state) WHERE state = 'active';
""",
        down="""
DROP TABLE custody_import_keys;
""",
    ),
    Step(
        4,
        up="""
ALTER TABLE custody_records ADD COLUMN instance_id TEXT;
UPDATE custody_records SET instance_id = coalesce(
    (SELECT a.instance_id FROM custody_audit a WHERE a.identity_id = custody_records.identity_id LIMIT 1),
    substr(assignment_event_id, 1, instr(assignment_event_id, ':') - 1));
CREATE TABLE custody_audit_new (
    seq                             INTEGER PRIMARY KEY,
    at                              INTEGER NOT NULL,
    instance_id                     TEXT    NOT NULL,
    actor                           TEXT    NOT NULL,
    kind                            TEXT    NOT NULL CHECK (kind IN ('export_accepted', 'export_refused', 'custody_held',
                                    'custody_unavailable', 'kek_rotated',
                                    'custody_ended')),
    identity_id                     TEXT,
    identity_public_key_fingerprint TEXT,
    device_id                       TEXT,
    assignment_event_id             TEXT,
    assignment_lamport              INTEGER,
    job_id                          TEXT,
    code                            TEXT,
    kek_generation                  TEXT,
    retired_kek_generation          TEXT,
    ended_by                        TEXT    CHECK (ended_by IS NULL OR ended_by IN ('unassign', 'remove', 'revoke',
                                    'report_lost', 'system_unassign', 'no_assignment_after_recovery',
                                    'node_key_revoked')),
    CHECK ((kind = 'custody_ended') = (ended_by IS NOT NULL))
);
INSERT INTO custody_audit_new (seq, at, instance_id, actor, kind, identity_id, identity_public_key_fingerprint, device_id,
    assignment_event_id, assignment_lamport, job_id, code, kek_generation, retired_kek_generation)
    SELECT seq, at, instance_id, actor, kind, identity_id, identity_public_key_fingerprint, device_id,
    assignment_event_id, assignment_lamport, job_id, code, kek_generation, retired_kek_generation FROM custody_audit;
DROP TABLE custody_audit;
ALTER TABLE custody_audit_new RENAME TO custody_audit;
CREATE TRIGGER custody_audit_is_history_u BEFORE UPDATE ON custody_audit BEGIN SELECT RAISE(ABORT, 'audit_is_history'); END;
CREATE TRIGGER custody_audit_is_history_d BEFORE DELETE ON custody_audit BEGIN SELECT RAISE(ABORT, 'audit_is_history'); END;
CREATE TABLE custody_use_counts (
    identity_id TEXT    NOT NULL REFERENCES custody_records (identity_id),
    use         TEXT    NOT NULL CHECK (use IN ('decrypt', 'send')),
    day         TEXT    NOT NULL CHECK (length(day) = 10),
    count       INTEGER NOT NULL CHECK (count >= 1),
    last_at     INTEGER NOT NULL,
    PRIMARY KEY (identity_id, use, day)
) WITHOUT ROWID;
CREATE VIEW custody_end_requests AS
    SELECT NULL AS device_id, NULL AS lamport, NULL AS ended_by, NULL AS actor, NULL AS at WHERE 0;
CREATE TRIGGER custody_end INSTEAD OF INSERT ON custody_end_requests
BEGIN
    INSERT INTO custody_audit (at, instance_id, actor, kind, identity_id, device_id, ended_by)
        SELECT NEW.at, instance_id,
               CASE WHEN NEW.actor GLOB 'usr_*' THEN NEW.actor WHEN NEW.actor GLOB 'acc_*' THEN 'usr_' || NEW.actor
                    ELSE 'system' END,
               'custody_ended', identity_id, device_id, NEW.ended_by
          FROM custody_records WHERE device_id = NEW.device_id AND state != 'ended' AND (NEW.lamport IS NULL OR assignment_lamport = NEW.lamport);
    DELETE FROM custody_wraps WHERE identity_id IN (SELECT identity_id FROM custody_records WHERE device_id = NEW.device_id AND state != 'ended' AND (NEW.lamport IS NULL OR assignment_lamport = NEW.lamport));
    UPDATE custody_records SET state = 'ended', state_changed_at = NEW.at WHERE device_id = NEW.device_id AND state != 'ended' AND (NEW.lamport IS NULL OR assignment_lamport = NEW.lamport);
END;
CREATE TRIGGER custody_end_with_assignment AFTER UPDATE OF ended_at ON devices_assignments
WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL
BEGIN
    INSERT INTO custody_end_requests (device_id, ended_by, actor, at)
        VALUES (NEW.device_id,
                CASE NEW.end_reason WHEN 'account_disabled' THEN 'system_unassign' ELSE 'unassign' END,
                NEW.ended_by, NEW.ended_at);
END;
INSERT INTO custody_end_requests (device_id, lamport, ended_by, actor, at)
    SELECT r.device_id, r.assignment_lamport,
           CASE a.end_reason WHEN 'account_disabled' THEN 'system_unassign' ELSE 'unassign' END, a.ended_by, a.ended_at
      FROM custody_records r JOIN devices_assignments a ON a.rowid = r.assignment_lamport AND a.device_id = r.device_id
     WHERE a.ended_at IS NOT NULL AND r.state != 'ended';
""",
        down="""
DROP TRIGGER custody_end_with_assignment;
DROP TRIGGER custody_end;
DROP VIEW custody_end_requests;
DROP TABLE custody_use_counts;
CREATE TABLE custody_audit_old (
    seq                             INTEGER PRIMARY KEY,
    at                              INTEGER NOT NULL,
    instance_id                     TEXT    NOT NULL,
    actor                           TEXT    NOT NULL,
    kind                            TEXT    NOT NULL CHECK (kind IN ('export_accepted', 'export_refused', 'custody_held',
                                    'custody_unavailable', 'kek_rotated')),
    identity_id                     TEXT,
    identity_public_key_fingerprint TEXT,
    device_id                       TEXT,
    assignment_event_id             TEXT,
    assignment_lamport              INTEGER,
    job_id                          TEXT,
    code                            TEXT,
    kek_generation                  TEXT,
    retired_kek_generation          TEXT
);
INSERT INTO custody_audit_old (seq, at, instance_id, actor, kind, identity_id, identity_public_key_fingerprint, device_id,
    assignment_event_id, assignment_lamport, job_id, code, kek_generation, retired_kek_generation)
    SELECT seq, at, instance_id, actor, kind, identity_id, identity_public_key_fingerprint, device_id,
    assignment_event_id, assignment_lamport, job_id, code, kek_generation, retired_kek_generation FROM custody_audit WHERE kind != 'custody_ended';
DROP TABLE custody_audit;
ALTER TABLE custody_audit_old RENAME TO custody_audit;
CREATE TRIGGER custody_audit_is_history_u BEFORE UPDATE ON custody_audit BEGIN SELECT RAISE(ABORT, 'audit_is_history'); END;
CREATE TRIGGER custody_audit_is_history_d BEFORE DELETE ON custody_audit BEGIN SELECT RAISE(ABORT, 'audit_is_history'); END;
ALTER TABLE custody_records DROP COLUMN instance_id;
""",
    ),
)
