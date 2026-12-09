"""The identity module's schema steps, in order (``mecon_core.migrations``).

Step 1: accounts, login requests (magic links, invitations and sign-in links), sessions, the revocation feed's table
and the module's own key (the CSRF derivation key). No credential or link token is stored in clear: only its sha256.
"""
from __future__ import annotations

from ..migrations import Step

STEPS: tuple[Step, ...] = (
    Step(
        1,
        up="""
CREATE TABLE identity_accounts (
    account_id     TEXT    PRIMARY KEY,
    address        TEXT    NOT NULL UNIQUE,
    display_name   TEXT    NOT NULL,
    instance_admin INTEGER NOT NULL CHECK (instance_admin IN (0, 1)),
    state          TEXT    NOT NULL CHECK (state IN ('invited', 'active', 'disabled')),
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
);
CREATE TABLE identity_login_requests (
    request_id   TEXT    PRIMARY KEY,
    kind         TEXT    NOT NULL CHECK (kind IN ('login', 'signin', 'invite')),
    account_id   TEXT    REFERENCES identity_accounts (account_id) ON DELETE CASCADE,
    token_hash   TEXT    UNIQUE,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    used_at      INTEGER,
    approved_at  INTEGER,
    delivered_at INTEGER
);
CREATE INDEX identity_login_requests_expires ON identity_login_requests (expires_at);
CREATE TABLE identity_sessions (
    session_id      TEXT    PRIMARY KEY,
    account_id      TEXT    NOT NULL REFERENCES identity_accounts (account_id) ON DELETE CASCADE,
    credential_hash TEXT    NOT NULL UNIQUE,
    created_at      INTEGER NOT NULL,
    expires_at      INTEGER NOT NULL,
    ended_at        INTEGER,
    end_reason      TEXT    CHECK (end_reason IN ('revoked', 'expired'))
);
CREATE INDEX identity_sessions_account ON identity_sessions (account_id);
CREATE INDEX identity_sessions_live_expiry ON identity_sessions (expires_at) WHERE ended_at IS NULL;
CREATE TABLE identity_revocations (
    seq        INTEGER PRIMARY KEY,  -- the newest row is never pruned, so a new seq is always above every old one
    session_id TEXT    NOT NULL,
    reason     TEXT    NOT NULL CHECK (reason IN ('revoked', 'expired')),
    at         INTEGER NOT NULL
);
CREATE TABLE identity_keys (
    name       TEXT    PRIMARY KEY,
    value      BLOB    NOT NULL,
    created_at INTEGER NOT NULL
) WITHOUT ROWID;
""",
        down="""
DROP TABLE identity_keys;
DROP TABLE identity_revocations;
DROP INDEX identity_sessions_live_expiry;
DROP INDEX identity_sessions_account;
DROP TABLE identity_sessions;
DROP INDEX identity_login_requests_expires;
DROP TABLE identity_login_requests;
DROP TABLE identity_accounts;
""",
    ),
)
