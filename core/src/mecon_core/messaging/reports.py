"""Local send reports (``messaging_local_sends``) and their link to what this core observed. Internal to the module.

A report of a send that went out (``transmitted`` or ``acked``) is one outbound message of the history; a report of
``failed``, ``timed_out`` or ``unknown`` is recorded and is none. The report and this core's own observation of the
transmission may arrive in either order. They are linked on packet evidence: the same ``packet_hash``, or, for a report
with none, the same text with ``sent_at`` within ``LINK_WINDOW_S`` of the observation, the oldest not yet linked first.
The message keeps the id it was first listed under. A report transmits nothing.
"""
from __future__ import annotations

import secrets
import sqlite3
from dataclasses import dataclass

from . import history

LINK_WINDOW_S = 60
WENT_OUT = ("transmitted", "acked")
_COLUMNS = ("report_id, client_attempt_id, report, identity_id, local_path, status, matched, message_id, created_at, "
            "updated_at FROM messaging_local_sends")


@dataclass(frozen=True)
class Report:
    report_id: str
    client_attempt_id: str
    report: str
    identity_id: str
    local_path: str
    status: str
    matched: int
    message_id: str | None
    created_at: int
    updated_at: int


def by_client_id(conn: sqlite3.Connection, account_id: str, client_attempt_id: str) -> Report | None:
    """The account's own report under this ``client_attempt_id``."""
    row = conn.execute(f"SELECT {_COLUMNS} WHERE holder_id = ? AND client_attempt_id = ?",
                       (account_id, client_attempt_id)).fetchone()
    return None if row is None else Report(*row)


def record(conn: sqlite3.Connection, key: history.Key, r: dict, canonical: str, *, title: str, sent_at: int,
           now: int) -> Report:
    """One new report of ``r`` (a ``LocalSendReport`` with its hash in uppercase) in the caller's write transaction,
    linked to the observed message or listed as a new one when it went out."""
    report_id = f"lsr_{secrets.token_hex(16)}"
    text, packet_hash = r["content"]["text"], r.get("packet_hash")
    status = r["status"]
    if status == "acked" and key.target_kind != "contact":
        status = "transmitted"  # a channel has no one to acknowledge it
    message_id, matched = None, False
    if status in WENT_OUT:
        held = (history.by_packet(conn, key, packet_hash) if packet_hash is not None
                else history.oldest_unlinked(conn, key, text, sent_at - LINK_WINDOW_S, sent_at + LINK_WINDOW_S))
        if held is not None:
            # A message another report listed and nothing observed yet is not a match.
            owner = conn.execute("SELECT matched FROM messaging_local_sends WHERE message_id = ?",
                                 (held.message_id,)).fetchone()
            message_id, matched = held.message_id, owner is None or bool(owner[0])
            history.link_attempt(conn, message_id, report_id)
        else:
            # A device clock ahead of this core's does not put the conversation above what comes after it.
            message_id = history.record_message(
                conn, device_id=key.device_id, identity_id=key.identity_id, target_kind=key.target_kind,
                target_id=key.target_id, title=title, direction="outbound",
                source_path="ble" if r["local_path"] == "ble" else "unknown", text=text,
                observed_at=max(0, min(sent_at, now)), attempt_id=report_id, packet_hash=packet_hash,
                holder=key.holder)
    conn.execute("INSERT INTO messaging_local_sends (report_id, holder_id, client_attempt_id, report, device_id, "
                 "identity_id, target_kind, target_id, text, packet_hash, local_path, status, sent_at, message_id, "
                 "matched, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                 (report_id, key.holder, r["client_attempt_id"], canonical, key.device_id, key.identity_id,
                  key.target_kind, key.target_id, text, packet_hash, r["local_path"], status, sent_at, message_id,
                  int(matched), now, now))
    return by_client_id(conn, key.holder, r["client_attempt_id"])


def _observed(conn: sqlite3.Connection, message_id: str, now: int) -> None:
    """The report that listed this message now has this core's own observation of it."""
    conn.execute("UPDATE messaging_local_sends SET matched = 1, updated_at = ? WHERE message_id = ? AND matched = 0",
                 (now, message_id))


def _waiting(conn: sqlite3.Connection, key: history.Key, text: str, observed_at: int) -> str | None:
    """The message of the oldest report without a hash that an observation of ``text`` at ``observed_at`` is."""
    row = conn.execute(
        "SELECT message_id FROM messaging_local_sends WHERE device_id = ? AND holder_id = ? AND identity_id = ? "
        "AND target_kind = ? AND target_id = ? AND matched = 0 AND message_id IS NOT NULL AND packet_hash IS NULL "
        "AND text = ? AND sent_at BETWEEN ? AND ? ORDER BY sent_at, seq LIMIT 1",
        (key.device_id, key.holder, key.identity_id, key.target_kind, key.target_id, text,
         observed_at - LINK_WINDOW_S, observed_at + LINK_WINDOW_S)).fetchone()
    return None if row is None else row[0]


def record_observed_outbound(conn: sqlite3.Connection, *, device_id: str, identity_id: str, target_kind: str,
                             target_id: str, title: str, text: str, observed_at: int, source_path: str = "backend",
                             packet_hash: str | None = None, attempt_id: str | None = None,
                             sender_label: str | None = None) -> str | None:
    """An outbound message this core observed, in the caller's write transaction: what ingestion records it through.
    ``attempt_id`` names the Backend attempt whose transmission it is, when the caller knows. Returns the id of the
    history message it is: one already listed for its hash or attempt, one a local report listed, or a new one. None
    for a device no one holds."""
    holder = history.assignee(conn, device_id)
    if holder is None:
        return None
    key = history.Key(device_id, holder, identity_id, target_kind, target_id)
    if packet_hash is not None:
        packet_hash = packet_hash.upper()
    held = None if packet_hash is None else history.by_packet(conn, key, packet_hash)
    if held is None and attempt_id is not None:
        held = history.by_attempt(conn, key, attempt_id)
    message_id = None if held is None else held.message_id
    if message_id is None and attempt_id is None:
        message_id = _waiting(conn, key, text, observed_at)
    if message_id is None:
        return history.record_message(
            conn, device_id=device_id, identity_id=identity_id, target_kind=target_kind, target_id=target_id,
            title=title, direction="outbound", source_path=source_path, text=text, observed_at=observed_at,
            sender_label=sender_label, attempt_id=attempt_id, packet_hash=packet_hash)
    if packet_hash is not None:
        history.set_packet_hash(conn, message_id, packet_hash)
    _observed(conn, message_id, observed_at)
    return message_id
