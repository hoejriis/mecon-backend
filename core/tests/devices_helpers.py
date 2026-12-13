"""Test helpers for the devices module: a database with every module at its head, made-up accounts written straight
into the identity table, and short ways to run a store function in one write transaction."""
from __future__ import annotations

import json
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


def enrolled(conn: sqlite3.Connection, device_id: str, capabilities: list[str], by: str, *, uid: str | None = None,
             node_key: str | None = None, now: int = T0) -> None:
    """The device as an enrolment left it: its identity (made-up id and key unless given) and a completed enrolment
    whose hello advertised ``capabilities``, opened by the account ``by``. Written below the enrolment routes."""
    import hashlib
    h = hashlib.sha256(device_id.encode()).hexdigest()
    uid, node_key = uid or h[:32], node_key or h
    fleet_id = conn.execute("SELECT fleet_id FROM devices_devices WHERE device_id = ?", (device_id,)).fetchone()[0]
    role = conn.execute("SELECT role FROM devices_devices WHERE device_id = ?", (device_id,)).fetchone()[0]
    conn.execute("DELETE FROM devices_identities WHERE device_id = ?", (device_id,))
    conn.execute("INSERT INTO devices_identities (device_id, device_uid, node_key, binding_nonce, binding_sig, "
                 "enrolment_id, usig_boot, usig_seq, enrolled_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)",
                 (device_id, uid, node_key, h[32:64], "A" * 86 + "==", f"seed-{device_id}", now))
    hello = json.dumps({"hardware": "hw", "firmware_version": "0.3.20", "capabilities": capabilities})
    # at 0 and below, so that the enrolments a test then opens are still numbered from 1
    seq = conn.execute("SELECT coalesce(min(seq), 1) - 1 FROM devices_enrolments").fetchone()[0]
    conn.execute("INSERT INTO devices_enrolments (seq, enrolment_id, job_id, fleet_id, role, enrolee_id, created_by, "
                 "idem_key, request, nonce, state, job_state, created_audit, created_at, updated_at, expires_at, "
                 "device_id, device_uid, node_key, binding_sig, hello) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, "
                 "'completed', 'succeeded', 0, ?, ?, ?, ?, ?, ?, ?, ?)",
                 (seq, f"enr-seed-{-seq}", f"job-seed-{-seq}", fleet_id, role if role in ("companion", "repeater")
                  else "companion", by, by, f"seed-{device_id}", h[:32][::-1], now, now, now + 900, device_id, uid,
                  node_key, "A" * 86 + "==", hello))
