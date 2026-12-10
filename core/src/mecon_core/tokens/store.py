"""The tokens module's storage and rules (contracts/access-tokens/v1). Internal to the module.

Every function takes a connection. A function that writes runs inside the caller's write transaction (a job of the
file's writer), so a change, its audit entry and its revocation-feed row commit together or not at all. Times are
UNIX seconds. A secret is stored only as its sha256 (``digest``); no function returns a stored hash, and only
``mint`` returns a secret, once.

Every use is checked live, against the tables as they are on that call: nothing here caches a token, an account's
standing or a device's fleet.
"""
from __future__ import annotations

import hashlib
import json
import re
import secrets
import sqlite3
from dataclasses import dataclass

from ..devices import api as devices_api
from ..identity import api as identity_api

CLASSES = ("agent", "bridge", "connector")
DAY_S = 24 * 3600
# (default lifetime, cap) of each class, in seconds. A mint above the cap or below the floor is refused, never clamped.
LIFETIMES = {"agent": (30 * DAY_S, 365 * DAY_S), "bridge": (DAY_S, 7 * DAY_S), "connector": (90 * DAY_S, 365 * DAY_S)}
EXPIRY_FLOOR_S = 60
AREAS = ("devices", "messaging", "send", "events", "observations", "fleet", "admin")
ACCESS = ("read", "write")
RATE_DEFAULT_PER_MIN = 120
RATE_CAP_PER_MIN = 600
LAST_USED_GRANULARITY_S = 60
LABEL_MAX = 64
MINT_KEYS = frozenset({"class", "label", "binding", "fleet_id", "expires_in_s", "rate_limit_per_min"})
REASONS = ("revoked", "enrolment_revoked", "device_retired", "account_disabled", "minter_lost_role",
           "fleet_transferred")
PURPOSES = ("hold", "dfu")
# The reasons a device token's record no longer shows its device id: the device now answers to someone else. The stored
# row and the audit keep the id.
REDACTED_REASONS = frozenset({"minter_lost_role", "fleet_transferred"})

_SECRET = re.compile(r"mtk_[0-9a-f]{64}")
_TOKEN_ID = re.compile(r"tok-([1-9][0-9]{0,17})")

ERRORS = {"unauthenticated": 401, "token_cannot_mint": 403, "forbidden": 403, "not_found": 404,
          "invalid_value": 422, "invalid_expiry": 422, "fleet_mismatch": 422, "rate_limited": 429}


