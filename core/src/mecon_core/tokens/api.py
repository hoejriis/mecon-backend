"""The tokens module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (the tokens and their audit log, and the triggers that revoke tokens when an account is
  disabled, a person's fleet role is removed or changed, or an assignment ends). It depends on the identity and devices steps.
- ``routes``: ``mintToken``, ``listTokens`` and ``revokeToken``, the core operations the facade calls for a browser
  session; a presented bearer, or a caller whose reference is a token, is refused before anything else.
- ``agent_by_secret`` and ``live_agent``: an agent token, checked live, for the session lookup and for every later
  caller-scoped core operation that carries its id as ``session_ref`` (``mecon_core.access``).
- ``verify_device_token``: a bridge or connector token, checked live, for the hold socket and the DFU package fetch.
- ``verify_hold_token`` and ``device_token_live``: the hold socket's two checks: a presented secret, by its own
  binding (the device is the token's), and an open socket's token by id, asked again for as long as the socket is open.
- ``touch``, ``audit_write``: an accepted use's ``last_used_at`` (at most once a minute), a write's audit entry.
- ``end_for_device`` and ``end_for_fleet_transfer``: the revocations that follow an enrolment revoked, a device
  retired and a fleet transferred, for the code that will make those changes (the core has none of them yet).
- ``commands``: ``token mint`` for a throwaway test stack, refused everywhere else.
- ``sweep``: expired agent tokens onto the revocation feed. ``audit_entries``: the audit log.
"""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from ..devices import api as devices_api
from ..migrations import ModuleSpec
from . import commands, store
from .http import routes
from .migrations import STEPS
from .store import (AREAS, CLASSES, EXPIRY_FLOOR_S, LAST_USED_GRANULARITY_S, LIFETIMES, RATE_CAP_PER_MIN,
                    RATE_DEFAULT_PER_MIN, Refusal, is_token_ref)

MODULE = ModuleSpec("tokens", STEPS, depends_on=("identity", "devices"))


@dataclass(frozen=True)
class AgentGrant:
    """A live agent token, as the tables held it on this call."""
    token_id: str
    account_id: str
    areas: tuple[str, ...]
    access: str
    fleet_id: str | None
    rate_limit_per_min: int
    expires_at: int
    stale: bool  # a use now moves last_used_at


@dataclass(frozen=True)
class DeviceGrant:
    """A live bridge or connector token, for the device it was checked against."""
    token_id: str
    cls: str
    device_id: str
    fleet_id: str | None
    stale: bool


def _agent(conn: sqlite3.Connection, row: store.Row | None, now: int) -> AgentGrant | None:
    if row is None or row.cls != "agent" or not store.alive(conn, row, now):
        return None
    return AgentGrant(row.id, row.minted_by, row.areas, row.access, row.fleet_id,  # type: ignore[arg-type]
                      row.rate_limit_per_min, row.expires_at, store.stale(row, now))  # type: ignore[arg-type]


def agent_by_secret(conn: sqlite3.Connection, secret: str, now: int) -> AgentGrant | None:
    """The live agent token whose secret this is, or None: unknown, another class, expired, revoked, or a binding
    that no longer holds (the minter disabled or no longer an Instance Admin) are one answer."""
    return _agent(conn, store.by_secret(conn, secret), now)


def live_agent(conn: sqlite3.Connection, user_id: str, ref: str, now: int) -> AgentGrant | None:
    """The live agent token a caller reference names (its id as ``session_ref``, minted by ``user_id``), or None."""
    row = store.by_id(conn, ref)
    if row is None or row.minted_by != user_id:
        return None
    return _agent(conn, row, now)


def device_in_fleet(conn: sqlite3.Connection, device_id: str, fleet_id: str) -> bool:
    rec = devices_api.device_record(conn, device_id)
    return rec is not None and rec[0] == fleet_id


