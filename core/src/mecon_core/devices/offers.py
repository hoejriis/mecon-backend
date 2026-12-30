"""Device assignment offers, the offering half (contracts/device-management/v1, ``dm-offer`` and its rules). Internal to
the module; ``api`` exposes what the jobs module's preview and apply use, and ``reads`` serves the list.

An offer names a device, the account or the email address it is offered to and the account that offers it. It is not a change of the device:
it assigns nothing, makes no job and leaves the device's revision as it was. It is ``pending`` until it is answered,
withdrawn or its time is up, and every other state is final (the schema's rule, devices step 6).

**Expiry is the clock's.** A pending offer is ``expired`` once ``now >= expires_at``, in every read, with nothing run
(``state_at``). Its row still says ``pending`` until the next offer for the device is made: the schema allows one
``pending`` row per device, so ``make`` first writes ``expired`` on a row whose time is up. That writes no audit entry
(``dm-offer-audit``).

**An offer to an address** (``dm-offer-address``) names the normalised address and no account, and nothing here looks the
address up: what is checked, stored, answered and audited is the same whether or not an account has it. The owners of the
fleet read the address (``offered_to``); an audit entry names the offer and never the address.

Every function takes a connection and runs in the caller's transaction, so an offer, the withdrawal of the older one and
their audit entries commit together or not at all.
"""
from __future__ import annotations

import re
import sqlite3

from . import store
from .store import SLOTS, DevicesRefused, audit, live_holder

# The refusal for an offer that is no longer pending, by its state (``dm-offer-withdraw``).
CLOSED = {"expired": "offer_expired", "accepted": "offer_answered", "declined": "offer_answered",
          "withdrawn": "offer_withdrawn"}
_OFFER_ID = re.compile(r"aoff-([1-9][0-9]{0,17})")
TTL_DEFAULT_S = 604800
TTL_MIN_S = 300
TTL_MAX_S = 604800
_COLUMNS = "seq, device_id, account_id, offered_by, state, created_at, expires_at, answered_at, withdrawn_at, address"


def offer_id(seq: int) -> str:
    return f"aoff-{seq}"


def state_at(state: str, expires_at: int, now: int) -> str:
    return "expired" if state == "pending" and now >= expires_at else state


def view(row: tuple, now: int) -> dict:
    """The offer as the owners of the fleet read it: ids (or the address it was made to), its state and
    its times (``DeviceAssignmentOffer``)."""
    seq, device_id, account_id, offered_by, state, created_at, expires_at, answered_at, withdrawn_at, address = row
    out = {"id": offer_id(seq), "device_id": device_id, "offered_by": offered_by,
           "state": state_at(state, expires_at, now), "created_at": created_at, "expires_at": expires_at}
    out.update({"offered_to": address} if address is not None else {"account_id": account_id})
    if answered_at is not None:
        out["answered_at"] = answered_at
    if withdrawn_at is not None:
        out["withdrawn_at"] = withdrawn_at
    return out


def of_device(conn: sqlite3.Connection, device_id: str, now: int) -> list[dict]:
    """Every offer of the device, in every state, newest first."""
    return [view(r, now) for r in conn.execute(
        f"SELECT {_COLUMNS} FROM devices_offers WHERE device_id = ? ORDER BY seq DESC", (device_id,))]


def _pending(conn: sqlite3.Connection, device_id: str, now: int) -> tuple[int, str | None] | None:
    """(number, account offered or None for an address) of the device's pending offer now, or None."""
    return conn.execute("SELECT seq, account_id FROM devices_offers WHERE device_id = ? AND state = 'pending' "
                        "AND expires_at > ?", (device_id, now)).fetchone()


def pending(conn: sqlite3.Connection, device_id: str, now: int) -> str | None:
    """The id of the device's pending offer now, or None."""
    row = _pending(conn, device_id, now)
    return None if row is None else offer_id(row[0])


def check(conn: sqlite3.Connection, device_id: str, account_id: str | None) -> None:
    """Refuse an offer where an assignment would be (``dm-offer-refusals``), as the records are now: the account is not
    an active owner or member of the device's fleet, the device has an assignee, or the account holds five devices. An offer to an
    address (no ``account_id``) is refused for the device alone: a refusal for an account would say that the address has one."""
    if account_id is not None and conn.execute("SELECT 1 FROM devices_devices d JOIN devices_v_fleet_principals p ON p.fleet_id = d.fleet_id "
                    "WHERE d.device_id = ? AND p.account_id = ?", (device_id, account_id)).fetchone() is None:
        raise DevicesRefused("user_not_in_fleet")
    if live_holder(conn, device_id) is not None:
        raise DevicesRefused("device_assigned")
    if account_id is not None:
        check_limit(conn, account_id)


def check_limit(conn: sqlite3.Connection, account_id: str) -> None:
    """Refuse an account that holds as many devices as it may."""
    held = conn.execute("SELECT count(*) FROM devices_assignments WHERE account_id = ? AND ended_at IS NULL",
                        (account_id,)).fetchone()[0]
    if held >= SLOTS:
        raise DevicesRefused("assignment_limit")


def number(wanted: str) -> int | None:
    """The number in an offer's id, or None for a text no offer has as its id."""
    m = _OFFER_ID.fullmatch(wanted)
    return None if m is None else int(m.group(1))


