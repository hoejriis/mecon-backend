"""The messaging module's directory: the messaging identities of each account. Internal to the module.

An identity belongs to one account (``account_id``) and names the Companion that carries it (``device_id``, or none). A
read names both in its query: the row is the caller's own, and its ``device_id`` is shown only when that device is in the
caller's scope subquery now. So a user the Companion was taken from keeps the identity with no device, and a new holder
gets nothing of the former holder's identity.

A Companion carries at most one identity that may send (the schema holds it); any other on it only receives.
"""
from __future__ import annotations

import secrets
import sqlite3
from dataclasses import dataclass

PREFIX_LENGTH = 8  # hex digits of the public key an answer shows


@dataclass(frozen=True)
class Identity:
    identity_id: str
    display_name: str
    public_key: str
    device_id: str | None  # the Companion that carries it, when the caller holds that Companion now
    may_send: bool


def record_identity(conn: sqlite3.Connection, *, account_id: str, public_key: str, display_name: str,
                    device_id: str | None, may_send: bool) -> str:
    """The account's identity with this public key (64 lowercase hex digits), in the caller's write transaction: a new
    one, or the one the account has, with its name, Companion and right to send as given now. Its id. An identity that
    may send takes the Companion's place from the one that had it, whoever's that was; that one is left with none."""
    if may_send and device_id is not None:
        conn.execute("UPDATE messaging_identities SET device_id = NULL WHERE device_id = ? AND may_send = 1 "
                     "AND (account_id, public_key) != (?, ?)", (device_id, account_id, public_key))
    return conn.execute(
        "INSERT INTO messaging_identities (identity_id, account_id, public_key, display_name, device_id, may_send) "
        "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (account_id, public_key) DO UPDATE SET "
        "display_name = excluded.display_name, device_id = excluded.device_id, may_send = excluded.may_send "
        "RETURNING identity_id",
        (f"idn_{secrets.token_hex(16)}", account_id, public_key, display_name, device_id, int(may_send))).fetchone()[0]


def identities(conn: sqlite3.Connection, account_id: str, scope_sql: str, scope_params: tuple,
               carried_only: bool) -> list[Identity]:
    """The account's identities, the one recorded first first. ``carried_only`` leaves out those with no Companion in
    the scope."""
    rows = conn.execute(
        "SELECT identity_id, display_name, public_key, carried_by, may_send FROM (SELECT *, "
        f"CASE WHEN device_id IN ({scope_sql}) THEN device_id END AS carried_by "
        "FROM messaging_identities WHERE account_id = ?) WHERE carried_by IS NOT NULL OR NOT ? ORDER BY seq",
        (*scope_params, account_id, int(carried_only))).fetchall()
    return [Identity(*r[:4], bool(r[4])) for r in rows]
