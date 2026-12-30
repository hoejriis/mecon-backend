"""The messaging module's directory: the messaging identities of each account, the contacts of each fleet and the
channels its devices carry. Internal to the module.

**Identities.** An identity belongs to one account (``account_id``) and names the Companion that carries it (``device_id``, or none). A
read names both in its query: the row is the caller's own, and its ``device_id`` is shown only when that device is in the
caller's scope subquery now. So a user the Companion was taken from keeps the identity with no device, and a new holder
gets nothing of the former holder's identity.

A Companion carries at most one identity that may send (the schema holds it); any other on it only receives.

**Contacts.** A contact is a record of one fleet: the same node known to two fleets is two records with two ids, so
nothing of one fleet's record (its name, when it was heard, that it exists) is in the other's. A caller sees the records
of a fleet in its scope subquery that a device now in that fleet holds or that the fleet's observers heard in the last
``HEARD_S``; and, whoever holds them, the peers of its own conversations (``history``'s rule of whose those are).

**Labels.** A caller's label, favourite and revision of a contact are the account's own row: no other account's read
joins it, and nothing of it goes to a device.

**Channels.** A channel is what a device reports of it: its name, its visibility and the one-byte hash of its key. The
key is never given to this module and has no column. Devices of one fleet that report the same three carry one channel,
with one id; devices of two fleets carry two. A caller sees the channels carried by the devices in its scope subquery,
and an answer never says who else carries one.
"""
from __future__ import annotations

import secrets
import sqlite3
from collections.abc import Iterable
from dataclasses import dataclass, replace

PREFIX_LENGTH = 8  # hex digits of the public key an answer shows
HEARD_S = 7 * 86_400  # how long a contact only the fleet's observers heard stays listed: the contract's "recently"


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


@dataclass(frozen=True)
class Contact:
    seq: int
    contact_id: str
    display_name: str
    public_key: str
    kind: str
    heard_at: int | None
    label: str | None = None  # this and the next two are the caller's own
    favourite: bool = False
    revision: int = 0


class RevisionConflict(Exception):
    """``expected_revision`` is not the account's revision of the contact now."""


def _contact(conn: sqlite3.Connection, fleet_id: str, public_key: str, display_name: str, kind: str) -> str:
    """The fleet's record of this node, made when there is none; its id. A record the node's own advertisement named
    (``heard_at``) keeps that name and kind."""
    conn.execute(
        "INSERT INTO messaging_contacts (contact_id, fleet_id, public_key, display_name, kind) VALUES (?, ?, ?, ?, ?) "
        "ON CONFLICT (fleet_id, public_key) DO UPDATE SET display_name = excluded.display_name, kind = excluded.kind "
        "WHERE messaging_contacts.heard_at IS NULL",
        (f"con_{secrets.token_hex(16)}", fleet_id, public_key, display_name, kind))
    return conn.execute("SELECT contact_id FROM messaging_contacts WHERE fleet_id = ? AND public_key = ?",
                        (fleet_id, public_key)).fetchone()[0]


def record_held_contacts(conn: sqlite3.Connection, device_id: str,
                         contacts: Iterable[tuple[str, str, str]]) -> dict[str, str]:
    """All the contacts a device holds, as its inventory was read: ``(public_key, display_name, kind)`` each, in the
    caller's write transaction. They replace what was recorded for the device. The ids by public key, of the fleet the
    device is in now. A device never read here holds none."""
    conn.execute("DELETE FROM messaging_contact_holders WHERE device_id = ?", (device_id,))
    row = conn.execute("SELECT fleet_id FROM devices_v_principals WHERE device_id = ? LIMIT 1", (device_id,)).fetchone()
    if row is None:
        return {}
    ids = {key: _contact(conn, row[0], key, name, kind) for key, name, kind in contacts}
    conn.executemany("INSERT INTO messaging_contact_holders (contact_id, device_id) VALUES (?, ?)",
                     [(i, device_id) for i in ids.values()])
    return ids


def record_heard_contact(conn: sqlite3.Connection, *, fleet_id: str, public_key: str, display_name: str, kind: str,
                         heard_at: int) -> str:
    """One node's advertisement heard by an observer of the fleet, in the caller's write transaction; the contact's id.
    An advertisement older than the last one changes nothing."""
    contact_id = _contact(conn, fleet_id, public_key, display_name, kind)
    conn.execute("UPDATE messaging_contacts SET display_name = ?, kind = ?, heard_at = ? WHERE contact_id = ? "
                 "AND (heard_at IS NULL OR heard_at <= ?)", (display_name, kind, heard_at, contact_id, heard_at))
    return contact_id


