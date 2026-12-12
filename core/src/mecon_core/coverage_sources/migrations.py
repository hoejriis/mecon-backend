"""The coverage sources module's schema steps, in order (``mecon_core.migrations``).

Step 1: a person's own sources, their ``native`` credentials, their consent records and the keys that replay an issuing
request. It depends on the identity step (accounts and the identity audit log). The schema holds the rules no code path
may skip:

- A credential is stored with the sha256 of its value only (64 lowercase hex digits), never the value.
- A source holds at most one credential that is not revoked (a unique index): a rotation revokes the previous one in
  the transaction that adds the next. A revocation is final (a trigger refuses to change it).
- A consent record is never edited except to withdraw it; a source's consent is its newest record.
- ``coverage_sources_v_authority`` is the module's public SQL: one row per credential with its source's state and its
  source's current consent, which the coverage service reads (read only) to decide an upload. It holds no value.
- Disabling an account (the identity audit entry, action ``disable``) revokes every credential of the sources the
  account owns, in the same transaction (reason ``account_disabled``), so an upload is refused at once. Disabling is
  not deleting: consent is untouched, the sources stay active and nothing is deleted. ``retire_account`` is the
  deletion: it withdraws consent with deletion, revokes the credentials and retires the sources. No trigger calls it;
  the code that deletes an account (at ``delete_after``) will.
"""
from __future__ import annotations

from ..db import statements
from ..migrations import Step

_REASONS = "'revoked', 'rotated', 'retired', 'account_disabled'"


def revoke_credentials_statement(account: str, at: str) -> str:
    """The statement a disable runs (the trigger): every live credential of the account's active sources is revoked."""
    mine = f"SELECT source_id FROM coverage_sources_sources WHERE owner_id = {account} AND state = 'active'"
    return statements(f"""
UPDATE coverage_sources_credentials SET revoked_at = {at}, revoked_reason = 'account_disabled'
 WHERE revoked_at IS NULL AND source_id IN ({mine});
""")[0]


def retire_account_statements(account: str, at: str) -> list[str]:
    """The three statements that retire every source of an account (the deletion), with ``account`` and ``at`` as SQL
    expressions (``:account`` and ``:at`` when run by ``retire_account``)."""
    mine = f"SELECT source_id FROM coverage_sources_sources WHERE owner_id = {account} AND state = 'active'"
    return statements(f"""
UPDATE coverage_sources_consents
   SET withdrawn_at = COALESCE(withdrawn_at, {at}), withdrawn_with_deletion = 1
 WHERE seq IN (SELECT max(seq) FROM coverage_sources_consents WHERE source_id IN ({mine}) GROUP BY source_id)
   AND withdrawn_with_deletion IS NOT 1;
UPDATE coverage_sources_credentials SET revoked_at = {at}, revoked_reason = 'account_disabled'
 WHERE revoked_at IS NULL AND source_id IN ({mine});
UPDATE coverage_sources_sources SET state = 'retired', retired_at = {at}
 WHERE owner_id = {account} AND state = 'active';
""")


_TRIGGER_BODY = revoke_credentials_statement("NEW.target", "NEW.at")