def open_offer(conn: sqlite3.Connection, device_id: str, wanted: str, now: int) -> tuple[int, str | None]:
    """(number, account offered or None for an address) of the device's offer ``wanted``, pending now. One that does not exist, or is another
    device's, is ``not_found``; one that is no longer pending is refused by its state (``CLOSED``)."""
    seq = number(wanted)
    row = None if seq is None else conn.execute(
        "SELECT seq, account_id, state, expires_at FROM devices_offers WHERE seq = ? AND device_id = ?",
        (seq, device_id)).fetchone()
    if row is None:
        raise DevicesRefused("not_found")
    state = state_at(row[2], row[3], now)
    if state != "pending":
        raise DevicesRefused(CLOSED[state])
    return row[0], row[1]


def _withdraw(conn: sqlite3.Connection, seq: int, now: int) -> None:
    conn.execute("UPDATE devices_offers SET state = 'withdrawn', withdrawn_at = ? WHERE seq = ?", (now, seq))


def _read(conn: sqlite3.Connection, seq: int, now: int) -> dict:
    return view(conn.execute(f"SELECT {_COLUMNS} FROM devices_offers WHERE seq = ?", (seq,)).fetchone(), now)


def withdraw(conn: sqlite3.Connection, device_id: str, fleet_id: str, wanted: str, now: int, actor: str,
             preview_id: str) -> tuple[dict, int]:
    """Withdraw the device's pending offer ``wanted``, whoever made it. Returns the offer and its entry's number."""
    seq, account_id = open_offer(conn, device_id, wanted, now)
    _withdraw(conn, seq, now)
    entry = audit(conn, now, actor, "offer_withdrawn", fleet_id=fleet_id, device_id=device_id, account_id=account_id,
                  preview_id=preview_id, offer_id=offer_id(seq))
    return _read(conn, seq, now), entry


def end_credentials(conn: sqlite3.Connection, device_id: str, change: str, now: int, actor: str,
                    preview_id: str | None = None) -> dict:
    """``store.end_credentials``, and the withdrawal of the device's pending offer with it: nobody is offered a device
    that was removed, revoked or reported lost. The withdrawal's entry follows the change's own and names the fleet the
    device was in."""
    return _with_offer(conn, device_id, store.end_credentials(conn, device_id, change, now, actor, preview_id), now,
                       actor, preview_id)


def move(conn: sqlite3.Connection, device_id: str, fleet_id: str, now: int, actor: str,
         preview_id: str | None = None) -> dict:
    """``store.move``, and the withdrawal of the device's pending offer with it: an offer is made for a device in its
    fleet. The withdrawal's entry follows the move's own and names the fleet the device left."""
    return _with_offer(conn, device_id, store.move(conn, device_id, fleet_id, now, actor, preview_id), now, actor,
                       preview_id)


def _with_offer(conn: sqlite3.Connection, device_id: str, done: dict, now: int, actor: str,
                preview_id: str | None) -> dict:
    """Withdraw the pending offer of a device whose change ``done`` was just made, with an entry in the fleet it was in."""
    offered = _pending(conn, device_id, now)
    if offered is not None:
        _withdraw(conn, offered[0], now)
        audit(conn, now, actor, "offer_withdrawn", fleet_id=done["fleet"], device_id=device_id, account_id=offered[1],
              preview_id=preview_id, offer_id=offer_id(offered[0]))
    return done


def withdraw_removed(conn: sqlite3.Connection, fleet_id: str, account_id: str, now: int) -> list[str]:
    """Withdraw the pending offers to an account that left the fleet, of the devices in it, as the system, with one entry
    each (``dm-offer-member-removed``). Its offers in other fleets and other accounts' offers stay. Returns their ids."""
    open_ = conn.execute("SELECT o.seq, o.device_id FROM devices_offers o JOIN devices_devices d ON d.device_id = o.device_id "
                         "WHERE d.fleet_id = ? AND o.account_id = ? AND o.state = 'pending' AND o.expires_at > ? "
                         "ORDER BY o.seq", (fleet_id, account_id, now)).fetchall()
    for seq, device_id in open_:
        _withdraw(conn, seq, now)
        audit(conn, now, store.SYSTEM, "offer_withdrawn", offer_id=offer_id(seq), fleet_id=fleet_id, device_id=device_id,
              account_id=account_id)
    return [offer_id(seq) for seq, _ in open_]


def make(conn: sqlite3.Connection, device_id: str, fleet_id: str, account_id: str | None, ttl_s: int, now: int,
         actor: str, preview_id: str, address: str | None = None) -> tuple[dict, int]:
    """Make the offer, to an account or to an address, withdraw the device's older pending one, and write an entry for each. Returns the offer and the
    number of its ``offer_made`` entry."""
    older = _pending(conn, device_id, now)
    conn.execute("UPDATE devices_offers SET state = 'expired' WHERE device_id = ? AND state = 'pending' "
                 "AND expires_at <= ?", (device_id, now))
    if older is not None:
        _withdraw(conn, older[0], now)
    seq = conn.execute("INSERT INTO devices_offers (device_id, account_id, address, offered_by, created_at, expires_at) "
                       "VALUES (?, ?, ?, ?, ?, ?)",
                       (device_id, account_id, address, actor, now, now + ttl_s)).lastrowid
    ids = {"fleet_id": fleet_id, "device_id": device_id, "preview_id": preview_id}
    made = audit(conn, now, actor, "offer_made", account_id=account_id, offer_id=offer_id(seq), **ids)
    if older is not None:
        audit(conn, now, actor, "offer_withdrawn", account_id=older[1], offer_id=offer_id(older[0]),
              replaced_by_offer_id=offer_id(seq), **ids)
    return _read(conn, seq, now), made
