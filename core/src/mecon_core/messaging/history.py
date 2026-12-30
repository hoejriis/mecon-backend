"""The messaging module's message history: conversations, messages and read marks. Internal to the module.

**Scope.** A conversation carries the device it belongs to and ``holder_id``, the account that held that device when its
messages were recorded. Every read names both in its query (``_VISIBLE``): the caller is the holder, and the device is in
the caller's scope subquery now. So a user the device was taken from reads nothing, and a new holder gets nothing of the
former holder's history. Conversation ids are therefore per caller.

**Titles.** A contact conversation is titled with its holder's own label of that contact, else with the contact's name as
the holder's list shows it, else, for a contact the core has no record of, with the title its last message was recorded
with. A channel conversation has that last one.

**Observed messages.** ``record_observed`` takes one hearing of a decrypted message by one observer. The packet hash is
the only thing that merges: a hash the conversation holds is that message, whatever its text, and the same text under
another hash is another message. Who heard a packet is kept per observer, and the outcome does not depend on the order
the hearings, or the Backend's own transmission of the packet, are recorded in. ``heard`` is shown on a message the
Backend transmitted and on no other, as the Reader API has it: how many observers heard it, 0 at first.

**Order.** Messages are ordered by ``seq``, the order this core recorded them in: a list is newest first by it, a read
mark is a position in it, and ``unread_count`` counts the rows above the mark. Conversations are ordered by their newest
``observed_at``, then by the ``seq`` of their last message.
"""
from __future__ import annotations

import re
import secrets
import sqlite3
from dataclasses import dataclass

from . import store

UNREAD_CAP = 999  # ``unread_count`` is never above this; a higher true count carries ``unread_count_capped``
_NEWEST = 2 ** 63 - 1
_HASH = re.compile(r"[0-9A-Fa-f]{16}")

# The one rule of who reads a conversation; its parameters are the caller's account id, then the device scope's.
_VISIBLE = "c.holder_id = ? AND c.device_id IN ({devices})"
_TITLE = ("CASE c.target_kind WHEN 'contact' THEN coalesce("
          "(SELECT l.label FROM messaging_contact_labels l WHERE l.contact_id = c.target_id AND l.account_id = c.holder_id), "
          "(SELECT k.display_name FROM messaging_contacts k WHERE k.contact_id = c.target_id), c.title) ELSE c.title END")
_COLUMNS = (f"c.conversation_id, c.identity_id, c.target_kind, c.target_id, {_TITLE}, c.last_activity_at, c.last_seq "
            "FROM messaging_conversations c")


@dataclass(frozen=True)
class Conversation:
    conversation_id: str
    identity_id: str
    target_kind: str
    target_id: str
    title: str
    last_activity_at: int
    last_seq: int


@dataclass(frozen=True)
class Message:
    seq: int
    message_id: str
    direction: str
    source_path: str
    sender_label: str | None
    text: str
    observed_at: int
    attempt_id: str | None
    packet_hash: str | None
    heard_count: int = 0
    first_heard_at: int | None = None

    @property
    def transmitted(self) -> bool:
        """The Backend transmitted it: only such a message shows who heard it."""
        return _transmitted(self.direction, self.source_path, self.attempt_id)


def _transmitted(direction: str, source_path: str, attempt_id: str | None) -> bool:
    return direction == "outbound" and source_path == "backend" and attempt_id is not None


def merge_key(packet_hash: str) -> str:
    """A packet hash as the history keeps it: 16 uppercase hex digits. Anything else is a ``ValueError``."""
    if _HASH.fullmatch(packet_hash) is None:
        raise ValueError("a packet hash is 16 hex digits")
    return packet_hash.upper()


