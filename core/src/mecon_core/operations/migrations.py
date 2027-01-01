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
)
