"""The custody module's schema steps, in order (``mecon_core.migrations``).

Step 1: the custody record of an identity, its wrapped copy, the key-encryption key generations, the identity jobs the
core made and the audit log. Step 2: the nonces and the exports it accepted (the acceptance of an export). Step 3: the
import key (Issue #18): its public key, and its private half wrapped under the KEK until it is destroyed. The schema
holds the rules no code path may skip:

- No column of any table can hold plain key material. The record holds the identity's public key only (32 bytes as
  43 base64url characters). The copy is in ``custody_wraps`` as a ChaCha20-Poly1305 ciphertext of exactly
  80 bytes (the 64-byte expanded key and the 16-byte tag) under a 12-byte nonce, so a 64-byte plaintext does not fit.
- A copy exists only for a record that has a public key and is not ended; an end deletes the copy.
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
)