class Refusal(Exception):
    """A mint, list or revoke the contract refuses; ``code`` is the contract's code and ``status`` its HTTP status.
    Nothing was written."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code
        self.status = ERRORS[code]


# -- secrets and ids -----------------------------------------------------------------------------------------------

def new_secret() -> str:
    """256 random bits: ``mtk_`` and 64 lowercase hexadecimal digits."""
    return "mtk_" + secrets.token_hex(32)


def digest(secret: str) -> str:
    """What is stored for a secret: its sha256, hex."""
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


def token_id(seq: int) -> str:
    return f"tok-{seq}"


def parse_id(value: object) -> int | None:
    """The row of a token id ``tok-<n>``, or None for anything that is not one (``tok-01`` included)."""
    if not isinstance(value, str):
        return None
    m = _TOKEN_ID.fullmatch(value)
    return None if m is None else int(m.group(1))


def is_token_ref(value: object) -> bool:
    """Whether a caller's ``session_ref`` names a token (an agent token's lookup answers its id as the ref)."""
    return parse_id(value) is not None


# -- rows ----------------------------------------------------------------------------------------------------------

_COLS = ("seq, class, label, binding, fleet_id, minted_by, created_at, expires_at, last_used_at, revoked_at, "
         "revoked_reason, rate_limit_per_min, device_id, access")


@dataclass(frozen=True)
class Row:
    seq: int
    cls: str
    label: str
    binding: dict
    fleet_id: str | None
    minted_by: str
    created_at: int
    expires_at: int
    last_used_at: int | None
    revoked_at: int | None
    revoked_reason: str | None
    rate_limit_per_min: int | None
    device_id: str | None
    access: str | None

    @property
    def id(self) -> str:
        return token_id(self.seq)

    @property
    def areas(self) -> tuple[str, ...]:
        return tuple(self.binding.get("areas", ())) if self.cls == "agent" else ()

    def record(self) -> dict:
        """The token as a list or a revoke shows it (the contract's ``Token``): never its secret or the hash of it, and
        for a device token revoked because its minter lost access (``REDACTED_REASONS``) no device id."""
        binding = dict(self.binding)
        if self.cls != "agent" and self.revoked_reason in REDACTED_REASONS:
            binding = {"device_id": None}
        out = {"id": self.id, "class": self.cls, "label": self.label, "binding": binding,
               "fleet_id": self.fleet_id, "minted_by": self.minted_by, "created_at": self.created_at,
               "expires_at": self.expires_at, "last_used_at": self.last_used_at, "revoked_at": self.revoked_at,
               "revoked_reason": self.revoked_reason}
        if self.cls == "agent":
            out["rate_limit_per_min"] = self.rate_limit_per_min
        return out


def _row(r) -> Row | None:
    if r is None:
        return None
    return Row(r[0], r[1], r[2], json.loads(r[3]), *r[4:])


def by_seq(conn: sqlite3.Connection, seq: int) -> Row | None:
    return _row(conn.execute(f"SELECT {_COLS} FROM tokens_tokens WHERE seq = ?", (seq,)).fetchone())


def by_id(conn: sqlite3.Connection, value: object) -> Row | None:
    seq = parse_id(value)
    return None if seq is None else by_seq(conn, seq)


def by_secret(conn: sqlite3.Connection, secret: object) -> Row | None:
    """The token whose secret this is, found by its hash; None for a value that is not a secret of this form."""
    if not isinstance(secret, str) or _SECRET.fullmatch(secret) is None:
        return None
    return _row(conn.execute(f"SELECT {_COLS} FROM tokens_tokens WHERE secret_hash = ?",
                             (digest(secret),)).fetchone())


# -- relations, read now -------------------------------------------------------------------------------------------

def _principals(conn: sqlite3.Connection, account_id: str, device_id: str) -> set[str]:
    return {r[0] for r in conn.execute("SELECT principal FROM devices_v_principals WHERE account_id = ? "
                                       "AND device_id = ?", (account_id, device_id))}


def _admin(conn: sqlite3.Connection, account_id: str) -> bool | None:
    """None when the account is not active; else its Instance Admin flag, read now."""
    who = identity_api.active_account(conn, account_id)
    return None if who is None else who.instance_admin


def related(conn: sqlite3.Connection, account_id: str, device_id: str) -> bool:
    """Whether the account may know the device exists: its assigned user, an owner of its fleet or an Instance
    Admin (an enabled account only). A fleet member is not related."""
    admin = _admin(conn, account_id)
    if admin is None:
        return False
    return admin or bool(_principals(conn, account_id, device_id) & {"assigned_user", "fleet_owner"})


def holds_device(conn: sqlite3.Connection, account_id: str, cls: str, device_id: str) -> bool:
    """Whether the account may mint (and, as its minter, keep using) a token of ``cls`` for the device: a bridge
    token its assigned user, an owner of its fleet or an Instance Admin; a connector token an owner of its fleet or
    an Instance Admin. The account must be enabled."""
    admin = _admin(conn, account_id)
    if admin is None:
        return False
    held = _principals(conn, account_id, device_id)
    if cls == "bridge":
        return admin or bool(held & {"assigned_user", "fleet_owner"})
    if cls == "connector":
        return admin or "fleet_owner" in held
    return False


def _device_live(conn: sqlite3.Connection, device_id: str) -> tuple[str, str] | None:
    """(fleet, lifecycle) of a device that exists and is ``active`` (this core's stand-in for enrolled and not
    retired), else None."""
    rec = devices_api.device_record(conn, device_id)
    return rec if rec is not None and rec[1] == "active" else None


def binding_holds(conn: sqlite3.Connection, row: Row) -> bool:
    """The binding as the tables hold it now: an agent token's minter is enabled and an Instance Admin; a device
    token's device exists, is active and is in the fleet the token names, and its minter still holds it as the class
    needs."""
    if row.cls == "agent":
        return _admin(conn, row.minted_by) is True
    rec = _device_live(conn, row.device_id)  # type: ignore[arg-type]
    if rec is None:
        return False
    if row.fleet_id is not None and rec[0] != row.fleet_id:
        return False
    return holds_device(conn, row.minted_by, row.cls, row.device_id)  # type: ignore[arg-type]


def alive(conn: sqlite3.Connection, row: Row | None, now: int) -> bool:
    """The live check of every use: not revoked, before its expiry (a token is good before ``expires_at`` and not
    at it), and its binding still holds."""
    if row is None or row.revoked_at is not None:
        return False
    if now >= row.expires_at:
        return False
    return binding_holds(conn, row)


# -- the audit log -------------------------------------------------------------------------------------------------

def audit(conn: sqlite3.Connection, now: int, actor: str, action: str, row: Row, *, reason: str | None = None,
          area: str | None = None) -> None:
    """One audit entry, in the caller's transaction: ids, the binding, the fleet and the expiry. Never the secret or
    its hash."""
    conn.execute("INSERT INTO tokens_audit (at, actor, action, token_seq, class, binding, fleet_id, expires_at, "
                 "reason, area) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                 (now, actor, action, row.seq, row.cls, json.dumps(row.binding, separators=(",", ":")), row.fleet_id,
                  row.expires_at, reason, area))


def audit_entries(conn: sqlite3.Connection) -> list[dict]:
    """The audit log in order, in the contract's ``AuditEntry`` shape."""
    out = []
    for seq, at, actor, action, tseq, cls, binding, fleet_id, expires_at, reason, area in conn.execute(
            "SELECT seq, at, actor, action, token_seq, class, binding, fleet_id, expires_at, reason, area "
            "FROM tokens_audit ORDER BY seq"):
        e = {"id": f"aud-{seq}", "at": at, "actor_id": actor, "action": action, "class": cls,
             "token_id": token_id(tseq), "binding": json.loads(binding), "fleet_id": fleet_id,
             "expires_at": expires_at}
        if reason is not None:
            e["reason"] = reason
        if area is not None:
            e["area"] = area
        out.append(e)
    return out


# -- mint ----------------------------------------------------------------------------------------------------------

def _integer(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _agent_binding(b: object) -> dict:
    if not isinstance(b, dict) or set(b) != {"areas", "access"}:
        raise Refusal("invalid_value")
    areas, access = b["areas"], b["access"]
    if not isinstance(areas, list) or not areas or not all(isinstance(a, str) for a in areas):
        raise Refusal("invalid_value")
    if len(set(areas)) != len(areas) or not set(areas) <= set(AREAS) or access not in ACCESS:
        raise Refusal("invalid_value")
    return {"areas": list(areas), "access": access}


def mint(conn: sqlite3.Connection, actor: str, body: object, now: int) -> tuple[Row, str]:
    """Mint a token for ``actor`` (a live session's account, re-read here), in the contract's order of checks after
    the presented bearer and the session: the class, who may mint it, the binding and the label, the fleet, the rate
    limit and the expiry. Returns the row and the secret, which nothing else ever returns. Raises ``Refusal``."""
    admin = _admin(conn, actor)
    if admin is None:
        raise Refusal("unauthenticated")
    if not isinstance(body, dict):
        raise Refusal("invalid_value")
    cls = body.get("class")
    if cls not in CLASSES:
        raise Refusal("invalid_value")
    raw = body.get("binding")
    device = None
    if cls == "agent":
        if not admin:
            raise Refusal("forbidden")
        binding = _agent_binding(raw)
    else:
        device_id = raw.get("device_id") if isinstance(raw, dict) else None
        device = _device_live(conn, device_id) if isinstance(device_id, str) else None
        if device is None or not related(conn, actor, device_id):  # type: ignore[arg-type]
            raise Refusal("not_found")
        if not holds_device(conn, actor, cls, device_id):  # type: ignore[arg-type]
            raise Refusal("forbidden")
        if set(raw) != {"device_id"}:  # type: ignore[arg-type]
            raise Refusal("invalid_value")
        binding = {"device_id": device_id}
    label = body.get("label")
    if not isinstance(label, str) or not 1 <= len(label) <= LABEL_MAX or not set(body) <= MINT_KEYS:
        raise Refusal("invalid_value")
    fleet_id = None
    if "fleet_id" in body:
        fleet_id = body["fleet_id"]
        if not isinstance(fleet_id, str) or not devices_api.fleet_exists(conn, fleet_id):
            raise Refusal("not_found")
        if device is not None and device[0] != fleet_id:
            raise Refusal("fleet_mismatch")
    rate = None
    if cls == "agent":
        rate = body.get("rate_limit_per_min")
        if rate is None:
            rate = RATE_DEFAULT_PER_MIN
        if not _integer(rate) or not 1 <= rate <= RATE_CAP_PER_MIN:
            raise Refusal("invalid_value")
    elif "rate_limit_per_min" in body:
        raise Refusal("invalid_value")
    default_s, cap_s = LIFETIMES[cls]
    life = default_s
    if "expires_in_s" in body:
        life = body["expires_in_s"]
        if not _integer(life) or not EXPIRY_FLOOR_S <= life <= cap_s:
            raise Refusal("invalid_expiry")
    secret = new_secret()
    seq = conn.execute(
        "INSERT INTO tokens_tokens (class, label, secret_hash, binding, access, device_id, fleet_id, minted_by, "
        "created_at, expires_at, rate_limit_per_min) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
        (cls, label, digest(secret), json.dumps(binding, separators=(",", ":")), binding.get("access"),
         binding.get("device_id"), fleet_id, actor, now, now + life, rate)).fetchone()[0]
    row = by_seq(conn, seq)
    audit(conn, now, actor, "token_minted", row)  # type: ignore[arg-type]
    return row, secret  # type: ignore[return-value]


# -- list and revoke -----------------------------------------------------------------------------------------------

# A caller sees, and revokes by id, only the tokens it minted: an Instance Admin and a fleet owner included. They cut
# off another person's device token through the device or the person (the cascades), never by its id.
_VISIBLE = "minted_by = ?"


def listed(conn: sqlite3.Connection, actor: str) -> list[Row]:
    """The tokens ``actor`` minted, oldest first, whoever ``actor`` is. Read now."""
    admin = _admin(conn, actor)
    if admin is None:
        raise Refusal("unauthenticated")
    return [_row(r) for r in conn.execute(  # type: ignore[misc]
        f"SELECT {_COLS} FROM tokens_tokens WHERE {_VISIBLE} ORDER BY seq", (actor,))]


def end(conn: sqlite3.Connection, row: Row, reason: str, actor: str, now: int) -> bool:
    """Revoke a live token at once, with its audit entry and, for an agent token, its row on the revocation feed.
    False (and nothing written) when it was revoked already."""
    cur = conn.execute("UPDATE tokens_tokens SET revoked_at = ?, revoked_reason = ? WHERE seq = ? "
                       "AND revoked_at IS NULL", (now, reason, row.seq))
    if cur.rowcount == 0:
        return False
    audit(conn, now, actor, "token_revoked", row, reason=reason)
    if row.cls == "agent":
        identity_api.announce_revocation(conn, row.id, "revoked", now)
    return True


def revoke(conn: sqlite3.Connection, actor: str, value: object, now: int) -> Row:
    """``revokeToken``: by its minter alone. Anyone else's token, an Instance Admin's or a fleet owner's call
    included, is ``not_found``, as one that does not exist, and is left untouched. A revoked token answers its record
    and writes nothing."""
    admin = _admin(conn, actor)
    if admin is None:
        raise Refusal("unauthenticated")
    seq = parse_id(value)
    if seq is None:
        raise Refusal("not_found")
    hit = conn.execute(f"SELECT {_COLS} FROM tokens_tokens WHERE seq = ? AND ({_VISIBLE})",
                       (seq, actor)).fetchone()
    row = _row(hit)
    if row is None:
        raise Refusal("not_found")
    end(conn, row, "revoked", actor, now)
    return by_seq(conn, seq)  # type: ignore[return-value]


def _end_all(conn: sqlite3.Connection, rows: list[Row], reason: str, actor: str, now: int) -> list[str]:
    return [r.id for r in rows if end(conn, r, reason, actor, now)]


def end_for_device(conn: sqlite3.Connection, device_id: str, reason: str, actor: str, now: int) -> list[str]:
    """Revoke every live token bound to the device (``enrolment_revoked`` or ``device_retired``), in the caller's
    transaction, one audit entry each. Returns the token ids revoked."""
    if reason not in ("enrolment_revoked", "device_retired"):
        raise ValueError(f"not a reason a device's change gives: {reason}")
    rows = [_row(r) for r in conn.execute(f"SELECT {_COLS} FROM tokens_tokens WHERE device_id = ? "
                                          "AND revoked_at IS NULL ORDER BY seq", (device_id,))]
    return _end_all(conn, rows, reason, actor, now)  # type: ignore[arg-type]


def end_for_fleet_transfer(conn: sqlite3.Connection, fleet_id: str, actor: str, now: int) -> list[str]:
    """Revoke every live bridge and connector token of the fleet's devices, whoever minted it (an Instance Admin
    included), ``fleet_transferred``, in the caller's transaction. Agent tokens and other fleets are not touched."""
    devices = devices_api.fleet_devices(conn, fleet_id)
    if not devices:
        return []
    marks = ", ".join("?" * len(devices))
    rows = [_row(r) for r in conn.execute(f"SELECT {_COLS} FROM tokens_tokens WHERE class != 'agent' "
                                          f"AND device_id IN ({marks}) AND revoked_at IS NULL ORDER BY seq",
                                          devices)]
    return _end_all(conn, rows, "fleet_transferred", actor, now)  # type: ignore[arg-type]


# -- uses ----------------------------------------------------------------------------------------------------------

def touch(conn: sqlite3.Connection, seq: int, now: int) -> bool:
    """Record an accepted use: ``last_used_at`` moves only when the recorded use is 60 seconds old or more."""
    cur = conn.execute("UPDATE tokens_tokens SET last_used_at = ? WHERE seq = ? AND (last_used_at IS NULL "
                       "OR last_used_at <= ?)", (now, seq, now - LAST_USED_GRANULARITY_S))
    return cur.rowcount == 1


def stale(row: Row, now: int) -> bool:
    """Whether a use now would move ``last_used_at`` (so a write is worth queueing)."""
    return row.last_used_at is None or now - row.last_used_at >= LAST_USED_GRANULARITY_S


def sweep(conn: sqlite3.Connection, now: int) -> int:
    """Put each agent token whose time has passed on the revocation feed, once, as ``expired`` (a revoked one is on
    it already). Returns how many."""
    seqs = [r[0] for r in conn.execute("SELECT seq FROM tokens_tokens WHERE class = 'agent' AND revoked_at IS NULL "
                                       "AND expiry_announced_at IS NULL AND expires_at <= ? ORDER BY seq", (now,))]
    for seq in seqs:
        identity_api.announce_revocation(conn, token_id(seq), "expired", now)
        conn.execute("UPDATE tokens_tokens SET expiry_announced_at = ? WHERE seq = ?", (now, seq))
    return len(seqs)
