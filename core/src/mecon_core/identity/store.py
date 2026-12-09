"""The identity module's storage. Internal to the module.

Every function takes a connection. A function that writes runs inside the caller's write transaction: a job of the
file's writer when the service calls it, or the command's own ``BEGIN IMMEDIATE`` when an operator command does.
Times are UNIX seconds. Credentials and approve tokens are stored only as their sha256 (``tokens.digest``).
"""
from __future__ import annotations

import re
import secrets
import sqlite3
from dataclasses import dataclass

from . import tokens

LOGIN_LIFETIME_S = 15 * 60  # a magic link, a bootstrap link, a recovery link
INVITE_LIFETIME_S = 7 * 24 * 3600
SESSION_LIFETIME_S = 30 * 24 * 3600
FUTURE_SKEW_S = 60  # an unknown request id claiming a later start than this is read as expired
KEEP_REVOCATIONS_S = 7 * 24 * 3600
KEEP_ENDED_SESSIONS_S = 30 * 24 * 3600
KEEP_REQUESTS_S = 24 * 3600

ADDRESS_MAX = 254
NAME_MAX = 200
_ADDRESS = re.compile(r"[^@\s]+@[^@\s]+")
_REQUEST_ID = re.compile(r"lr_([0-9a-f]{8,12})_[0-9a-f]{32}")


class IdentityRefused(Exception):
    """An operator command cannot do what it was asked; the message says why."""


@dataclass(frozen=True)
class Account:
    account_id: str
    address: str
    display_name: str
    instance_admin: bool
    state: str


@dataclass(frozen=True)
class SessionView:
    """What a lookup reads: the session and its account."""
    session_id: str
    account_id: str
    expires_at: int
    ended_at: int | None
    end_reason: str | None
    display_name: str
    instance_admin: bool
    account_state: str


@dataclass(frozen=True)
class NewSession:
    session_id: str
    credential: str  # handed out once; never stored
    expires_at: int


def normalize_address(address: str) -> str:
    """A login address, trimmed and lower-cased. Raises ``IdentityRefused`` for one that is not an address."""
    a = address.strip().lower()
    if not a or len(a) > ADDRESS_MAX or not _ADDRESS.fullmatch(a):
        raise IdentityRefused("that is not an address (name@domain, at most 254 characters)")
    return a


def new_request_id(now: int) -> str:
    """``lr_<start time, hex>_<128 random bits>``: the start time lets an unknown id read ``pending`` exactly as long
    as a real one would, without anything stored for it."""
    return f"lr_{now:08x}_{secrets.token_hex(16)}"


# -- the module's key ----------------------------------------------------------------------------------------------

def ensure_csrf_key(conn: sqlite3.Connection, now: int) -> bytes:
    conn.execute("INSERT OR IGNORE INTO identity_keys (name, value, created_at) VALUES ('csrf', ?, ?)",
                 (secrets.token_bytes(32), now))
    return read_csrf_key(conn)  # type: ignore[return-value]


def read_csrf_key(conn: sqlite3.Connection) -> bytes | None:
    row = conn.execute("SELECT value FROM identity_keys WHERE name = 'csrf'").fetchone()
    return None if row is None else bytes(row[0])


# -- accounts --------------------------------------------------------------------------------------------------------

def _account(row) -> Account | None:
    return None if row is None else Account(row[0], row[1], row[2], bool(row[3]), row[4])


_ACCOUNT_COLS = "account_id, address, display_name, instance_admin, state"


def account_count(conn: sqlite3.Connection) -> int:
    return conn.execute("SELECT count(*) FROM identity_accounts").fetchone()[0]


def account_by_address(conn: sqlite3.Connection, address: str) -> Account | None:
    return _account(conn.execute(f"SELECT {_ACCOUNT_COLS} FROM identity_accounts WHERE address = ?",
                                 (address,)).fetchone())


def account_by_id(conn: sqlite3.Connection, account_id: str) -> Account | None:
    return _account(conn.execute(f"SELECT {_ACCOUNT_COLS} FROM identity_accounts WHERE account_id = ?",
                                 (account_id,)).fetchone())


def resolve_account(conn: sqlite3.Connection, ref: str) -> Account:
    """An account by its id, or by its address."""
    acct = account_by_id(conn, ref.strip())
    if acct is None and "@" in ref:
        acct = account_by_address(conn, normalize_address(ref))
    if acct is None:
        raise IdentityRefused("no such account")
    return acct


def _display_name(address: str, name: str | None) -> str:
    n = (name or "").strip() or address
    if len(n) > NAME_MAX:
        raise IdentityRefused(f"the display name is longer than {NAME_MAX} characters")
    return n