def record_message(conn: sqlite3.Connection, *, device_id: str, identity_id: str, target_kind: str, target_id: str,
                   title: str, direction: str, source_path: str, text: str, observed_at: int,
                   sender_label: str | None = None, attempt_id: str | None = None,
                   packet_hash: str | None = None) -> str | None:
    """One message of ``device_id``'s ``identity_id`` with a contact or in a channel, in the caller's write
    transaction. The holder is the device's assignee now, read here and not taken from the caller; a device no one
    holds records nothing (None), since no one could read it. A ``packet_hash`` the conversation already holds is the
    same packet: its message id, and nothing changes, but that a message first known from its hearings becomes the attempt's
    when the Backend turns out to have transmitted it. ``title`` is the conversation's title from now on."""
    row = conn.execute("SELECT account_id FROM devices_v_principals WHERE device_id = ? "
                       "AND principal = 'assigned_user'", (device_id,)).fetchone()
    if row is None:
        return None
    holder = row[0]
    key = (device_id, holder, identity_id, target_kind, target_id)
    conn.execute("INSERT INTO messaging_conversations (conversation_id, device_id, holder_id, identity_id, "
                 "target_kind, target_id, title, last_activity_at, last_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0) "
                 "ON CONFLICT (device_id, holder_id, identity_id, target_kind, target_id) DO NOTHING",
                 (f"cnv_{secrets.token_hex(16)}", *key, title, observed_at))
    conversation_id = conn.execute(
        "SELECT conversation_id FROM messaging_conversations WHERE device_id = ? AND holder_id = ? "
        "AND identity_id = ? AND target_kind = ? AND target_id = ?", key).fetchone()[0]
    if packet_hash is not None:
        packet_hash = merge_key(packet_hash)
        held = conn.execute("SELECT message_id, attempt_id FROM messaging_messages WHERE conversation_id = ? "
                            "AND packet_hash = ?", (conversation_id, packet_hash)).fetchone()
        if held is not None:
            if held[1] is None and _transmitted(direction, source_path, attempt_id):
                conn.execute("UPDATE messaging_messages SET direction = ?, source_path = ?, attempt_id = ?, "
                             "sender_label = ?, observed_at = ? WHERE message_id = ?",
                             (direction, source_path, attempt_id, sender_label, observed_at, held[0]))
                _set_activity(conn, conversation_id)
            return held[0]
    message_id = f"msg_{secrets.token_hex(16)}"
    seq = conn.execute(
        "INSERT INTO messaging_messages (message_id, conversation_id, direction, source_path, sender_label, text, "
        "observed_at, attempt_id, packet_hash, initial) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, "
        "NOT EXISTS (SELECT 1 FROM identity_v_first_sign_ins WHERE account_id = ?)) RETURNING seq",
        (message_id, conversation_id, direction, source_path, sender_label, text, observed_at, attempt_id,
         packet_hash, holder)).fetchone()[0]
    conn.execute("UPDATE messaging_conversations SET title = ?, last_activity_at = max(last_activity_at, ?), "
                 "last_seq = ? WHERE conversation_id = ?", (title, observed_at, seq, conversation_id))
    return message_id


def _set_activity(conn: sqlite3.Connection, conversation_id: str) -> None:
    """The conversation's newest ``observed_at`` again, after a message of it was given another."""
    conn.execute("UPDATE messaging_conversations SET last_activity_at = (SELECT max(observed_at) FROM messaging_messages "
                 "WHERE conversation_id = ?) WHERE conversation_id = ?", (conversation_id, conversation_id))


def record_observed(conn: sqlite3.Connection, *, device_id: str, identity_id: str, target_kind: str, target_id: str,
                    title: str, text: str, packet_hash: str, observer_id: str, observed_at: int, now: int,
                    sender_label: str | None = None) -> str | None:
    """One hearing by ``observer_id`` of a decrypted message to ``device_id``'s ``identity_id``, in the caller's write
    transaction. A packet the conversation does not hold yet is a new inbound message; one it holds is that message, heard
    by one more observer, or by one that is already counted. An inbound message has the time it was first heard, whichever
    hearing is recorded first. A reader of the event log is told of what changed for them (``message`` and
    ``conversation``) and of nothing else. Returns the message's id, the same for every hearing of a packet, or None when
    no one holds the device."""
    packet_hash = merge_key(packet_hash)
    find = ("SELECT m.seq, m.message_id, c.conversation_id, c.holder_id, m.direction, m.source_path, m.attempt_id, "
            "m.observed_at FROM messaging_messages m JOIN messaging_conversations c USING (conversation_id) "
            "JOIN devices_v_principals p ON p.device_id = c.device_id AND p.account_id = c.holder_id "
            "AND p.principal = 'assigned_user' WHERE c.device_id = ? AND c.identity_id = ? AND c.target_kind = ? "
            "AND c.target_id = ? AND m.packet_hash = ?")
    key = (device_id, identity_id, target_kind, target_id, packet_hash)
    held = conn.execute(find, key).fetchone()
    new = held is None
    if new:
        if record_message(conn, device_id=device_id, identity_id=identity_id, target_kind=target_kind,
                          target_id=target_id, title=title, direction="inbound", source_path="backend", text=text,
                          observed_at=observed_at, sender_label=sender_label, packet_hash=packet_hash) is None:
            return None
        held = conn.execute(find, key).fetchone()
    seq, message_id, conversation_id, holder, direction, source_path, attempt_id, first = held
    heard = conn.execute("INSERT INTO messaging_observations (message_seq, observer_id, observed_at) VALUES (?, ?, ?) "
                         "ON CONFLICT (message_seq, observer_id) DO UPDATE SET observed_at = excluded.observed_at "
                         "WHERE excluded.observed_at < messaging_observations.observed_at",
                         (seq, observer_id, observed_at)).rowcount > 0
    earlier = direction == "inbound" and observed_at < first
    if earlier:
        conn.execute("UPDATE messaging_messages SET observed_at = ? WHERE seq = ?", (observed_at, seq))
        _set_activity(conn, conversation_id)
    kinds = ("message", "conversation") if new or earlier else \
        ("message",) if heard and _transmitted(direction, source_path, attempt_id) else ()
    for kind in kinds:
        store.append(conn, kind, conversation_id, "device", device_id, now, holder_id=holder)
    return message_id


