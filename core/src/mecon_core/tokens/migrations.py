"""The tokens module's schema steps, in order (``mecon_core.migrations``).

Step 1: the tokens of contracts/access-tokens/v1 and their audit log. It depends on the identity step (accounts, the
revocation feed, the identity audit log) and the devices step (fleets, devices, roles and their audit log). The
schema holds the rules no code path may skip:

- A token is stored with the sha256 of its secret only (64 lowercase hex digits), never the secret.
- Its class fixes its binding: an agent token has an access (``read`` or ``write``), no device and a rate limit of 1
  to 600 a minute; a bridge or connector token names one device and has no rate limit.
- Its lifetime is at least 60 seconds and at most its class's cap (7 days for a bridge token, 365 days for the
  others). A revocation is final: a revoked token's revocation cannot change.
- Every revocation that follows a change of the world is made by trigger, in the transaction of the change, with one
  audit entry per token, and for an agent token a row on the identity revocation feed:
  - ``account_disabled``: the account's disable audit entry (``identity_audit``, action ``disable``) revokes every
    token the account minted, with that entry's actor and time;
  - ``minter_lost_role``: a role removal or change (``devices_audit``, ``fleet_role_removed`` or
    ``fleet_role_changed``) after which the account is no longer an owner of the fleet revokes every bridge and
    connector token it minted for the fleet's devices; an assignment's end (``device_unassigned``, written when an
    assignment ends, a reassignment's first half included) revokes every bridge and connector token the former
    assignee minted for that device (except an end by a disable, whose own entry revokes them as
    ``account_disabled``). Any minter; each with that entry's actor and time. Agent tokens are not touched.
"""
from __future__ import annotations

from ..migrations import Step

_REASONS = ("'revoked', 'enrolment_revoked', 'device_retired', 'account_disabled', 'minter_lost_role', "
            "'fleet_transferred'")


def _revoke(where: str, reason: str, actor: str, at: str) -> str:
    """The three statements of a cascade: an audit entry per token, a feed row per agent token, then the revocation."""
    return f"""
    INSERT INTO tokens_audit (at, actor, action, token_seq, class, binding, fleet_id, expires_at, reason)
        SELECT {at}, {actor}, 'token_revoked', seq, class, binding, fleet_id, expires_at, '{reason}'
          FROM tokens_tokens WHERE {where} ORDER BY seq;
    INSERT INTO identity_revocations (session_ref, reason, at)
        SELECT 'tok-' || seq, 'revoked', {at} FROM tokens_tokens WHERE {where} AND class = 'agent' ORDER BY seq;
    UPDATE tokens_tokens SET revoked_at = {at}, revoked_reason = '{reason}' WHERE {where};"""


_DISABLED = "minted_by = NEW.target AND revoked_at IS NULL"
_UNASSIGNED = ("class != 'agent' AND minted_by = NEW.account_id AND revoked_at IS NULL "
               "AND device_id = NEW.device_id")
_LOST_ROLE = ("class != 'agent' AND minted_by = NEW.account_id AND revoked_at IS NULL "
              "AND device_id IN (SELECT device_id FROM devices_devices WHERE fleet_id = NEW.fleet_id)")

