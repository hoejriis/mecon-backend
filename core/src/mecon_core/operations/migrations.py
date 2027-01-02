"""The operations module's schema steps, in order (``mecon_core.migrations``).

Step 2: ``operations_import_map``, the mapping from the ``source_key`` of a record in a Backend export to the core's own
id for it (``mecon-core import-backend``). A key is kept as an opaque string; one row is the record's import, so a
second import finds it and changes nothing.
"""
from __future__ import annotations

from ..migrations import Step

STEPS: tuple[Step, ...] = (
    Step(
        1,
        up="""
CREATE TABLE operations_instance (
    singleton   INTEGER PRIMARY KEY CHECK (singleton = 1),
    instance_id TEXT    NOT NULL,
    created_at  INTEGER NOT NULL
);
""",
        down="""
DROP TABLE operations_instance;
""",
    ),
    Step(
        2,
        up="""
CREATE TABLE operations_import_map (
    source_key  TEXT    PRIMARY KEY,
    kind        TEXT    NOT NULL CHECK (kind IN ('user', 'fleet', 'fleet_member', 'device', 'device_assignment')),
    core_id     TEXT    NOT NULL,
    imported_at INTEGER NOT NULL
) WITHOUT ROWID;
""",
        down="""
DROP TABLE operations_import_map;
""",
    ),
    # Step 3: the admin-api state's one revision and the numbering of its actions (admin-api ``ad-stale``,
    # ``ad-action-id``): one row, the revision rising with every change the Admin API makes and the action number with
    # every action run or applied. Neither ever goes down (a trigger refuses it).
    Step(
        3,
        up="""
CREATE TABLE operations_admin_state (
    one         INTEGER PRIMARY KEY CHECK (one = 1),
    admin_rev   INTEGER NOT NULL CHECK (admin_rev >= 0),
    last_action INTEGER NOT NULL CHECK (last_action >= 0)
);
INSERT INTO operations_admin_state (one, admin_rev, last_action) VALUES (1, 0, 0);
CREATE TRIGGER operations_admin_state_never_down
BEFORE UPDATE ON operations_admin_state
WHEN NEW.admin_rev < OLD.admin_rev OR NEW.last_action < OLD.last_action
BEGIN
    SELECT RAISE(ABORT, 'the admin revision and the action number never go down');
END;
CREATE TRIGGER operations_admin_state_kept BEFORE DELETE ON operations_admin_state
BEGIN
    SELECT RAISE(ABORT, 'the admin state row is never removed');
END;
""",
        down="""
DROP TRIGGER operations_admin_state_kept;
DROP TRIGGER operations_admin_state_never_down;
DROP TABLE operations_admin_state;
""",
    ),
    # Step 4: the Deployment's retention settings (settings-scopes, scope ``deployment``): the values, their one subject
    # revision, the previews and the keys that replay an apply, and the audit log (key names, never a value). A NULL
    # value is a reset to the contract's default. The revision never goes down, a preview is used once, and an audit
    # entry is never changed or removed (triggers).
    Step(
        4,
        up="""
CREATE TABLE operations_settings (
    key        TEXT    PRIMARY KEY CHECK (key IN ('retention.observations_days', 'retention.coverage_days')),
    value      INTEGER          CHECK (value IS NULL OR value >= 1),
    version    INTEGER NOT NULL CHECK (version >= 1),
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE operations_settings_state (
    one         INTEGER PRIMARY KEY CHECK (one = 1),
    subject_rev INTEGER NOT NULL CHECK (subject_rev >= 0)
);
INSERT INTO operations_settings_state (one, subject_rev) VALUES (1, 0);
CREATE TRIGGER operations_settings_state_never_down
BEFORE UPDATE ON operations_settings_state
WHEN NEW.subject_rev < OLD.subject_rev
BEGIN
    SELECT RAISE(ABORT, 'the settings revision never goes down');
END;
CREATE TABLE operations_settings_previews (
    seq         INTEGER PRIMARY KEY,  -- prv-<seq>: no preview is ever removed, so no id is given again
    actor_id    TEXT    NOT NULL,
    subject_rev INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    token_hash  TEXT             CHECK (token_hash IS NULL OR length(token_hash) = 64),
    changes     TEXT    NOT NULL,
    consumed_at INTEGER
);
CREATE TRIGGER operations_settings_previews_used_once
BEFORE UPDATE ON operations_settings_previews
WHEN OLD.consumed_at IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'a preview is used once');
END;
CREATE TRIGGER operations_settings_previews_kept BEFORE DELETE ON operations_settings_previews
BEGIN
    SELECT RAISE(ABORT, 'a preview is never removed');
END;
CREATE TABLE operations_settings_applies (
    actor_id    TEXT    NOT NULL,
    key         TEXT    NOT NULL CHECK (length(key) BETWEEN 1 AND 64),
    preview_seq INTEGER NOT NULL REFERENCES operations_settings_previews (seq),
    answer      TEXT    NOT NULL,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (actor_id, key)
);
CREATE TABLE operations_settings_audit (
    seq         INTEGER PRIMARY KEY,
    at          INTEGER NOT NULL CHECK (at >= 0),
    actor_id    TEXT    NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
    action      TEXT    NOT NULL CHECK (action = 'changes_applied'),
    keys        TEXT    NOT NULL,
    preview_seq INTEGER NOT NULL REFERENCES operations_settings_previews (seq)
);
CREATE TRIGGER operations_settings_audit_no_update BEFORE UPDATE ON operations_settings_audit
BEGIN
    SELECT RAISE(ABORT, 'a settings audit entry is never changed');
END;
CREATE TRIGGER operations_settings_audit_no_delete BEFORE DELETE ON operations_settings_audit
BEGIN
    SELECT RAISE(ABORT, 'a settings audit entry is never removed');
END;
""",
        down="""
DROP TRIGGER operations_settings_audit_no_delete;
DROP TRIGGER operations_settings_audit_no_update;
DROP TABLE operations_settings_audit;
DROP TABLE operations_settings_applies;
DROP TRIGGER operations_settings_previews_kept;
DROP TRIGGER operations_settings_previews_used_once;
DROP TABLE operations_settings_previews;
DROP TRIGGER operations_settings_state_never_down;
DROP TABLE operations_settings_state;
DROP TABLE operations_settings;
""",
    ),
)
