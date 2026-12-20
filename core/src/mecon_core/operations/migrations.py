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
)
