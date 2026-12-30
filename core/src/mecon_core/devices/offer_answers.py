"""Device assignment offers, the receiving half (contracts/reader-core/v1, "Device assignment offers"; ``dm-offer-answer``
of contracts/device-management/v1): the account a device is offered to lists its open offers and declines one.

    POST /reader/assignment-offers/list     listAssignmentOffers    {caller}
    POST /reader/assignment-offers/decline  declineAssignmentOffer  {caller, offer_id, idempotency_key}

The accept is Issue #491's. Until it is served the session lookup never says ``available`` (``identity.service``).

After the session, in this order: 404 when the core does not serve offers; 404 for an offer that is not the caller's or
does not exist; the key (the first answer again, or 409 ``conflict`` for another request); 409 by the state of an offer no
longer pending. A decline asks nothing of the offerer and nothing of who holds the device. A refusal records nothing. The
answer, its audit entry and its key commit together or not at all.
"""
from __future__ import annotations

import json
import sqlite3
import time

from starlette.routing import Route

from .. import access
from ..identity import api as identity_api
from . import offers
from .store import DevicesRefused, audit

READ = "assignment_offers.read"
ANSWER = "assignment_offers.answer"
NAMELESS = "a fleet owner"
NAME_SHOWN = 64  # the contract's longest ``offered_by.display_name``; an account's may be longer
_ROWS = ("SELECT o.seq, o.device_id, d.role, d.label, o.offered_by, o.created_at, o.expires_at, o.state, d.fleet_id "
         "FROM devices_offers o JOIN devices_devices d ON d.device_id = o.device_id ")


def _iso(ts: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


def _offerer(conn: sqlite3.Connection, account_id: str) -> str:
    """The offerer's display name. The identity module stores the address when no name is given: that is no name, and an
    address is never shown."""
    name = (identity_api.display_name(conn, account_id) or "").strip()
    address = (identity_api.address(conn, account_id) or "").strip().lower()
    return NAMELESS if not name or name.lower() == address else name[:NAME_SHOWN]


def _view(conn: sqlite3.Connection, row: tuple, state: str) -> dict:
    """``AssignmentOffer``."""
    seq, device_id, role, label, offered_by, created_at, expires_at = row[:7]
    return {"id": offers.offer_id(seq), "device": {"id": device_id, "role": role, "label": label},
            "offered_by": {"display_name": _offerer(conn, offered_by)}, "created_at": _iso(created_at),
            "expires_at": _iso(expires_at), "state": state}


def listing(conn: sqlite3.Connection, account_id: str, now: int) -> dict:
    """The offers made to the account that are pending now, newest first."""
    rows = conn.execute(_ROWS + "WHERE o.account_id = ? AND o.state = 'pending' AND o.expires_at > ? "
                        "ORDER BY o.created_at DESC, o.seq DESC", (account_id, now)).fetchall()
    return {"items": [_view(conn, r, "pending") for r in rows], "next_cursor": None, "as_of": _iso(now)}


def _asked(conn: sqlite3.Connection, account_id: str, operation: str, wanted: str, key: str,
           now: int) -> tuple[tuple, dict | None]:
    """The account's own offer ``wanted``, and the first answer when this is that request again. Raises the refusal of an
    offer that is not the account's, of a key used for another request, or of an offer no longer pending."""
    seq = offers.number(wanted)
    row = None if seq is None else conn.execute(_ROWS + "WHERE o.seq = ? AND o.account_id = ?",
                                                (seq, account_id)).fetchone()
    if row is None:
        raise DevicesRefused("not_found")
    seen = conn.execute("SELECT operation, offer_seq, body FROM devices_offer_answers WHERE account_id = ? "
                        "AND idem_key = ?", (account_id, key)).fetchone()
    if seen is not None:
        if seen[:2] != (operation, seq):
            raise DevicesRefused("conflict")
        return row, json.loads(seen[2])
    state = offers.state_at(row[7], row[6], now)
    if state != "pending":
        raise DevicesRefused(offers.CLOSED[state])
    return row, None


def decline(conn: sqlite3.Connection, account_id: str, wanted: str, key: str, now: int) -> dict:
    """Decline the account's pending offer ``wanted``, in the caller's write transaction: the offer is ``declined``, one
    ``offer_declined`` entry names it by ids, and nothing is assigned."""
    row, first = _asked(conn, account_id, "decline", wanted, key, now)
    if first is not None:
        return first
    seq, device_id, fleet_id = row[0], row[1], row[8]
    conn.execute("UPDATE devices_offers SET state = 'declined', answered_at = ? WHERE seq = ?", (now, seq))
    audit(conn, now, account_id, "offer_declined", fleet_id=fleet_id, device_id=device_id, account_id=account_id,
          offer_id=offers.offer_id(seq))
    answer = _view(conn, row, "declined")
    conn.execute("INSERT INTO devices_offer_answers (account_id, idem_key, operation, offer_seq, body, answered_at) "
                 "VALUES (?, ?, 'decline', ?, ?, ?)", (account_id, key, seq, json.dumps(answer), now))
    return answer


def _request(*members: str):
    def check(b: object) -> dict:
        if not isinstance(b, dict) or set(b) != {"caller", *members}:
            raise access.Malformed()
        if not all(isinstance(b[m], str) and 1 <= len(b[m]) <= 128 for m in members):
            raise access.Malformed()
        return b
    return check


def routes(identity) -> list[Route]:
    async def run(call, fn) -> tuple[int, dict]:
        if not identity.assignment_offers:
            return 404, access.NOT_FOUND
        now = identity.now()
        try:
            return 200, await call(lambda c: fn(c, now))
        except DevicesRefused as r:
            return (404 if r.code == "not_found" else 409), {"code": r.code, "retryable": False}

    async def listed(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        return await run(identity.read, lambda c, now: listing(c, allowed.account_id, now))

    async def declined(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        return await run(identity.write, lambda c, now: decline(c, allowed.account_id, body["offer_id"],
                                                                body["idempotency_key"], now))

    op = access.core_operation
    return [
        op(identity, "/reader/assignment-offers/list", "listAssignmentOffers", capability=READ, request=_request(),
           answer=listed),
        op(identity, "/reader/assignment-offers/decline", "declineAssignmentOffer", capability=ANSWER,
           request=_request("offer_id", "idempotency_key"), answer=declined),
    ]