def conversations_page(conn: sqlite3.Connection, account_id: str, scope_sql: str, scope_params: tuple,
                       after: tuple[int, int] | None, n: int) -> list[Conversation]:
    """Up to ``n`` of the caller's conversations, newest activity first, below ``after`` (``(last_activity_at,
    last_seq)`` of the last one shown; None for the first page)."""
    below, below_params = ("", ()) if after is None else (" AND (c.last_activity_at, c.last_seq) < (?, ?)", after)
    rows = conn.execute(
        f"SELECT {_COLUMNS} WHERE {_VISIBLE.format(devices=scope_sql)}{below} "
        "ORDER BY c.last_activity_at DESC, c.last_seq DESC LIMIT ?",
        (account_id, *scope_params, *below_params, n)).fetchall()
    return [Conversation(*r) for r in rows]


def conversation(conn: sqlite3.Connection, account_id: str, scope_sql: str, scope_params: tuple,
                 conversation_id: str) -> Conversation | None:
    """The conversation if the caller may read it; None alike when it is missing or another's."""
    row = conn.execute(
        f"SELECT {_COLUMNS} WHERE {_VISIBLE.format(devices=scope_sql)} AND c.conversation_id = ?",
        (account_id, *scope_params, conversation_id)).fetchone()
    return None if row is None else Conversation(*row)


def unread(conn: sqlite3.Connection, conversation_id: str, account_id: str) -> tuple[int, bool]:
    """``(unread_count, capped)`` for ``account_id``. With a mark the account set, every row above it counts. With
    none, the rows recorded before its first sign-in are read (the initial read mark)."""
    mark = conn.execute("SELECT up_to_seq FROM messaging_read_marks WHERE conversation_id = ? AND account_id = ?",
                        (conversation_id, account_id)).fetchone()
    above, newest_initial = (0, 0) if mark is None else (mark[0], 1)
    count = conn.execute(
        "SELECT count(*) FROM (SELECT 1 FROM messaging_messages WHERE conversation_id = ? AND seq > ? "
        "AND initial <= ? LIMIT ?)", (conversation_id, above, newest_initial, UNREAD_CAP + 1)).fetchone()[0]
    return min(count, UNREAD_CAP), count > UNREAD_CAP


def messages_page(conn: sqlite3.Connection, conversation_id: str, before: int | None, n: int) -> list[Message]:
    """Up to ``n`` messages of a conversation the caller was already found to read, newest first, below ``before``."""
    rows = conn.execute(
        "SELECT seq, message_id, direction, source_path, sender_label, text, observed_at, attempt_id, packet_hash, "
        "(SELECT count(*) FROM messaging_observations o WHERE o.message_seq = seq), "
        "(SELECT min(o.observed_at) FROM messaging_observations o WHERE o.message_seq = seq) "
        "FROM messaging_messages WHERE conversation_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
        (conversation_id, _NEWEST if before is None else before, n)).fetchall()
    return [Message(*r) for r in rows]


def mark_read(conn: sqlite3.Connection, account_id: str, conversation_id: str, up_to: str) -> bool:
    """Move the account's mark up to message ``up_to`` of a conversation it was found to read; never back. False when
    ``up_to`` is not a message of this conversation."""
    row = conn.execute("SELECT seq FROM messaging_messages WHERE message_id = ? AND conversation_id = ?",
                       (up_to, conversation_id)).fetchone()
    if row is None:
        return False
    conn.execute("INSERT INTO messaging_read_marks (conversation_id, account_id, up_to_seq) VALUES (?, ?, ?) "
                 "ON CONFLICT (conversation_id, account_id) DO UPDATE SET up_to_seq = excluded.up_to_seq "
                 "WHERE excluded.up_to_seq > messaging_read_marks.up_to_seq",
                 (conversation_id, account_id, row[0]))
    return True
