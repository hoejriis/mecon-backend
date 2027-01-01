"""The observations module's schema steps, in order (``mecon_core.migrations``).

Step 1: the public observation sources the Instance Admin registers (contracts/admin-api/v1, ``listSources`` and
``createSource``, and the ``source.pause`` and ``source.resume`` actions), and the keys that replay a registration. The
schema holds the rules no code path may skip:

- A name is 1 to 64 characters and unique among every source the table holds, a retired one included: a retired
  source keeps its row (its marker) until ``marker_kept_until``, and its name stays taken while it does.
- A contact is at most 128 characters and is stored only for a source that opted in (the store drops it otherwise).
- A source is ``active``, ``paused`` or ``retired``; a retired source has its retirement time and its marker's end,
  and retiring is final (a trigger refuses any later change of its state).
- A source id is the contract's ``Id``: 1 to 64 of ``A-Z a-z 0-9 . _ -``.
- An ``Idempotency-Key`` is 1 to 64 characters and scoped to the actor that sent it: the same key from another actor is
  another request. It keeps the first answer, which a replay returns as it was sent.
"""
from __future__ import annotations

from ..migrations import Step

STEPS: tuple[Step, ...] = (
    Step(
        1,
        up="""
CREATE TABLE observations_sources (
    seq               INTEGER PRIMARY KEY,  -- registration order, the order of a list
    source_id         TEXT    NOT NULL UNIQUE
                              CHECK (length(source_id) BETWEEN 1 AND 64 AND source_id NOT GLOB '*[^A-Za-z0-9._-]*'),
    name              TEXT    NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 64),
    contact           TEXT             CHECK (contact IS NULL OR length(contact) BETWEEN 1 AND 128),
    state             TEXT    NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'paused', 'retired')),
    created_at        INTEGER NOT NULL CHECK (created_at >= 0),
    last_seen_at      INTEGER          CHECK (last_seen_at IS NULL OR last_seen_at >= 0),
    retired_at        INTEGER,
    marker_kept_until INTEGER,
    CHECK ((state = 'retired') = (retired_at IS NOT NULL AND marker_kept_until IS NOT NULL))
);
CREATE TRIGGER observations_sources_retired_is_final
BEFORE UPDATE OF state, retired_at, marker_kept_until ON observations_sources
WHEN OLD.state = 'retired'
BEGIN
    SELECT RAISE(ABORT, 'a retired source is final');
END;
CREATE TABLE observations_source_keys (
    actor_id     TEXT    NOT NULL,
    key          TEXT    NOT NULL CHECK (length(key) BETWEEN 1 AND 64),
    request_hash TEXT    NOT NULL CHECK (length(request_hash) = 64),
    source_id    TEXT    NOT NULL REFERENCES observations_sources (source_id),
    answer       TEXT    NOT NULL,  -- the first answer's body, which a replay returns as it was sent
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (actor_id, key)
);
""",
        down="""
DROP TABLE observations_source_keys;
DROP TRIGGER observations_sources_retired_is_final;
DROP TABLE observations_sources;
""",
    ),
    # Step 2: the module's audit log (admin-api ``AuditEntry``: an action, its scope and subject, who and when; never a
    # value). An entry is never changed or removed (triggers refuse both).
    Step(
        2,
        up="""
CREATE TABLE observations_audit (
    seq        INTEGER PRIMARY KEY,
    at         INTEGER NOT NULL CHECK (at >= 0),
    actor_id   TEXT    NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
    action     TEXT    NOT NULL CHECK (action IN ('source_created', 'source_paused', 'source_resumed', 'source_retired')),
    scope      TEXT    NOT NULL CHECK (scope = 'source'),
    subject_id TEXT    NOT NULL REFERENCES observations_sources (source_id)
);
CREATE TRIGGER observations_audit_no_update BEFORE UPDATE ON observations_audit
BEGIN
    SELECT RAISE(ABORT, 'an audit entry is never changed');
END;
CREATE TRIGGER observations_audit_no_delete BEFORE DELETE ON observations_audit
BEGIN
    SELECT RAISE(ABORT, 'an audit entry is never removed');
END;
""",
        down="""
DROP TRIGGER observations_audit_no_delete;
DROP TRIGGER observations_audit_no_update;
DROP TABLE observations_audit;
""",
    ),
    # Step 3: the keys that replay a ``runAction`` on a source (``source.pause``, ``source.resume``), scoped to the actor
    # like a registration's, each with the first answer.
    Step(
        3,
        up="""
CREATE TABLE observations_action_keys (
    actor_id     TEXT    NOT NULL,
    key          TEXT    NOT NULL CHECK (length(key) BETWEEN 1 AND 64),
    request_hash TEXT    NOT NULL CHECK (length(request_hash) = 64),
    answer       TEXT    NOT NULL,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (actor_id, key)
);
""",
        down="""
DROP TABLE observations_action_keys;
""",
    ),
)
