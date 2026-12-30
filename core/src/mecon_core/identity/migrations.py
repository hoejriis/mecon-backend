"""The identity module's schema steps, in order (``mecon_core.migrations``).

Step 1: accounts (with ``disabled_at`` and ``delete_after``), login requests (magic links with their confirmation
code, invitations and printed sign-in links), sessions (each with a random ``session_ref`` apart from its credential
hash), the revocation feed's table, the persisted mail counter and the audit log of operator changes. No credential,
link token or confirmation code is stored in clear: a credential or token only as its sha256, a code only as an HMAC
under the key named by ``identity.hmac_key_file``.

A trigger ends every live session of an account whose Instance Admin flag or state changes, and puts each on the
revocation feed, whatever code path made the change.

Step 2 (endpoint discovery, ``contracts/endpoint-discovery/v1``, Issue #177): ``identity_sessions.exchanged`` marks a
session an exchange created (0 for every earlier row and every sign-in), and ``identity_grants_seen`` is the replay
record of accepted grants: one row per (issuer, ``jti``), kept until the grant's ``exp`` plus the clock skew has passed
and then swept. The ``jti`` is a random identifier of the grant, not a credential, and no grant is stored.

Step 3 (native push tokens, Reader API draft 28, Issue #197): ``identity_native_push`` holds the platform push tokens
a signed-in app registered, one per session and installation (the ``app_id`` and ``environment`` of the registration)
and one holder per token. A row is bound to its session and its account: it goes with the session (a trigger on the
session's ``ended_at``, so logout, revocation, expiry and an account's disabling all remove it, whatever code path
ended the session) and with the account (``ON DELETE CASCADE``). It holds no message content: only the token, the
installation and the time. The token is the one column the sender (a later piece of work) must read back.

Step 4 (Web Push, Issue #543): ``identity_web_push`` holds the browsers' push subscriptions, one owner per endpoint. It
goes with its session and its account in the same two ways. The endpoint and the two keys are stored in clear, because a
push is encrypted with them; they read nothing. ``identity_web_push_prefs`` holds what each account is pushed.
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
    updated_at     INTEGER NOT NULL,
    disabled_at    INTEGER,
    delete_after   INTEGER
);
CREATE TABLE identity_login_requests (
    request_id    TEXT    PRIMARY KEY,
    kind          TEXT    NOT NULL CHECK (kind IN ('login', 'signin', 'invite')),
    account_id    TEXT    REFERENCES identity_accounts (account_id) ON DELETE CASCADE,
    token_hash    TEXT    UNIQUE,
    created_at    INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL,
    used_at       INTEGER,
    approved_at   INTEGER,
    code_hash     TEXT,
    code_attempts INTEGER NOT NULL DEFAULT 0,
    dead_at       INTEGER,
    delivered_at  INTEGER
);
CREATE INDEX identity_login_requests_expires ON identity_login_requests (expires_at);
CREATE INDEX identity_login_requests_account ON identity_login_requests (account_id);
CREATE TABLE identity_sessions (
    session_id      TEXT    PRIMARY KEY,
    session_ref     TEXT    NOT NULL UNIQUE,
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
    seq         INTEGER PRIMARY KEY,  -- the newest row is never pruned, so a new seq is always above every old one
    session_ref TEXT    NOT NULL,
    reason      TEXT    NOT NULL CHECK (reason IN ('revoked', 'expired')),
    at          INTEGER NOT NULL
);
CREATE TABLE identity_counters (
    name         TEXT    PRIMARY KEY,
    window_start INTEGER NOT NULL,
    count        INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE identity_audit (
    seq    INTEGER PRIMARY KEY,
    at     INTEGER NOT NULL,
    actor  TEXT    NOT NULL,
    action TEXT    NOT NULL,
    target TEXT    NOT NULL,
    detail TEXT    NOT NULL
);
CREATE TRIGGER identity_accounts_end_sessions AFTER UPDATE OF instance_admin, state ON identity_accounts
WHEN OLD.instance_admin IS NOT NEW.instance_admin OR OLD.state IS NOT NEW.state
BEGIN
    INSERT INTO identity_revocations (session_ref, reason, at)
        SELECT session_ref, 'revoked', NEW.updated_at FROM identity_sessions
        WHERE account_id = NEW.account_id AND ended_at IS NULL ORDER BY created_at;
    UPDATE identity_sessions SET ended_at = NEW.updated_at, end_reason = 'revoked'
        WHERE account_id = NEW.account_id AND ended_at IS NULL;
END;
""",
        down="""
DROP TRIGGER identity_accounts_end_sessions;
DROP TABLE identity_audit;
DROP TABLE identity_counters;
DROP TABLE identity_revocations;
DROP INDEX identity_sessions_live_expiry;
DROP INDEX identity_sessions_account;
DROP TABLE identity_sessions;
DROP INDEX identity_login_requests_account;
DROP INDEX identity_login_requests_expires;
DROP TABLE identity_login_requests;
DROP TABLE identity_accounts;
""",
    ),
    Step(
        2,
        up="""
ALTER TABLE identity_sessions ADD COLUMN exchanged INTEGER NOT NULL DEFAULT 0 CHECK (exchanged IN (0, 1));
CREATE TABLE identity_grants_seen (
    issuer     TEXT    NOT NULL,
    jti        TEXT    NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (issuer, jti)
) WITHOUT ROWID;
CREATE INDEX identity_grants_seen_expiry ON identity_grants_seen (expires_at);
""",
        down="""
DROP INDEX identity_grants_seen_expiry;
DROP TABLE identity_grants_seen;
ALTER TABLE identity_sessions DROP COLUMN exchanged;
""",
    ),
    Step(
        3,
        up="""
CREATE TABLE identity_native_push (
    registration_id INTEGER PRIMARY KEY,
    account_id      TEXT    NOT NULL REFERENCES identity_accounts (account_id) ON DELETE CASCADE,
    session_id      TEXT    NOT NULL REFERENCES identity_sessions (session_id) ON DELETE CASCADE,
    platform        TEXT    NOT NULL CHECK (platform = 'apns'),
    app_id          TEXT    NOT NULL CHECK (length(app_id) BETWEEN 1 AND 155),
    environment     TEXT    NOT NULL CHECK (environment IN ('production', 'sandbox')),
    token           TEXT    NOT NULL CHECK (length(token) BETWEEN 64 AND 200),
    registered_at   INTEGER NOT NULL,
    UNIQUE (session_id, platform, app_id, environment),
    UNIQUE (platform, app_id, environment, token)
);
CREATE INDEX identity_native_push_account ON identity_native_push (account_id);
CREATE TRIGGER identity_native_push_session_end AFTER UPDATE OF ended_at ON identity_sessions
WHEN NEW.ended_at IS NOT NULL
BEGIN
    DELETE FROM identity_native_push WHERE session_id = NEW.session_id;
END;
""",
        down="""
DROP TRIGGER identity_native_push_session_end;
DROP INDEX identity_native_push_account;
DROP TABLE identity_native_push;
""",
    ),
    Step(
        4,
        up="""
CREATE TABLE identity_web_push (
    seq               INTEGER PRIMARY KEY,
    subscription_id   TEXT    NOT NULL UNIQUE,
    account_id        TEXT    NOT NULL REFERENCES identity_accounts (account_id) ON DELETE CASCADE,
    session_id        TEXT    NOT NULL REFERENCES identity_sessions (session_id) ON DELETE CASCADE,
    host              TEXT    NOT NULL,
    target            TEXT    NOT NULL CHECK (length(target) BETWEEN 1 AND 2048),
    p256dh            TEXT    NOT NULL CHECK (length(p256dh) = 87),
    auth              TEXT    NOT NULL CHECK (length(auth) = 22),
    key_id            TEXT    NOT NULL,
    expiration_ms     INTEGER,
    created_at        INTEGER NOT NULL,
    last_delivered_at INTEGER,
    UNIQUE (host, target)
);
CREATE INDEX identity_web_push_account ON identity_web_push (account_id);
CREATE INDEX identity_web_push_session ON identity_web_push (session_id);
CREATE TABLE identity_web_push_prefs (
    account_id TEXT    PRIMARY KEY REFERENCES identity_accounts (account_id) ON DELETE CASCADE,
    direct     INTEGER NOT NULL CHECK (direct IN (0, 1)),
    channels   INTEGER NOT NULL CHECK (channels IN (0, 1)),
    muted      TEXT    NOT NULL,
    revision   INTEGER NOT NULL CHECK (revision > 0)
) WITHOUT ROWID;
CREATE TRIGGER identity_web_push_session_end AFTER UPDATE OF ended_at ON identity_sessions
WHEN NEW.ended_at IS NOT NULL
BEGIN
    DELETE FROM identity_web_push WHERE session_id = NEW.session_id;
END;
""",
        down="""
DROP TRIGGER identity_web_push_session_end;
DROP TABLE identity_web_push_prefs;
DROP INDEX identity_web_push_session;
DROP INDEX identity_web_push_account;
DROP TABLE identity_web_push;
""",
    ),
)