def verify_device_token(conn: sqlite3.Connection, secret: str, purpose: str, device_id: str,
                        now: int) -> DeviceGrant | None:
    """A token presented at the hold socket of ``device_id`` (``purpose`` ``hold``: a bridge or connector token
    bound to that device) or at the DFU package fetch of a job of ``device_id`` (``dfu``: a connector token bound to
    the job's device; the caller checks that the job is open). Checked live, with no cache. None for every refusal
    alike: unknown, another class, another device, expired, revoked, or a binding that no longer holds."""
    if purpose not in store.PURPOSES:
        raise ValueError(f"purpose must be one of {store.PURPOSES}")
    row = store.by_secret(conn, secret)
    if row is None or row.cls == "agent" or (purpose == "dfu" and row.cls != "connector"):
        return None
    if row.device_id != device_id or not store.alive(conn, row, now):
        return None
    return DeviceGrant(row.id, row.cls, device_id, row.fleet_id, store.stale(row, now))


def verify_hold_token(conn: sqlite3.Connection, secret: str, now: int) -> DeviceGrant | None:
    """A token presented at the hold socket, which names no device: the bridge or connector token whose secret this
    is, checked live against the device it is bound to. None for every refusal alike: unknown, an agent token,
    expired, revoked, or a binding that no longer holds."""
    row = store.by_secret(conn, secret)
    if row is None or row.cls not in ("bridge", "connector") or row.device_id is None:
        return None
    return verify_device_token(conn, secret, "hold", row.device_id, now)


def device_token_live(conn: sqlite3.Connection, token_id: str, device_id: str, now: int) -> bool:
    """Whether the bridge or connector token with this id still opens the hold of ``device_id``: the same checks as
    ``verify_hold_token``, for a socket that is already open."""
    row = store.by_id(conn, token_id)
    return (row is not None and row.cls in ("bridge", "connector") and row.device_id == device_id
            and store.alive(conn, row, now))


def touch(conn: sqlite3.Connection, token_id: str, now: int) -> bool:
    """Record an accepted use of the token, in the caller's write transaction; ``last_used_at`` moves at most once in
    60 seconds."""
    seq = store.parse_id(token_id)
    return seq is not None and store.touch(conn, seq, now)


def audit_write(conn: sqlite3.Connection, token_id: str, area: str, now: int) -> None:
    """The audit entry of a write made with an agent token: the token id beside its account, and the area."""
    row = store.by_id(conn, token_id)
    if row is None or row.cls != "agent":
        raise ValueError("not an agent token")
    store.audit(conn, now, row.minted_by, "token_write", row, area=area)


def token_state(conn: sqlite3.Connection, token_id: str) -> dict | None:
    """A token's record (never its secret or hash), for a holder of an open socket to see a revocation."""
    row = store.by_id(conn, token_id)
    return None if row is None else row.record()


def end_for_device(conn: sqlite3.Connection, device_id: str, reason: str, actor: str, now: int) -> list[str]:
    """Revoke every live token bound to the device, ``enrolment_revoked`` or ``device_retired``, in the caller's write
    transaction (the transaction of that change), one audit entry each. Returns the ids revoked."""
    return store.end_for_device(conn, device_id, reason, actor, now)


def end_for_fleet_transfer(conn: sqlite3.Connection, fleet_id: str, actor: str, now: int) -> list[str]:
    """Revoke every live bridge and connector token of the fleet's devices, ``fleet_transferred``, whoever minted it,
    in the caller's write transaction (the transfer's own), before the owners change. Returns the ids revoked."""
    return store.end_for_fleet_transfer(conn, fleet_id, actor, now)


def sweep(conn: sqlite3.Connection, now: int) -> int:
    return store.sweep(conn, now)


def audit_entries(conn: sqlite3.Connection) -> list[dict]:
    return store.audit_entries(conn)


__all__ = ["MODULE", "routes", "commands", "AgentGrant", "DeviceGrant", "agent_by_secret", "live_agent", "device_in_fleet",
           "verify_device_token", "verify_hold_token", "device_token_live", "touch", "audit_write", "token_state",
           "end_for_device", "end_for_fleet_transfer",
           "sweep", "audit_entries", "is_token_ref", "Refusal", "AREAS", "CLASSES", "LIFETIMES", "EXPIRY_FLOOR_S",
           "RATE_DEFAULT_PER_MIN", "RATE_CAP_PER_MIN", "LAST_USED_GRANULARITY_S"]
