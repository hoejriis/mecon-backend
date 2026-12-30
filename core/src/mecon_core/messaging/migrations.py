"""The messaging module's schema steps, in order (``mecon_core.migrations``).

Step 1: the core's event log, ``messaging_events``. Each row has an audience (an account, or a device whose current
assignee may read it), so a reader filters it by the caller's scope when it reads, never when it is written. This
step's kinds are ``device_status`` and ``authorization_changed``; the devices module's triggers write the
``authorization_changed`` rows; reader-core ``readEvents`` serves the log (``http``).

Step 2: ``holder_id``, the account a ``device_status`` row's device was assigned to when the row was recorded (NULL
when no one held it, and on every other kind). A ``device_status`` row reaches an account only when that account held
the device both when the row was recorded (``holder_id``) and when it is read (its live assignment then). A time
column cannot say which of two assignments in the same second was live, so the holder is recorded with the row.
Rows written before this step have no holder and reach no one.

Step 3: the message history. A conversation belongs to the account that held the device when its messages were recorded
(``holder_id``, with the device): it is read only by that account while it still holds that device. So a new holder of a
device gets nothing of the former holder's history, and a user the device was taken from reads none of it.
``messaging_messages.initial`` is 1 for a row recorded before its holder had ever signed in: it is read without a mark
(Reader API draft 25, the initial read mark). ``messaging_read_marks`` holds each account's own mark.

Step 4: ``messaging_identities``, the messaging identities of each account (``directory``): one row per account and public
key. Its Companion is ``device_id``, and a partial unique index gives a Companion at most one identity that may send.

Step 5: ``messaging_contacts``, the contacts of each fleet (``directory``): one row per fleet and public key, with when
the fleet's observers last heard it (``heard_at``, NULL for never); and ``messaging_contact_holders``, which devices hold
it.

Step 6: ``messaging_channels``, the channels of each fleet as its devices report them (``directory``): name, visibility
and the one-byte hash of the key, never the key; and ``messaging_channel_carriers``, which devices carry it.

Step 7: ``messaging_contact_labels``, an account's own label, favourite and revision of a contact (``directory``). A row
is made by the first change.

Step 8: observed messages. ``messaging_observations`` holds which observers heard a message's packet and when each first
did: one row per message and observer, so an observer that hears a packet again is not a second one. The event log also
takes the kinds ``message``, ``conversation`` and ``attempt_status``, so the table is built again (never renamed: other
modules' triggers write to it by name). The step down drops the rows of those kinds.
"""
from __future__ import annotations

from ..migrations import Step


