"""The leases module's schema steps, in order (``mecon_core.migrations``).

Step 1: ``leases_keys``, the public half of every key that has signed leases here. At most one is ``active``; a
``retired`` key signs no more and is served until its last lease has expired; a ``revoked`` key is never served again,
and no code path can bring it back (a trigger). No private key and no issued lease is stored.
"""
from __future__ import annotations

from ..migrations import Step

STEPS: tuple[Step, ...] = (
    Step(
        1,
        up="""
CREATE TABLE leases_keys (
    key_id     TEXT    PRIMARY KEY,
    public_key TEXT    NOT NULL UNIQUE CHECK (length(public_key) = 43),
    state      TEXT    NOT NULL CHECK (state IN ('active', 'retired', 'revoked')),
    not_before INTEGER NOT NULL,
    not_after  INTEGER,
    CHECK ((state = 'active') = (not_after IS NULL))
) WITHOUT ROWID;
CREATE UNIQUE INDEX leases_keys_one_active ON leases_keys (state) WHERE state = 'active';
CREATE TRIGGER leases_keys_revoked_is_final BEFORE UPDATE ON leases_keys WHEN OLD.state = 'revoked'
BEGIN
    SELECT RAISE(ABORT, 'lease_key_revoked');
END;
CREATE TRIGGER leases_keys_revoked_is_kept BEFORE DELETE ON leases_keys WHEN OLD.state = 'revoked'
BEGIN
    SELECT RAISE(ABORT, 'lease_key_revoked');
END;
""",
        down="""
DROP TRIGGER leases_keys_revoked_is_kept;
DROP TRIGGER leases_keys_revoked_is_final;
DROP INDEX leases_keys_one_active;
DROP TABLE leases_keys;
""",
    ),
)