def create_account(conn: sqlite3.Connection, address: str, name: str | None, *, admin: bool, state: str,
                   now: int) -> Account:
    if account_by_address(conn, address) is not None:
        raise IdentityRefused("an account with that address exists already")
    acct = Account(tokens.new_id("acc"), address, _display_name(address, name), admin, state)
    conn.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, "
                 "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                 (acct.account_id, acct.address, acct.display_name, int(admin), state, now, now))
    return acct


# -- link requests -------------------------------------------------------------------------------------------------

def new_link(conn: sqlite3.Connection, kind: str, account_id: str | None, now: int, lifetime_s: int,
             *, with_token: bool = True) -> tuple[str, str | None, int]:
    """A request of ``kind`` (``login``, ``signin`` or ``invite``). Returns its id, its approve token (None for a
    request that no link may approve) and its expiry."""
    request_id = new_request_id(now)
    token = tokens.new_secret() if with_token else None
    expires = now + lifetime_s
    conn.execute("INSERT INTO identity_login_requests (request_id, kind, account_id, token_hash, created_at, "
                 "expires_at) VALUES (?, ?, ?, ?, ?, ?)",
                 (request_id, kind, account_id, tokens.digest(token) if token else None, now, expires))
    return request_id, token, expires


def start_login(conn: sqlite3.Connection, address: str, now: int) -> tuple[str, int, Account | None, str | None]:
    """A magic-link request. Every address gets a recorded request and the same answer; only an ``active`` account's
    request has an approve token. Returns (request id, expiry, the active account or None, token or None)."""
    acct = account_by_address(conn, address)
    active = acct if acct is not None and acct.state == "active" else None
    request_id, token, expires = new_link(conn, "login", active.account_id if active else None, now,
                                          LOGIN_LIFETIME_S, with_token=active is not None)
    return request_id, expires, active, token


def peek(conn: sqlite3.Connection, request_id: str, now: int) -> str:
    """The state of a login request, without changing anything: ``pending``, ``approved`` (approved and not yet
    handed out), ``delivered`` or ``expired``."""
    row = conn.execute("SELECT kind, account_id, expires_at, approved_at, delivered_at FROM identity_login_requests "
                       "WHERE request_id = ?", (request_id,)).fetchone()
    if row is None or row[0] != "login":
        # Never issued (or a link-only request, whose id no Reader holds): pending exactly as long as a real
        # request started at the id's time would be, then expired.
        m = _REQUEST_ID.fullmatch(request_id)
        if m is None:
            return "expired"
        started = int(m.group(1), 16)
        if started > now + FUTURE_SKEW_S or now >= started + LOGIN_LIFETIME_S:
            return "expired"
        return "pending"
    _, account_id, expires_at, approved_at, delivered_at = row
    if now >= expires_at:
        return "expired"
    if delivered_at is not None:
        return "delivered"
    if approved_at is not None:
        acct = account_by_id(conn, account_id)
        return "approved" if acct is not None and acct.state == "active" else "expired"
    return "pending"


def poll(conn: sqlite3.Connection, request_id: str, now: int) -> dict:
    """The state of a login request, as ``pollLogin`` answers it. ``approved`` comes exactly once, with a new
    session; the request is then ``delivered``. Runs as a write."""
    state = peek(conn, request_id, now)
    if state != "approved":
        return {"state": state}
    account_id = conn.execute("SELECT account_id FROM identity_login_requests WHERE request_id = ?",
                              (request_id,)).fetchone()[0]
    conn.execute("UPDATE identity_login_requests SET delivered_at = ? WHERE request_id = ?", (now, request_id))
    s = create_session(conn, account_id, now)
    return {"state": "approved", "credential": s.credential, "expires_at": s.expires_at}


def approve(conn: sqlite3.Connection, token: str, now: int) -> dict | None:
    """The POST from a link's confirmation page. None when the token approves nothing (unknown, used, expired, or its
    account cannot sign in): one answer for all of them.

    - A ``login`` request is approved; the browser that confirms is not signed in. The waiting Reader's poll gets
      the session.
    - An ``invite`` activates the invited account and signs the confirming browser in.
    - A ``signin`` link (bootstrap, recovery) signs the confirming browser in.
    """
    row = conn.execute("SELECT request_id, kind, account_id, expires_at, used_at FROM identity_login_requests "
                       "WHERE token_hash = ?", (tokens.digest(token),)).fetchone()
    if row is None or now >= row[3]:
        return None
    request_id, kind, account_id, _, used_at = row
    if kind == "invite":
        return _redeem_invite(conn, request_id, account_id, used_at, now)
    if used_at is not None:
        return None
    acct = account_by_id(conn, account_id)
    if acct is None or acct.state != "active":
        return None
    conn.execute("UPDATE identity_login_requests SET used_at = ? WHERE request_id = ?", (now, request_id))
    if kind == "login":
        conn.execute("UPDATE identity_login_requests SET approved_at = ? WHERE request_id = ?", (now, request_id))
        return {"outcome": "approved"}
    s = create_session(conn, account_id, now)
    return {"outcome": "signed_in", "credential": s.credential, "expires_at": s.expires_at}


