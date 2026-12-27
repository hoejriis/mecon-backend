"""The messaging module's message history: conversations, messages and read marks. Internal to the module.

**Scope.** A conversation carries the device it belongs to and ``holder_id``, the account that held that device when its
messages were recorded. Every read names both in its query (``_VISIBLE``): the caller is the holder, and the device is in
the caller's scope subquery now. So a user the device was taken from reads nothing, and a new holder gets nothing of the
former holder's history. Conversation ids are therefore per caller.

**Order.** Messages are ordered by ``seq``, the order this core recorded them in: a list is newest first by it, a read
mark is a position in it, and ``unread_count`` counts the rows above the mark. Conversations are ordered by their newest
``observed_at``, then by the ``seq`` of their last message.
"""
from __future__ import annotations

import secrets
import sqlite3
from dataclasses import dataclass

UNREAD_CAP = 999  # ``unread_count`` is never above this; a higher true count carries ``unread_count_capped``
_NEWEST = 2 ** 63 - 1

# The one rule of who reads a conversation; its parameters are the caller's account id, then the device scope's.
_VISIBLE = "c.holder_id = ? AND c.device_id IN ({devices})"
_COLUMNS = ("c.conversation_id, c.identity_id, c.target_kind, c.target_id, c.title, c.last_activity_at, c.last_seq "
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


def record_message(conn: sqlite3.Connection, *, device_id: str, identity_id: str, target_kind: str, target_id: str,
                   title: str, direction: str, source_path: str, text: str, observed_at: int,
                   sender_label: str | None = None, attempt_id: str | None = None,
                   packet_hash: str | None = None, holder: str | None = None) -> str | None:
    """One message of ``device_id``'s ``identity_id`` with a contact or in a channel, in the caller's write
    transaction. The holder is the device's assignee now, read here and not taken from the caller; a device no one
    holds records nothing (None), since no one could read it, and neither does a ``holder`` that is given and is not the
    assignee. A ``packet_hash`` the conversation already holds is the
    same packet heard again: its message id, and nothing changes. ``title`` is the conversation's title from now on."""
    assigned = assignee(conn, device_id)
    if assigned is None or (holder is not None and holder != assigned):
        return None
    holder = assigned
    key = (device_id, holder, identity_id, target_kind, target_id)
    conn.execute("INSERT INTO messaging_conversations (conversation_id, device_id, holder_id, identity_id, "
                 "target_kind, target_id, title, last_activity_at, last_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0) "
                 "ON CONFLICT (device_id, holder_id, identity_id, target_kind, target_id) DO NOTHING",
                 (f"cnv_{secrets.token_hex(16)}", *key, title, observed_at))
    conversation_id = conn.execute(
        "SELECT conversation_id FROM messaging_conversations WHERE device_id = ? AND holder_id = ? "
        "AND identity_id = ? AND target_kind = ? AND target_id = ?", key).fetchone()[0]
    if packet_hash is not None:
        held = conn.execute("SELECT message_id FROM messaging_messages WHERE conversation_id = ? AND packet_hash = ?",
                            (conversation_id, packet_hash)).fetchone()
        if held is not None:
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


def assignee(conn: sqlite3.Connection, device_id: str) -> str | None:
    """The account the device is assigned to now."""
    row = conn.execute("SELECT account_id FROM devices_v_principals WHERE device_id = ? "
                       "AND principal = 'assigned_user'", (device_id,)).fetchone()
    return None if row is None else row[0]


@dataclass(frozen=True)
class Key:
    """One conversation as its producers name it."""
    device_id: str
    holder: str
    identity_id: str
    target_kind: str
    target_id: str


@dataclass(frozen=True)
class Held:
    message_id: str
    attempt_id: str | None
    packet_hash: str | None


_HELD = ("SELECT m.message_id, m.attempt_id, m.packet_hash FROM messaging_messages m "
         "JOIN messaging_conversations c USING (conversation_id) WHERE c.device_id = ? AND c.holder_id = ? "
         "AND c.identity_id = ? AND c.target_kind = ? AND c.target_id = ?")


def _held(conn: sqlite3.Connection, key: Key, where: str, params: tuple) -> Held | None:
    row = conn.execute(f"{_HELD} AND {where} ORDER BY m.observed_at, m.seq LIMIT 1",
                       (key.device_id, key.holder, key.identity_id, key.target_kind, key.target_id,
                        *params)).fetchone()
    return None if row is None else Held(*row)


def by_packet(conn: sqlite3.Connection, key: Key, packet_hash: str) -> Held | None:
    return _held(conn, key, "m.packet_hash = ?", (packet_hash,))


def by_attempt(conn: sqlite3.Connection, key: Key, attempt_id: str) -> Held | None:
    return _held(conn, key, "m.attempt_id = ?", (attempt_id,))


def oldest_unlinked(conn: sqlite3.Connection, key: Key, text: str, earliest: int, latest: int) -> Held | None:
    """The oldest outbound message of this text, observed in the window, that no attempt or report has."""
    return _held(conn, key, "m.direction = 'outbound' AND m.attempt_id IS NULL AND m.text = ? "
                            "AND m.observed_at BETWEEN ? AND ?", (text, earliest, latest))


def link_attempt(conn: sqlite3.Connection, message_id: str, attempt_id: str) -> None:
    conn.execute("UPDATE messaging_messages SET attempt_id = ? WHERE message_id = ? AND attempt_id IS NULL",
                 (attempt_id, message_id))


def set_packet_hash(conn: sqlite3.Connection, message_id: str, packet_hash: str) -> None:
    conn.execute("UPDATE messaging_messages SET packet_hash = ? WHERE message_id = ? AND packet_hash IS NULL",
                 (packet_hash, message_id))


def ensure_conversation(conn: sqlite3.Connection, *, device_id: str, holder: str, identity_id: str, target_kind: str,
                        target_id: str, title: str, at: int, order: int) -> None:
    """The conversation of this device, holder, identity and target, made if it is not there; one that is there is left
    as it is. ``order`` (below zero, one per caller) stands for the ``last_seq`` of a conversation with no message, so
    that no two tie in the list's order; the first message replaces it."""
    conn.execute("INSERT INTO messaging_conversations (conversation_id, device_id, holder_id, identity_id, "
                 "target_kind, target_id, title, last_activity_at, last_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) "
                 "ON CONFLICT (device_id, holder_id, identity_id, target_kind, target_id) DO NOTHING",
                 (f"cnv_{secrets.token_hex(16)}", device_id, holder, identity_id, target_kind, target_id, title, at,
                  order))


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
        "SELECT seq, message_id, direction, source_path, sender_label, text, observed_at, attempt_id, packet_hash "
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