STEPS: tuple[Step, ...] = (
    Step(
        1,
        up=f"""
CREATE TABLE tokens_tokens (
    seq                 INTEGER PRIMARY KEY,  -- the token id is 'tok-' || seq; no row is ever deleted
    class               TEXT    NOT NULL CHECK (class IN ('agent', 'bridge', 'connector')),
    label               TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 64),
    secret_hash         TEXT    NOT NULL UNIQUE
                                CHECK (length(secret_hash) = 64 AND secret_hash NOT GLOB '*[^0-9a-f]*'),
    binding             TEXT    NOT NULL,     -- JSON: {{"areas": [...], "access": ...}} or {{"device_id": ...}}
    access              TEXT    CHECK (access IN ('read', 'write')),
    device_id           TEXT    REFERENCES devices_devices (device_id),
    fleet_id            TEXT    REFERENCES devices_fleets (fleet_id),
    minted_by           TEXT    NOT NULL REFERENCES identity_accounts (account_id),
    created_at          INTEGER NOT NULL,
    expires_at          INTEGER NOT NULL,
    last_used_at        INTEGER,
    revoked_at          INTEGER,
    revoked_reason      TEXT    CHECK (revoked_reason IN ({_REASONS})),
    rate_limit_per_min  INTEGER,
    expiry_announced_at INTEGER,
    CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
    CHECK (CASE class WHEN 'agent' THEN access IS NOT NULL AND device_id IS NULL
                                        AND rate_limit_per_min BETWEEN 1 AND 600
                      ELSE access IS NULL AND device_id IS NOT NULL AND rate_limit_per_min IS NULL END),
    CHECK (expires_at - created_at BETWEEN 60 AND CASE class WHEN 'bridge' THEN 604800 ELSE 31536000 END)
);
CREATE INDEX tokens_tokens_minter ON tokens_tokens (minted_by, seq);
CREATE INDEX tokens_tokens_device ON tokens_tokens (device_id, seq) WHERE device_id IS NOT NULL;
CREATE INDEX tokens_tokens_unannounced ON tokens_tokens (expires_at)
    WHERE class = 'agent' AND revoked_at IS NULL AND expiry_announced_at IS NULL;
CREATE TABLE tokens_audit (
    seq        INTEGER PRIMARY KEY,
    at         INTEGER NOT NULL,
    actor      TEXT    NOT NULL,
    action     TEXT    NOT NULL CHECK (action IN ('token_minted', 'token_revoked', 'token_write')),
    token_seq  INTEGER NOT NULL REFERENCES tokens_tokens (seq),
    class      TEXT    NOT NULL,
    binding    TEXT    NOT NULL,
    fleet_id   TEXT,
    expires_at INTEGER NOT NULL,
    reason     TEXT    CHECK (reason IN ({_REASONS})),
    area       TEXT,
    CHECK ((action = 'token_revoked') = (reason IS NOT NULL)),
    CHECK ((action = 'token_write') = (area IS NOT NULL))
);
CREATE INDEX tokens_audit_token ON tokens_audit (token_seq, seq);
CREATE TRIGGER tokens_revocation_is_final BEFORE UPDATE OF revoked_at, revoked_reason ON tokens_tokens
WHEN OLD.revoked_at IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'token_revoked');
END;
CREATE TRIGGER tokens_end_account_disabled AFTER INSERT ON identity_audit
WHEN NEW.action = 'disable'
BEGIN{_revoke(_DISABLED, "account_disabled", "NEW.actor", "NEW.at")}
END;
CREATE TRIGGER tokens_end_minter_lost_role AFTER INSERT ON devices_audit
WHEN NEW.action IN ('fleet_role_removed', 'fleet_role_changed')
 AND NOT EXISTS (SELECT 1 FROM devices_fleet_roles
                  WHERE fleet_id = NEW.fleet_id AND account_id = NEW.account_id AND role = 'owner')
BEGIN{_revoke(_LOST_ROLE, "minter_lost_role", "NEW.actor", "NEW.at")}
END;
CREATE TRIGGER tokens_end_assignment_ended AFTER INSERT ON devices_audit
WHEN NEW.action = 'device_unassigned'
 AND NOT EXISTS (SELECT 1 FROM devices_assignments
                  WHERE assignment_id = NEW.assignment_id AND end_reason = 'account_disabled')
BEGIN{_revoke(_UNASSIGNED, "minter_lost_role", "NEW.actor", "NEW.at")}
END;
""",
        down="""
DROP TRIGGER tokens_end_assignment_ended;
DROP TRIGGER tokens_end_minter_lost_role;
DROP TRIGGER tokens_end_account_disabled;
DROP TRIGGER tokens_revocation_is_final;
DROP INDEX tokens_audit_token;
DROP TABLE tokens_audit;
DROP INDEX tokens_tokens_unannounced;
DROP INDEX tokens_tokens_device;
DROP INDEX tokens_tokens_minter;
DROP TABLE tokens_tokens;
""",
    ),
)