def _redeem_invite(conn: sqlite3.Connection, request_id: str, account_id: str, used_at: int | None,
                   now: int) -> dict | None:
    if used_at is not None:
        return None
    acct = account_by_id(conn, account_id)
    if acct is None or acct.state == "disabled":
        return None
    conn.execute("UPDATE identity_login_requests SET used_at = ? WHERE request_id = ?", (now, request_id))
    if acct.state == "invited":
        conn.execute("UPDATE identity_accounts SET state = 'active', updated_at = ? WHERE account_id = ?",
                     (now, account_id))
    s = create_session(conn, account_id, now)
    return {"outcome": "signed_in", "credential": s.credential, "expires_at": s.expires_at}


# -- sessions ------------------------------------------------------------------------------------------------------

def create_session(conn: sqlite3.Connection, account_id: str, now: int) -> NewSession:
    credential = tokens.new_secret()
    s = NewSession(tokens.new_id("ses"), credential, now + SESSION_LIFETIME_S)
    conn.execute("INSERT INTO identity_sessions (session_id, account_id, credential_hash, created_at, expires_at) "
                 "VALUES (?, ?, ?, ?, ?)", (s.session_id, account_id, tokens.digest(credential), now, s.expires_at))
    return s


def lookup(conn: sqlite3.Connection, credential: str) -> SessionView | None:
    row = conn.execute(
        "SELECT s.session_id, s.account_id, s.expires_at, s.ended_at, s.end_reason, a.display_name, "
        "a.instance_admin, a.state FROM identity_sessions s JOIN identity_accounts a USING (account_id) "
        "WHERE s.credential_hash = ?", (tokens.digest(credential),)).fetchone()
    if row is None:
        return None
    return SessionView(row[0], row[1], row[2], row[3], row[4], row[5], bool(row[6]), row[7])


def session_live(conn: sqlite3.Connection, user_id: str, session_ref: str, now: int) -> bool:
    row = conn.execute("SELECT 1 FROM identity_sessions s JOIN identity_accounts a USING (account_id) "
                       "WHERE s.session_id = ? AND s.account_id = ? AND s.ended_at IS NULL AND s.expires_at > ? "
                       "AND a.state = 'active'", (session_ref, user_id, now)).fetchone()
    return row is not None


def end_session(conn: sqlite3.Connection, session_id: str, reason: str, now: int) -> bool:
    """End a live session and put it on the revocation feed. False when it had ended already."""
    cur = conn.execute("UPDATE identity_sessions SET ended_at = ?, end_reason = ? WHERE session_id = ? "
                       "AND ended_at IS NULL", (now, reason, session_id))
    if cur.rowcount != 1:
        return False
    conn.execute("INSERT INTO identity_revocations (session_id, reason, at) VALUES (?, ?, ?)",
                 (session_id, reason, now))
    return True


def end_sessions_of(conn: sqlite3.Connection, account_id: str, now: int) -> int:
    ids = [r[0] for r in conn.execute("SELECT session_id FROM identity_sessions WHERE account_id = ? "
                                      "AND ended_at IS NULL", (account_id,))]
    return sum(end_session(conn, sid, "revoked", now) for sid in ids)


def logout(conn: sqlite3.Connection, user_id: str, session_ref: str, now: int) -> bool:
    row = conn.execute("SELECT 1 FROM identity_sessions WHERE session_id = ? AND account_id = ?",
                       (session_ref, user_id)).fetchone()
    return row is not None and end_session(conn, session_ref, "revoked", now)


