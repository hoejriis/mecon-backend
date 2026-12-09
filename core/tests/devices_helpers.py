"""Test helpers for the devices module: a database with every module at its head, made-up accounts written straight
into the identity table, and short ways to run a store function in one write transaction."""
from __future__ import annotations

import secrets
import sqlite3

from mecon_core import migrations as M
from mecon_core.db import connect, transaction
from mecon_core.devices import store
from mecon_core.registry import MODULES

T0 = 1_900_000_000


def migrated(path: str) -> sqlite3.Connection:
    conn = connect(path)
    M.ensure_framework(conn)
    for m in MODULES:
        M.up(conn, m)
    return conn


def account(conn: sqlite3.Connection, name: str, *, state: str = "active", admin: bool = False) -> str:
    """A made-up account (``<name>@example.org``); returns its id."""
    account_id = f"acc_{secrets.token_hex(16)}"
    conn.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, created_at, "
                 "updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                 (account_id, f"{name}@example.org", name.title(), int(admin), state, T0, T0))
    return account_id


def tx(conn: sqlite3.Connection, fn, *args, **kw):
    """``fn(conn, *args, **kw)`` in one ``BEGIN IMMEDIATE`` transaction."""
    with transaction(conn):
        return fn(conn, *args, **kw)


def fleet(conn: sqlite3.Connection, owner: str, name: str = "north", now: int = T0) -> str:
    return tx(conn, store.create_fleet, name, owner, now)


def member(conn: sqlite3.Connection, fleet_id: str, account_id: str, role: str = "member", now: int = T0) -> None:
    tx(conn, store.grant_role, fleet_id, account_id, role, now)


def device(conn: sqlite3.Connection, fleet_id: str, role: str = "companion", label: str = "handheld",
           now: int = T0) -> str:
    return tx(conn, store.add_device, fleet_id, role, label, now)


def assign(conn: sqlite3.Connection, device_id: str, account_id: str, now: int = T0) -> tuple[str, int]:
    return tx(conn, store.assign, device_id, account_id, now)


def unassign(conn: sqlite3.Connection, device_id: str, now: int = T0) -> tuple[str, str]:
    return tx(conn, store.unassign, device_id, now)


def live(conn: sqlite3.Connection, device_id: str):
    return conn.execute("SELECT account_id, slot FROM devices_assignments WHERE device_id = ? AND ended_at IS NULL",
                        (device_id,)).fetchone()


def raw_assign(conn: sqlite3.Connection, device_id: str, account_id: str, *, slot: int | None = None,
               now: int = T0, **cols) -> None:
    """A hand-written INSERT, below the store: the slot computed as the store does, or the one given."""
    names = ["assignment_id", "device_id", "account_id", "started_at", "started_by", *cols]
    values = [f"asg_{secrets.token_hex(16)}", device_id, account_id, now, "local operator", *cols.values()]
    if slot is None:
        slot_sql = ("(WITH slots(s) AS (VALUES (1), (2), (3), (4), (5)) SELECT min(s) FROM slots WHERE s NOT IN "
                    "(SELECT slot FROM devices_assignments WHERE account_id = ? AND ended_at IS NULL))")
        args = [*values, account_id]
    else:
        slot_sql, args = "?", [*values, slot]
    conn.execute(f"INSERT INTO devices_assignments ({', '.join(names)}, slot) "
                 f"VALUES ({', '.join('?' * len(names))}, {slot_sql})", args)


def events(conn: sqlite3.Connection) -> list[tuple]:
    return conn.execute("SELECT kind, resource_id, audience_kind, audience_id FROM messaging_events "
                        "ORDER BY seq").fetchall()


def audit_rows(conn: sqlite3.Connection) -> list[tuple]:
    return conn.execute("SELECT actor, action, fleet_id, device_id, account_id, assignment_id FROM devices_audit "
                        "ORDER BY seq").fetchall()


REFUSE_AUDIT = ("CREATE TRIGGER test_refuse_audit BEFORE INSERT ON devices_audit "
                "BEGIN SELECT RAISE(ABORT, 'test: the audit log refuses'); END")
