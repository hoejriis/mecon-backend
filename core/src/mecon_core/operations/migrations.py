"""The operations module's schema steps, in order (``mecon_core.migrations``)."""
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
)