def sweep(conn: sqlite3.Connection, now: int) -> int:
    """End the sessions whose time has passed (each announced as ``expired``) and drop rows no one needs: used or
    expired requests a day on, ended sessions after 30 days, revocations after 7 days. Returns sessions ended."""
    ids = [r[0] for r in conn.execute("SELECT session_id FROM identity_sessions WHERE ended_at IS NULL "
                                      "AND expires_at <= ?", (now,))]
    ended = sum(end_session(conn, sid, "expired", now) for sid in ids)
    conn.execute("DELETE FROM identity_login_requests WHERE expires_at <= ?", (now - KEEP_REQUESTS_S,))
    conn.execute("DELETE FROM identity_sessions WHERE ended_at IS NOT NULL AND ended_at <= ?",
                 (now - KEEP_ENDED_SESSIONS_S,))
    # The newest revocation stays, whatever its age: SQLite gives a new row max(seq) + 1, so the feed's sequence
    # never goes back below where a subscriber stands.
    conn.execute("DELETE FROM identity_revocations WHERE at <= ? AND seq < (SELECT max(seq) FROM "
                 "identity_revocations)", (now - KEEP_REVOCATIONS_S,))
    return ended


def revocations_after(conn: sqlite3.Connection, seq: int, limit: int = 500) -> list[tuple[int, str, str]]:
    return conn.execute("SELECT seq, session_id, reason FROM identity_revocations WHERE seq > ? ORDER BY seq "
                        "LIMIT ?", (seq, limit)).fetchall()


def last_revocation(conn: sqlite3.Connection) -> int:
    return conn.execute("SELECT coalesce(max(seq), 0) FROM identity_revocations").fetchone()[0]


# -- operator actions ------------------------------------------------------------------------------------------------

def bootstrap_admin(conn: sqlite3.Connection, address: str, name: str | None, now: int) -> tuple[Account, str, int]:
    """The first Instance Admin and one sign-in link (15 minutes). Only while the instance has no account at all."""
    if account_count(conn) > 0:
        raise IdentityRefused("this instance has accounts already; bootstrap-admin works only on an instance with "
                              "none (use invite, or recover for a lost sign-in)")
    acct = create_account(conn, address, name, admin=True, state="active", now=now)
    _, token, expires = new_link(conn, "signin", acct.account_id, now, LOGIN_LIFETIME_S)
    return acct, token, expires  # type: ignore[return-value]


def invite(conn: sqlite3.Connection, address: str, name: str | None, admin: bool,
           now: int) -> tuple[Account, str, int]:
    """An ``invited`` account and its single-use invitation link (7 days)."""
    acct = create_account(conn, address, name, admin=admin, state="invited", now=now)
    _, token, expires = new_link(conn, "invite", acct.account_id, now, INVITE_LIFETIME_S)
    return acct, token, expires  # type: ignore[return-value]


def recover(conn: sqlite3.Connection, ref: str, new_address: str, now: int) -> tuple[Account, str, int, int]:
    """End every session of the account, move it to ``new_address`` and make one sign-in link (15 minutes) for it.
    Every earlier link of the account stops working. Returns (account, token, expiry, sessions ended)."""
    acct = resolve_account(conn, ref)
    if acct.state == "disabled":
        raise IdentityRefused("the account is disabled; recovery does not enable it")
    other = account_by_address(conn, new_address)
    if other is not None and other.account_id != acct.account_id:
        raise IdentityRefused("another account has that address")
    ended = end_sessions_of(conn, acct.account_id, now)
    expire_links_of(conn, acct.account_id, now)
    conn.execute("UPDATE identity_accounts SET address = ?, updated_at = ? WHERE account_id = ?",
                 (new_address, now, acct.account_id))
    kind = "invite" if acct.state == "invited" else "signin"
    lifetime = INVITE_LIFETIME_S if kind == "invite" else LOGIN_LIFETIME_S
    _, token, expires = new_link(conn, kind, acct.account_id, now, lifetime)
    moved = account_by_id(conn, acct.account_id)
    return moved, token, expires, ended  # type: ignore[return-value]


def expire_links_of(conn: sqlite3.Connection, account_id: str, now: int) -> None:
    """Every link and login request of the account stops working: none approves, and none delivers a session."""
    conn.execute("UPDATE identity_login_requests SET expires_at = ? WHERE account_id = ? AND expires_at > ?",
                 (now, account_id, now))


def disable(conn: sqlite3.Connection, ref: str, now: int) -> tuple[Account, int]:
    """Disable the account and end every session it has at once (each announced as ``revoked``)."""
    acct = resolve_account(conn, ref)
    conn.execute("UPDATE identity_accounts SET state = 'disabled', updated_at = ? WHERE account_id = ?",
                 (now, acct.account_id))
    expire_links_of(conn, acct.account_id, now)
    ended = end_sessions_of(conn, acct.account_id, now)
    return account_by_id(conn, acct.account_id), ended  # type: ignore[return-value]
