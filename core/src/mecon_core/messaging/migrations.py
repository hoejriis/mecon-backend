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

Step 4: send attempts (reader-core "Sends"). ``messaging_send_attempts`` holds one row per accepted send, unique per
(``holder_id``, ``client_attempt_id``), so a repeated request finds its attempt and two accounts may use the same id.
``request`` is the canonical JSON of the request, what a repeat is compared with. The row's identity, request and device
never change, and its ``status`` moves only along the trigger's table (``sends.TRANSITIONS``); ``acked`` is for a
contact only, a channel having no one to acknowledge it.

Step 5: local send reports (reader-core "Local send reports") and, on an attempt, ``target_title``, what the history
names its conversation by when the send goes out. ``messaging_local_sends`` holds one row per report, unique per
(``holder_id``, ``client_attempt_id``). Only a report of a send that went out has a ``message_id``; ``matched`` says
this core also observed that transmission.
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
CREATE TABLE messaging_send_attempts (
    seq                  INTEGER PRIMARY KEY,
    attempt_id           TEXT    NOT NULL UNIQUE,
    holder_id            TEXT    NOT NULL,
    client_attempt_id    TEXT    NOT NULL,
    request              TEXT    NOT NULL,
    device_id            TEXT    NOT NULL,
    identity_id          TEXT    NOT NULL,
    target_kind          TEXT    NOT NULL CHECK (target_kind IN ('contact', 'channel')),
    target_id            TEXT    NOT NULL,
    status               TEXT    NOT NULL DEFAULT 'queued' CHECK (status IN
                                 ('queued', 'duty_held', 'transmitted', 'acked', 'timed_out', 'failed', 'unknown')),
    transmissions        INTEGER NOT NULL DEFAULT 0 CHECK (transmissions >= 0),
    first_transmitted_at INTEGER,
    acked_at             INTEGER,
    detail               TEXT,
    created_at           INTEGER NOT NULL,
    updated_at           INTEGER NOT NULL,
    UNIQUE (holder_id, client_attempt_id),
    CHECK (status != 'acked' OR target_kind = 'contact')
);
CREATE TRIGGER messaging_send_attempts_fixed BEFORE UPDATE OF attempt_id, holder_id, client_attempt_id, request,
    device_id, identity_id, target_kind, target_id, created_at ON messaging_send_attempts
BEGIN
    SELECT RAISE(ABORT, 'send_attempt_is_fixed');
END;
CREATE TRIGGER messaging_send_attempts_moves BEFORE UPDATE OF status ON messaging_send_attempts
WHEN OLD.status != NEW.status AND (OLD.status || '>' || NEW.status) NOT IN (
    'queued>duty_held', 'queued>transmitted', 'queued>acked', 'queued>timed_out', 'queued>failed', 'queued>unknown',
    'duty_held>transmitted', 'duty_held>acked', 'duty_held>timed_out', 'duty_held>failed', 'duty_held>unknown',
    'transmitted>acked', 'transmitted>timed_out', 'transmitted>unknown',
    'timed_out>acked', 'timed_out>unknown')
BEGIN
    SELECT RAISE(ABORT, 'send_attempt_status_move');
END;
""",
        down="""
DROP TRIGGER messaging_send_attempts_moves;
DROP TRIGGER messaging_send_attempts_fixed;
DROP TABLE messaging_send_attempts;
""",
    ),
    Step(
        5,
        up="""
ALTER TABLE messaging_send_attempts ADD COLUMN target_title TEXT;
CREATE TABLE messaging_local_sends (
    seq               INTEGER PRIMARY KEY,
    report_id         TEXT    NOT NULL UNIQUE,
    holder_id         TEXT    NOT NULL,
    client_attempt_id TEXT    NOT NULL,
    report            TEXT    NOT NULL,
    device_id         TEXT    NOT NULL,
    identity_id       TEXT    NOT NULL,
    target_kind       TEXT    NOT NULL CHECK (target_kind IN ('contact', 'channel')),
    target_id         TEXT    NOT NULL,
    text              TEXT    NOT NULL,
    packet_hash       TEXT,
    local_path        TEXT    NOT NULL CHECK (local_path IN ('ble', 'usb')),
    status            TEXT    NOT NULL CHECK (status IN ('transmitted', 'acked', 'timed_out', 'failed', 'unknown')),
    sent_at           INTEGER NOT NULL,
    message_id        TEXT,
    matched           INTEGER NOT NULL CHECK (matched IN (0, 1)),
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    UNIQUE (holder_id, client_attempt_id),
    CHECK (message_id IS NULL OR status IN ('transmitted', 'acked')),
    CHECK (matched = 0 OR message_id IS NOT NULL)
);
CREATE INDEX messaging_local_sends_message ON messaging_local_sends (message_id);
""",
        down="""
DROP INDEX messaging_local_sends_message;
DROP TABLE messaging_local_sends;
ALTER TABLE messaging_send_attempts DROP COLUMN target_title;
""",
    ),
)