def contacts_page(conn: sqlite3.Connection, account_id: str, fleets: tuple[str, tuple], devices: tuple[str, tuple],
                  now: int, after: int, n: int, contact_id: str | None = None) -> list[Contact]:
    """Up to ``n`` contacts the account may see, in the order they were recorded, above ``after``; only ``contact_id``
    when it is given. ``fleets`` and ``devices`` are the caller's scope subqueries, each with its parameters."""
    rows = conn.execute(
        "SELECT c.seq, c.contact_id, c.display_name, c.public_key, c.kind, c.heard_at, l.label, "
        "coalesce(l.favourite, 0), coalesce(l.revision, 0) FROM messaging_contacts c "
        "LEFT JOIN messaging_contact_labels l ON l.contact_id = c.contact_id AND l.account_id = ? "
        f"WHERE c.seq > ? AND (? IS NULL OR c.contact_id = ?) AND ((c.fleet_id IN ({fleets[0]}) AND (c.heard_at > ? OR EXISTS ("
        "SELECT 1 FROM messaging_contact_holders h JOIN devices_v_principals d ON d.device_id = h.device_id "
        "WHERE h.contact_id = c.contact_id AND d.fleet_id = c.fleet_id))) "
        "OR c.contact_id IN (SELECT v.target_id FROM messaging_conversations v WHERE v.target_kind = 'contact' "
        f"AND v.holder_id = ? AND v.device_id IN ({devices[0]}))) ORDER BY c.seq LIMIT ?",
        (account_id, after, contact_id, contact_id, *fleets[1], now - HEARD_S, account_id, *devices[1], n)).fetchall()
    return [Contact(*r[:7], bool(r[7]), r[8]) for r in rows]


def annotate(conn: sqlite3.Connection, account_id: str, c: Contact, change: dict) -> Contact:
    """The account's ``label`` and ``favourite`` of a contact it was found to see, as ``change`` sets them, in the
    caller's write transaction. A change raises the revision by one; setting what is there already does not. With an
    ``expected_revision`` that is not the revision now, ``RevisionConflict`` and nothing changes."""
    if change.get("expected_revision", c.revision) != c.revision:
        raise RevisionConflict()
    label, favourite = change.get("label", c.label), change.get("favourite", c.favourite)
    if (label, favourite) == (c.label, c.favourite):
        return c
    conn.execute("INSERT INTO messaging_contact_labels (contact_id, account_id, label, favourite, revision) "
                 "VALUES (?, ?, ?, ?, ?) ON CONFLICT (contact_id, account_id) DO UPDATE SET label = excluded.label, "
                 "favourite = excluded.favourite, revision = excluded.revision",
                 (c.contact_id, account_id, label, int(favourite), c.revision + 1))
    return replace(c, label=label, favourite=favourite, revision=c.revision + 1)


@dataclass(frozen=True)
class Channel:
    channel_id: str
    name: str
    visibility: str
    key_hash: str  # two lowercase hex digits, or empty when the device did not report it


def record_carried_channels(conn: sqlite3.Connection, device_id: str,
                            channels: Iterable[tuple[str, str, str | None]]) -> list[str]:
    """All the channels a device carries, as its slots were read: ``(name, visibility, one-byte key hash or None)``
    each, in the caller's write transaction. They replace what was recorded for the device. Their ids, in the order
    given. A device never read here carries none."""
    conn.execute("DELETE FROM messaging_channel_carriers WHERE device_id = ?", (device_id,))
    row = conn.execute("SELECT fleet_id FROM devices_v_principals WHERE device_id = ? LIMIT 1", (device_id,)).fetchone()
    if row is None:
        return []
    ids = []
    for name, visibility, key_hash in channels:
        key = (row[0], name, visibility, key_hash or "")
        conn.execute("INSERT INTO messaging_channels (channel_id, fleet_id, name, visibility, key_hash) "
                     "VALUES (?, ?, ?, ?, ?) ON CONFLICT (fleet_id, name, visibility, key_hash) DO NOTHING",
                     (f"chn_{secrets.token_hex(16)}", *key))
        ids.append(conn.execute("SELECT channel_id FROM messaging_channels WHERE fleet_id = ? AND name = ? "
                                "AND visibility = ? AND key_hash = ?", key).fetchone()[0])
    conn.executemany("INSERT INTO messaging_channel_carriers (channel_id, device_id) VALUES (?, ?)",
                     [(i, device_id) for i in dict.fromkeys(ids)])
    return ids


def channels(conn: sqlite3.Connection, scope_sql: str, scope_params: tuple) -> list[Channel]:
    """The channels a device in the scope carries, each once, in the order they were recorded."""
    rows = conn.execute(
        "SELECT channel_id, name, visibility, key_hash FROM messaging_channels WHERE channel_id IN ("
        f"SELECT channel_id FROM messaging_channel_carriers WHERE device_id IN ({scope_sql})) ORDER BY seq",
        scope_params).fetchall()
    return [Channel(*r) for r in rows]