STEPS: tuple[Step, ...] = (
    Step(
        1,
        up=f"""
CREATE TABLE coverage_sources_sources (
    seq        INTEGER PRIMARY KEY,  -- newest first in a list
    source_id  TEXT    NOT NULL UNIQUE
               CHECK (length(source_id) = 20 AND source_id GLOB 'src_*' AND substr(source_id, 5) NOT GLOB '*[^0-9a-f]*'),
    owner_id   TEXT    NOT NULL REFERENCES identity_accounts (account_id) ON DELETE CASCADE,
    label      TEXT    CHECK (label IS NULL OR length(label) BETWEEN 1 AND 64),
    created_at INTEGER NOT NULL,
    state      TEXT    NOT NULL CHECK (state IN ('active', 'retired')),
    retired_at INTEGER,
    CHECK ((state = 'retired') = (retired_at IS NOT NULL))
);
CREATE INDEX coverage_sources_sources_owner ON coverage_sources_sources (owner_id, seq);
CREATE TABLE coverage_sources_credentials (
    seq            INTEGER PRIMARY KEY,
    credential_id  TEXT    NOT NULL UNIQUE,
    source_id      TEXT    NOT NULL REFERENCES coverage_sources_sources (source_id) ON DELETE CASCADE,
    kind           TEXT    NOT NULL CHECK (kind = 'native'),
    secret_hash    TEXT    NOT NULL UNIQUE
                   CHECK (length(secret_hash) = 64 AND secret_hash NOT GLOB '*[^0-9a-f]*'),
    created_at     INTEGER NOT NULL,
    expires_at     INTEGER,
    revoked_at     INTEGER,
    revoked_reason TEXT    CHECK (revoked_reason IN ({_REASONS})),
    CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE INDEX coverage_sources_credentials_source ON coverage_sources_credentials (source_id, seq);
CREATE UNIQUE INDEX coverage_sources_one_live_credential ON coverage_sources_credentials (source_id)
    WHERE revoked_at IS NULL;
CREATE TRIGGER coverage_sources_revocation_is_final
BEFORE UPDATE OF revoked_at, revoked_reason ON coverage_sources_credentials
WHEN OLD.revoked_at IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'credential_revoked');
END;
CREATE TABLE coverage_sources_consents (
    seq                     INTEGER PRIMARY KEY,
    source_id               TEXT    NOT NULL REFERENCES coverage_sources_sources (source_id) ON DELETE CASCADE,
    granted_by              TEXT    NOT NULL CHECK (length(granted_by) BETWEEN 1 AND 64),
    granted_at              INTEGER NOT NULL CHECK (granted_at >= 1577836800),
    notice_version          TEXT    NOT NULL CHECK (length(notice_version) BETWEEN 1 AND 64),
    scope                   TEXT    NOT NULL CHECK (scope = 'deployment_storage'),
    withdrawn_at            INTEGER CHECK (withdrawn_at IS NULL OR withdrawn_at >= 1577836800),
    withdrawn_with_deletion INTEGER CHECK (withdrawn_with_deletion IN (0, 1)),
    CHECK ((withdrawn_at IS NULL) = (withdrawn_with_deletion IS NULL))
);
CREATE INDEX coverage_sources_consents_source ON coverage_sources_consents (source_id, seq);
CREATE TABLE coverage_sources_keys (
    owner_id      TEXT    NOT NULL REFERENCES identity_accounts (account_id) ON DELETE CASCADE,
    key           TEXT    NOT NULL CHECK (length(key) BETWEEN 1 AND 128),
    fingerprint   TEXT    NOT NULL,
    source_id     TEXT    NOT NULL REFERENCES coverage_sources_sources (source_id) ON DELETE CASCADE,
    credential_id TEXT    NOT NULL REFERENCES coverage_sources_credentials (credential_id) ON DELETE CASCADE,
    created_at    INTEGER NOT NULL,
    PRIMARY KEY (owner_id, key)
) WITHOUT ROWID;
CREATE VIEW coverage_sources_v_authority AS
SELECT c.secret_hash, c.kind, c.revoked_at IS NOT NULL AS revoked, c.expires_at,
       s.source_id, s.state = 'retired' AS retired,
       k.granted_by, k.granted_at, k.notice_version, k.scope, k.withdrawn_at, k.withdrawn_with_deletion
  FROM coverage_sources_credentials c
  JOIN coverage_sources_sources s ON s.source_id = c.source_id
  LEFT JOIN coverage_sources_consents k
         ON k.seq = (SELECT max(seq) FROM coverage_sources_consents WHERE source_id = s.source_id);
CREATE TRIGGER coverage_sources_end_account_disabled AFTER INSERT ON identity_audit
WHEN NEW.action = 'disable'
BEGIN
{_TRIGGER_BODY}
END;
""",
        down="""
DROP TRIGGER coverage_sources_end_account_disabled;
DROP VIEW coverage_sources_v_authority;
DROP TABLE coverage_sources_keys;
DROP INDEX coverage_sources_consents_source;
DROP TABLE coverage_sources_consents;
DROP TRIGGER coverage_sources_revocation_is_final;
DROP INDEX coverage_sources_one_live_credential;
DROP INDEX coverage_sources_credentials_source;
DROP TABLE coverage_sources_credentials;
DROP INDEX coverage_sources_sources_owner;
DROP TABLE coverage_sources_sources;
""",
    ),
)