def _rebuilt_events(kinds: str) -> str:
    """``messaging_events`` again, with its rows, taking ``kinds`` only."""
    columns = "seq, kind, resource_id, audience_kind, audience_id, occurred_at, version, holder_id"
    return f"""
CREATE TABLE messaging_events_kept AS SELECT {columns} FROM messaging_events WHERE kind IN ({kinds});
DROP INDEX messaging_events_audience;
DROP TABLE messaging_events;
CREATE TABLE messaging_events (
    seq           INTEGER PRIMARY KEY,
    kind          TEXT    NOT NULL CHECK (kind IN ({kinds})),
    resource_id   TEXT,
    audience_kind TEXT    NOT NULL CHECK (audience_kind IN ('account', 'device')),
    audience_id   TEXT    NOT NULL,
    occurred_at   INTEGER NOT NULL,
    version       INTEGER NOT NULL DEFAULT 1,
    holder_id     TEXT
);
CREATE INDEX messaging_events_audience ON messaging_events (audience_kind, audience_id, seq);
INSERT INTO messaging_events ({columns}) SELECT {columns} FROM messaging_events_kept;
DROP TABLE messaging_events_kept;
"""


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
    Step(
        2,
        up="""
ALTER TABLE messaging_events ADD COLUMN holder_id TEXT;
""",
        down="""
ALTER TABLE messaging_events DROP COLUMN holder_id;
""",
    ),
    Step(
        3,
        up="""
CREATE TABLE messaging_conversations (
    conversation_id  TEXT    PRIMARY KEY,
    device_id        TEXT    NOT NULL,
    holder_id        TEXT    NOT NULL,
    identity_id      TEXT    NOT NULL,
    target_kind      TEXT    NOT NULL CHECK (target_kind IN ('contact', 'channel')),
    target_id        TEXT    NOT NULL,
    title            TEXT    NOT NULL,
    last_activity_at INTEGER NOT NULL,
    last_seq         INTEGER NOT NULL,
    UNIQUE (device_id, holder_id, identity_id, target_kind, target_id)
) WITHOUT ROWID;
CREATE INDEX messaging_conversations_holder ON messaging_conversations (holder_id, last_activity_at, last_seq);
CREATE TABLE messaging_messages (
    seq             INTEGER PRIMARY KEY,
    message_id      TEXT    NOT NULL UNIQUE,
    conversation_id TEXT    NOT NULL REFERENCES messaging_conversations (conversation_id) ON DELETE CASCADE,
    direction       TEXT    NOT NULL CHECK (direction IN ('inbound', 'outbound')),
    source_path     TEXT    NOT NULL CHECK (source_path IN ('backend', 'ble', 'unknown')),
    sender_label    TEXT,
    text            TEXT    NOT NULL,
    observed_at     INTEGER NOT NULL,
    attempt_id      TEXT,
    packet_hash     TEXT    CHECK (packet_hash IS NULL OR (length(packet_hash) = 16
                                   AND packet_hash NOT GLOB '*[^0-9A-F]*')),
    initial         INTEGER NOT NULL CHECK (initial IN (0, 1))
);
CREATE INDEX messaging_messages_conversation ON messaging_messages (conversation_id, seq);
CREATE UNIQUE INDEX messaging_messages_packet ON messaging_messages (conversation_id, packet_hash)
    WHERE packet_hash IS NOT NULL;
CREATE TABLE messaging_read_marks (
    conversation_id TEXT    NOT NULL REFERENCES messaging_conversations (conversation_id) ON DELETE CASCADE,
    account_id      TEXT    NOT NULL,
    up_to_seq       INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, account_id)
) WITHOUT ROWID;
""",
        down="""
DROP TABLE messaging_read_marks;
DROP INDEX messaging_messages_packet;
DROP INDEX messaging_messages_conversation;
DROP TABLE messaging_messages;
DROP INDEX messaging_conversations_holder;
DROP TABLE messaging_conversations;
""",
    ),
    Step(
        4,
        up="""
CREATE TABLE messaging_identities (
    seq          INTEGER PRIMARY KEY,
    identity_id  TEXT    NOT NULL UNIQUE,
    account_id   TEXT    NOT NULL,
    public_key   TEXT    NOT NULL CHECK (length(public_key) = 64 AND public_key NOT GLOB '*[^0-9a-f]*'),
    display_name TEXT    NOT NULL,
    device_id    TEXT,
    may_send     INTEGER NOT NULL CHECK (may_send IN (0, 1)),
    UNIQUE (account_id, public_key)
);
CREATE UNIQUE INDEX messaging_identities_sender ON messaging_identities (device_id)
    WHERE device_id IS NOT NULL AND may_send = 1;
""",
        down="""
DROP INDEX messaging_identities_sender;
DROP TABLE messaging_identities;
""",
    ),
    Step(
        5,
        up="""
CREATE TABLE messaging_contacts (
    seq          INTEGER PRIMARY KEY,
    contact_id   TEXT    NOT NULL UNIQUE,
    fleet_id     TEXT    NOT NULL,
    public_key   TEXT    NOT NULL CHECK (length(public_key) = 64 AND public_key NOT GLOB '*[^0-9a-f]*'),
    display_name TEXT    NOT NULL,
    kind         TEXT    NOT NULL CHECK (kind IN ('companion', 'repeater', 'room_server', 'unknown')),
    heard_at     INTEGER,
    UNIQUE (fleet_id, public_key)
);
CREATE TABLE messaging_contact_holders (
    contact_id TEXT NOT NULL REFERENCES messaging_contacts (contact_id) ON DELETE CASCADE,
    device_id  TEXT NOT NULL,
    PRIMARY KEY (contact_id, device_id)
) WITHOUT ROWID;
CREATE INDEX messaging_contact_holders_device ON messaging_contact_holders (device_id);
""",
        down="""
DROP INDEX messaging_contact_holders_device;
DROP TABLE messaging_contact_holders;
DROP TABLE messaging_contacts;
""",
    ),
    Step(
        6,
        up="""
CREATE TABLE messaging_channels (
    seq        INTEGER PRIMARY KEY,
    channel_id TEXT    NOT NULL UNIQUE,
    fleet_id   TEXT    NOT NULL,
    name       TEXT    NOT NULL,
    visibility TEXT    NOT NULL CHECK (visibility IN ('public', 'private')),
    key_hash   TEXT    NOT NULL CHECK (key_hash = '' OR (length(key_hash) = 2 AND key_hash NOT GLOB '*[^0-9a-f]*')),
    UNIQUE (fleet_id, name, visibility, key_hash)
);
CREATE TABLE messaging_channel_carriers (
    channel_id TEXT NOT NULL REFERENCES messaging_channels (channel_id) ON DELETE CASCADE,
    device_id  TEXT NOT NULL,
    PRIMARY KEY (channel_id, device_id)
) WITHOUT ROWID;
CREATE INDEX messaging_channel_carriers_device ON messaging_channel_carriers (device_id);
""",
        down="""
DROP INDEX messaging_channel_carriers_device;
DROP TABLE messaging_channel_carriers;
DROP TABLE messaging_channels;
""",
    ),
    Step(
        7,
        up="""
CREATE TABLE messaging_contact_labels (
    contact_id TEXT    NOT NULL REFERENCES messaging_contacts (contact_id) ON DELETE CASCADE,
    account_id TEXT    NOT NULL,
    label      TEXT    CHECK (label <> ''),
    favourite  INTEGER NOT NULL CHECK (favourite IN (0, 1)),
    revision   INTEGER NOT NULL CHECK (revision > 0),
    PRIMARY KEY (contact_id, account_id)
) WITHOUT ROWID;
""",
        down="DROP TABLE messaging_contact_labels;",
    ),
    Step(
        8,
        up="""
CREATE TABLE messaging_observations (
    message_seq INTEGER NOT NULL REFERENCES messaging_messages (seq) ON DELETE CASCADE,
    observer_id TEXT    NOT NULL,
    observed_at INTEGER NOT NULL,
    PRIMARY KEY (message_seq, observer_id)
) WITHOUT ROWID;
""" + _rebuilt_events("'device_status', 'authorization_changed', 'message', 'conversation', 'attempt_status'"),
        down=_rebuilt_events("'device_status', 'authorization_changed'") + "DROP TABLE messaging_observations;",
    ),
)
