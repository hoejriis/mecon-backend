"""The messaging module's schema steps, in order (``mecon_core.migrations``).

Step 1: the core's event log, ``messaging_events``. Each row has an audience (an account, or a device whose current
assignee may read it), so a reader filters it by the caller's scope when it reads, never when it is written. This
step's kinds are ``device_status`` and ``authorization_changed``; the devices module's triggers write the
``authorization_changed`` rows; reader-core ``readEvents`` serves the log (``http``).
"""
from __future__ import annotations

from ..migrations import Step

STEPS: tuple[Step, ...] = (
    Step(
        1,
        up="""
CREATE TABLE messaging_events (
    seq           INTEGER PRIMARY KEY,
    kind          TEXT    NOT NULL CHECK (kind IN ('device_status', 'authorization_changed')),
    resource_id   TEXT,
    audience_kind TEXT    NOT NULL CHECK (audience_kind IN ('account', 'device')),
    audience_id   TEXT    NOT NULL,
    occurred_at   INTEGER NOT NULL,
    version       INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX messaging_events_audience ON messaging_events (audience_kind, audience_id, seq);
""",
        down="""
DROP INDEX messaging_events_audience;
DROP TABLE messaging_events;
""",
    ),
)
