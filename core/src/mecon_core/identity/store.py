"""The identity module's storage. Internal to the module.

Every function takes a connection. A function that writes runs inside the caller's write transaction: a job of the
file's writer when the service calls it, or the command's own ``BEGIN IMMEDIATE`` when an operator command does.
Times are UNIX seconds. Credentials and approve tokens are stored only as their sha256 (``tokens.digest``), a
confirmation code only as its HMAC (``tokens.code_mac``).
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
RETAIN_DISABLED_S = 30 * 24 * 3600  # a disabled account's delete_after
CODE_ATTEMPTS = 5  # codes a login request takes; the fifth wrong one ends it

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
    session_ref: str
    account_id: str
    expires_at: int
    ended_at: int | None
    end_reason: str | None
    display_name: str
    instance_admin: bool
    account_state: str
    exchanged: bool = False


@dataclass(frozen=True)
class NewSession:
    session_id: str
    session_ref: str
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


# -- counters and the audit log ---------------------------------------------------------------------------------

def take_counter(conn: sqlite3.Connection, name: str, limit: int, window_s: int, now: int) -> bool:
    """Count one event on a persisted fixed-window counter. False (and nothing counted) when the window is full."""
    row = conn.execute("SELECT window_start, count FROM identity_counters WHERE name = ?", (name,)).fetchone()
    if row is None or now - row[0] >= window_s:
        conn.execute("INSERT OR REPLACE INTO identity_counters (name, window_start, count) VALUES (?, ?, 1)",
                     (name, now))
        return True
    if row[1] >= limit:
        return False
    conn.execute("UPDATE identity_counters SET count = count + 1 WHERE name = ?", (name,))
    return True


def mask(address: str) -> str:
    """An address as the audit log keeps it: its first character and its domain (``a***@example.org``)."""
    local, _, domain = address.partition("@")
    return f"{local[:1]}***@{domain}"


def audit(conn: sqlite3.Connection, now: int, action: str, target: str, detail: str,
          actor: str = "local operator") -> None:
    """One audit entry, in the caller's transaction: when it cannot be written, the change it records rolls back."""
    conn.execute("INSERT INTO identity_audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)",
                 (now, actor, action, target, detail))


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


def _unknown_state(request_id: str, now: int) -> str:
    """A request id this core never issued (a facade's decoy, a guess): ``pending`` exactly as long as a real request
    started at the id's time would be, then ``expired``; ``expired`` when the id is not of this core's form."""
    m = _REQUEST_ID.fullmatch(request_id)
    if m is None:
        return "expired"
    started = int(m.group(1), 16)
    if started > now + FUTURE_SKEW_S or now >= started + LOGIN_LIFETIME_S:
        return "expired"
    return "pending"


_REQUEST_COLS = "kind, account_id, expires_at, approved_at, delivered_at, dead_at, code_hash, code_attempts, created_at"


def _request(conn: sqlite3.Connection, request_id: str):
    return conn.execute(f"SELECT {_REQUEST_COLS} FROM identity_login_requests WHERE request_id = ?",
                        (request_id,)).fetchone()


def peek(conn: sqlite3.Connection, request_id: str, now: int) -> str:
    """The state of a login request, as ``pollLogin`` answers it: ``pending``, ``approved`` (its link confirmed, its
    code not yet), ``delivered`` (the code released the session) or ``expired`` (also a request ended by too many
    wrong codes). No state carries a session. Changes nothing."""
    row = _request(conn, request_id)
    if row is None or row[0] != "login":
        return _unknown_state(request_id, now)
    _, account_id, expires_at, approved_at, delivered_at, dead_at = row[:6]
    if delivered_at is not None:
        return "delivered" if now < expires_at else "expired"
    if now >= expires_at or dead_at is not None:
        return "expired"
    if approved_at is not None:
        acct = account_by_id(conn, account_id)
        return "approved" if acct is not None and acct.state == "active" else "expired"
    return "pending"


def confirm(conn: sqlite3.Connection, request_id: str, code: str, code_key: bytes, now: int) -> tuple:
    """``confirmLogin``: the code shown on the confirmed link's page releases the request's session, once.

    Returns ``("not_found",)``, ``("not_approved",)`` (the link is not confirmed yet; no attempt is counted),
    ``("rejected", attempts_left)`` (the ``CODE_ATTEMPTS``-th wrong code ends the request), or
    ``("ok", NewSession)``. Runs as a write."""
    row = _request(conn, request_id)
    if row is None or row[0] != "login":
        return ("not_approved",) if _unknown_state(request_id, now) == "pending" else ("not_found",)
    _, account_id, expires_at, approved_at, delivered_at, dead_at, code_hash, attempts, _ = row
    if now >= expires_at or dead_at is not None or delivered_at is not None:
        return ("not_found",)
    if approved_at is None:
        return ("not_approved",)
    acct = account_by_id(conn, account_id)
    if acct is None or acct.state != "active":
        return ("not_found",)
    if not tokens.code_ok(code_key, request_id, code, code_hash):
        attempts += 1
        left = max(0, CODE_ATTEMPTS - attempts)
        conn.execute("UPDATE identity_login_requests SET code_attempts = ?, dead_at = ? WHERE request_id = ?",
                     (attempts, now if left == 0 else None, request_id))
        return ("rejected", left)
    conn.execute("UPDATE identity_login_requests SET delivered_at = ? WHERE request_id = ?", (now, request_id))
    return ("ok", create_session(conn, account_id, now))


def approve(conn: sqlite3.Connection, token: str, code_key: bytes, now: int) -> dict | None:
    """The POST from a link's confirmation page. None when the token approves nothing (unknown, used, expired, or its
    account cannot use it): one answer for all of them.

    - ``login`` (a mailed magic link): the request is approved and gets its confirmation code, which the answer
      carries for the page to show; nobody is signed in. Only ``confirm`` with that code releases the session.
    - ``invite`` (a mailed invitation): the invited account becomes active; nobody is signed in.
    - ``signin`` (a printed bearer link: a first admin, a recovery, an invitation with no mail): the browser that
      confirms is signed in; an invited account becomes active first.
    """
    row = conn.execute("SELECT request_id, kind, account_id, expires_at, used_at, created_at, dead_at "
                       "FROM identity_login_requests WHERE token_hash = ?", (tokens.digest(token),)).fetchone()
    if row is None:
        return None
    request_id, kind, account_id, expires_at, used_at, created_at, dead_at = row
    if now >= expires_at or used_at is not None or dead_at is not None:
        return None
    acct = account_by_id(conn, account_id)
    if acct is None:
        return None
    if kind == "invite":
        if acct.state != "invited":
            return None
        conn.execute("UPDATE identity_login_requests SET used_at = ? WHERE request_id = ?", (now, request_id))
        _activate(conn, account_id, now)
        return {"outcome": "activated"}
    if kind == "login":
        if acct.state != "active":
            return None
        code = tokens.new_code()
        conn.execute("UPDATE identity_login_requests SET used_at = ?, approved_at = ?, code_hash = ? "
                     "WHERE request_id = ?", (now, now, tokens.code_mac(code_key, request_id, code), request_id))
        return {"outcome": "approved", "code": code, "requested_at": created_at}
    if acct.state == "disabled":
        return None
    conn.execute("UPDATE identity_login_requests SET used_at = ? WHERE request_id = ?", (now, request_id))
    if acct.state == "invited":
        _activate(conn, account_id, now)
    s = create_session(conn, account_id, now)
    return {"outcome": "signed_in", "credential": s.credential, "expires_at": s.expires_at}


def _activate(conn: sqlite3.Connection, account_id: str, now: int) -> None:
    conn.execute("UPDATE identity_accounts SET state = 'active', updated_at = ? WHERE account_id = ? "
                 "AND state = 'invited'", (now, account_id))


# -- sessions ------------------------------------------------------------------------------------------------------

def create_session(conn: sqlite3.Connection, account_id: str, now: int, *, expires_at: int | None = None,
                   exchanged: bool = False) -> NewSession:
    credential = tokens.new_secret()
    end = now + SESSION_LIFETIME_S if expires_at is None else expires_at
    s = NewSession(tokens.new_id("ses"), tokens.new_id("sref"), credential, end)
    conn.execute("INSERT INTO identity_sessions (session_id, session_ref, account_id, credential_hash, created_at, "
                 "expires_at, exchanged) VALUES (?, ?, ?, ?, ?, ?, ?)",
                 (s.session_id, s.session_ref, account_id, tokens.digest(credential), now, s.expires_at,
                  int(exchanged)))
    return s


# -- endpoint discovery: grants and exchanged sessions --------------------------------------------------------------

def session_end(conn: sqlite3.Connection, user_id: str, session_ref: str, now: int) -> int | None:
    """The end (Unix seconds) of the live session ``session_ref`` of ``user_id``, or None when it is not live. For an
    exchanged session it is the end the exchange gave it, which never passes the end of the sign-in it came from."""
    row = conn.execute("SELECT expires_at FROM identity_sessions WHERE session_ref = ? AND account_id = ? "
                       "AND ended_at IS NULL AND expires_at > ?", (session_ref, user_id, now)).fetchone()
    return None if row is None else row[0]


def accept_grant(conn: sqlite3.Connection, issuer: str, jti: str, grant_exp: int, skew_s: int, user_id: str,
                 session_exp: int, max_s: int, stale: bool, now: int) -> tuple:
    """The identity half of ``acceptEndpointGrant``, one write transaction. In order: the ``jti`` of that issuer has
    been accepted before (``("grant_replayed",)``), the user is not an ``active`` account here
    (``("user_not_authorized",)``), the core is stale (``("authorization_stale",)``); only then the ``jti`` is recorded
    until ``grant_exp + skew_s`` and an exchanged session is created that ends at the earlier of ``session_exp`` and
    ``now + max_s`` (``("ok", NewSession)``). A refusal records nothing."""
    if conn.execute("SELECT 1 FROM identity_grants_seen WHERE issuer = ? AND jti = ?", (issuer, jti)).fetchone():
        return ("grant_replayed",)
    if active_account(conn, user_id) is None:
        return ("user_not_authorized",)
    if stale:
        return ("authorization_stale",)
    conn.execute("INSERT INTO identity_grants_seen (issuer, jti, expires_at) VALUES (?, ?, ?)",
                 (issuer, jti, grant_exp + skew_s))
    return ("ok", create_session(conn, user_id, now, expires_at=min(session_exp, now + max_s), exchanged=True))


def lookup(conn: sqlite3.Connection, credential: str) -> SessionView | None:
    row = conn.execute(
        "SELECT s.session_id, s.session_ref, s.account_id, s.expires_at, s.ended_at, s.end_reason, a.display_name, "
        "a.instance_admin, a.state, s.exchanged FROM identity_sessions s JOIN identity_accounts a USING (account_id) "
        "WHERE s.credential_hash = ?", (tokens.digest(credential),)).fetchone()
    if row is None:
        return None
    return SessionView(row[0], row[1], row[2], row[3], row[4], row[5], row[6], bool(row[7]), row[8], bool(row[9]))


@dataclass(frozen=True)
class Standing:
    """An active account as the tables say it is now: its id and its Instance Admin flag."""
    account_id: str
    instance_admin: bool


def live_caller(conn: sqlite3.Connection, user_id: str, session_ref: str, now: int) -> Standing | None:
    """The caller a reader-core ``caller`` reference names, or None: the session must exist, belong to ``user_id``,
    be neither ended nor expired, and its account must be ``active``. Read from the tables on every call."""
    row = conn.execute(
        "SELECT a.account_id, a.instance_admin FROM identity_sessions s JOIN identity_accounts a USING (account_id) "
        "WHERE s.session_ref = ? AND s.account_id = ? AND s.ended_at IS NULL AND s.expires_at > ? "
        "AND a.state = 'active'", (session_ref, user_id, now)).fetchone()
    return None if row is None else Standing(row[0], bool(row[1]))


def active_account(conn: sqlite3.Connection, account_id: str) -> Standing | None:
    """The account if it is ``active``, with its Instance Admin flag as the table holds it now; else None."""
    row = conn.execute("SELECT account_id, instance_admin FROM identity_accounts WHERE account_id = ? "
                       "AND state = 'active'", (account_id,)).fetchone()
    return None if row is None else Standing(row[0], bool(row[1]))


def end_session(conn: sqlite3.Connection, session_id: str, reason: str, now: int) -> bool:
    """End a live session and put its ``session_ref`` on the revocation feed. False when it had ended already."""
    row = conn.execute("SELECT session_ref FROM identity_sessions WHERE session_id = ? AND ended_at IS NULL",
                       (session_id,)).fetchone()
    if row is None:
        return False
    conn.execute("UPDATE identity_sessions SET ended_at = ?, end_reason = ? WHERE session_id = ?",
                 (now, reason, session_id))
    conn.execute("INSERT INTO identity_revocations (session_ref, reason, at) VALUES (?, ?, ?)", (row[0], reason, now))
    return True


def end_sessions_of(conn: sqlite3.Connection, account_id: str, now: int) -> int:
    ids = [r[0] for r in conn.execute("SELECT session_id FROM identity_sessions WHERE account_id = ? "
                                      "AND ended_at IS NULL ORDER BY created_at", (account_id,))]
    return sum(end_session(conn, sid, "revoked", now) for sid in ids)


def live_sessions_of(conn: sqlite3.Connection, account_id: str) -> int:
    return conn.execute("SELECT count(*) FROM identity_sessions WHERE account_id = ? AND ended_at IS NULL",
                        (account_id,)).fetchone()[0]


def logout(conn: sqlite3.Connection, user_id: str, session_ref: str, now: int) -> bool:
    row = conn.execute("SELECT session_id FROM identity_sessions WHERE session_ref = ? AND account_id = ?",
                       (session_ref, user_id)).fetchone()
    return row is not None and end_session(conn, row[0], "revoked", now)


def sweep(conn: sqlite3.Connection, now: int) -> int:
    """End the sessions whose time has passed (each announced as ``expired``) and drop rows no one needs: requests a
    day after they expired, ended sessions after 30 days, revocations after 7 days. Returns sessions ended."""
    ids = [r[0] for r in conn.execute("SELECT session_id FROM identity_sessions WHERE ended_at IS NULL "
                                      "AND expires_at <= ?", (now,))]
    ended = sum(end_session(conn, sid, "expired", now) for sid in ids)
    conn.execute("DELETE FROM identity_login_requests WHERE expires_at <= ?", (now - KEEP_REQUESTS_S,))
    conn.execute("DELETE FROM identity_grants_seen WHERE expires_at < ?", (now,))  # a grant is acceptable through exp + skew
    conn.execute("DELETE FROM identity_sessions WHERE ended_at IS NOT NULL AND ended_at <= ?",
                 (now - KEEP_ENDED_SESSIONS_S,))
    # The newest revocation stays, whatever its age: SQLite gives a new row max(seq) + 1, so the feed's sequence
    # never goes back below where a subscriber stands.
    conn.execute("DELETE FROM identity_revocations WHERE at <= ? AND seq < (SELECT max(seq) FROM "
                 "identity_revocations)", (now - KEEP_REVOCATIONS_S,))
    return ended


def announce(conn: sqlite3.Connection, session_ref: str, reason: str, now: int) -> None:
    """Put ``session_ref`` on the revocation feed (``revoked`` or ``expired``), in the caller's transaction."""
    conn.execute("INSERT INTO identity_revocations (session_ref, reason, at) VALUES (?, ?, ?)",
                 (session_ref, reason, now))


def revocations_after(conn: sqlite3.Connection, seq: int, limit: int = 500) -> list[tuple[int, str, str]]:
    return conn.execute("SELECT seq, session_ref, reason FROM identity_revocations WHERE seq > ? ORDER BY seq "
                        "LIMIT ?", (seq, limit)).fetchall()


def last_revocation(conn: sqlite3.Connection) -> int:
    return conn.execute("SELECT coalesce(max(seq), 0) FROM identity_revocations").fetchone()[0]


# -- operator actions ------------------------------------------------------------------------------------------------
# Each runs inside the command's one BEGIN IMMEDIATE transaction and writes its audit entry in it: the change and its
# entry commit together or not at all.

def bootstrap_admin(conn: sqlite3.Connection, address: str, name: str | None, now: int) -> tuple[Account, str, int]:
    """The first Instance Admin and one printed sign-in link (15 minutes). Only while the instance has no account at
    all; the caller's ``BEGIN IMMEDIATE`` makes the check and the insert one step, so two runs cannot both pass."""
    if account_count(conn) > 0:
        raise IdentityRefused("this instance has accounts already; bootstrap-admin works only on an instance with "
                              "none (use invite, or recover for a lost sign-in link)")
    acct = create_account(conn, address, name, admin=True, state="active", now=now)
    _, token, expires = new_link(conn, "signin", acct.account_id, now, LOGIN_LIFETIME_S)
    audit(conn, now, "bootstrap-admin", acct.account_id, f"first Instance Admin {mask(address)}")
    return acct, token, expires  # type: ignore[return-value]


def invite(conn: sqlite3.Connection, address: str, name: str | None, admin: bool, now: int, *,
           printed: bool) -> tuple[Account, str, int]:
    """An ``invited`` account and its single-use link: a mailed invitation (``invite``, 7 days; it only activates) or,
    with ``printed``, a bearer sign-in link (``signin``, 15 minutes). An address whose account is still ``invited``
    (an invitation that expired or was lost) is invited again: its earlier links stop working."""
    acct = account_by_address(conn, address)
    if acct is not None:
        if acct.state != "invited":
            raise IdentityRefused("an account with that address exists already")
        expire_links_of(conn, acct.account_id, now)
        conn.execute("UPDATE identity_accounts SET instance_admin = ?, display_name = ?, updated_at = ? "
                     "WHERE account_id = ?", (int(admin), _display_name(address, name), now, acct.account_id))
        acct = account_by_id(conn, acct.account_id)
        action = "re-invite"
    else:
        acct = create_account(conn, address, name, admin=admin, state="invited", now=now)
        action = "invite"
    kind, lifetime = ("signin", LOGIN_LIFETIME_S) if printed else ("invite", INVITE_LIFETIME_S)
    _, token, expires = new_link(conn, kind, acct.account_id, now, lifetime)  # type: ignore[union-attr]
    audit(conn, now, action, acct.account_id,  # type: ignore[union-attr]
          f"{'Instance Admin' if admin else 'user'} {mask(address)}, {'printed' if printed else 'mailed'} link")
    return acct, token, expires  # type: ignore[return-value]


def invite_to_offer(conn: sqlite3.Connection, address: str, actor: str, now: int) -> str | None:
    """The invitation that a device offered to ``address`` is made with, by the account ``actor``: its link's token, or None
    when the address has an account that has been active. An address with no account gets an ``invited`` one, a user's. One
    whose account is still ``invited`` is invited again, so its earlier links stop working, and what an operator gave that
    account (its name, the Instance Admin flag) stays. The audit entry names the account and no address, not even masked."""
    acct = account_by_address(conn, address)
    if acct is not None and acct.state != "invited":
        return None
    if acct is None:
        # a name is at most NAME_MAX characters and an address may be longer: refusing it would tell the two apart
        acct, action = create_account(conn, address, address[:NAME_MAX], admin=False, state="invited", now=now), "invite"
    else:
        action = "re-invite"
        expire_links_of(conn, acct.account_id, now)
    _, token, _ = new_link(conn, "invite", acct.account_id, now, INVITE_LIFETIME_S)
    audit(conn, now, action, acct.account_id, "offered a device, mailed link", actor)
    return token


def recover(conn: sqlite3.Connection, ref: str, new_address: str, now: int, *, confirm_address: str | None,
            printed: bool) -> tuple[Account, str, str | None, int | None, int]:
    """End every session of the account, void its links and move it to ``new_address``. With ``printed``, one bearer
    sign-in link (15 minutes) is made; else an invited account gets a new mailed invitation and an active one none
    (it signs in by the normal flow at its new address). An Instance Admin needs ``confirm_address`` equal to its
    current address. Returns (account, old address, token or None, expiry or None, sessions ended)."""
    acct = resolve_account(conn, ref)
    if acct.state == "disabled":
        raise IdentityRefused("the account is disabled; recovery does not enable it")
    if acct.instance_admin:
        if confirm_address is None:
            raise IdentityRefused("the account is an Instance Admin: repeat its current address with --confirm")
        if normalize_address(confirm_address) != acct.address:
            raise IdentityRefused("--confirm does not match the account's current address")
    other = account_by_address(conn, new_address)
    if other is not None and other.account_id != acct.account_id:
        raise IdentityRefused("another account has that address")
    ended = end_sessions_of(conn, acct.account_id, now)
    expire_links_of(conn, acct.account_id, now)
    conn.execute("UPDATE identity_accounts SET address = ?, updated_at = ? WHERE account_id = ?",
                 (new_address, now, acct.account_id))
    token = expires = None
    if printed:
        _, token, expires = new_link(conn, "signin", acct.account_id, now, LOGIN_LIFETIME_S)
    elif acct.state == "invited":
        _, token, expires = new_link(conn, "invite", acct.account_id, now, INVITE_LIFETIME_S)
    audit(conn, now, "recover", acct.account_id,
          f"address {mask(acct.address)} -> {mask(new_address)}, {ended} session(s) ended, "
          f"{'printed link' if printed else 'mailed invitation' if token else 'no link'}")
    return account_by_id(conn, acct.account_id), acct.address, token, expires, ended  # type: ignore[return-value]


def expire_links_of(conn: sqlite3.Connection, account_id: str, now: int) -> None:
    """Every link and login request of the account stops working: none approves, and none releases a session."""
    conn.execute("UPDATE identity_login_requests SET expires_at = ? WHERE account_id = ? AND expires_at > ?",
                 (now, account_id, now))


def disable(conn: sqlite3.Connection, ref: str, now: int, actor: str = "local operator") -> tuple[Account, int]:
    """Disable the account: every session ends at once (announced ``revoked``), every link stops working, and
    ``disabled_at`` and ``delete_after`` (``RETAIN_DISABLED_S`` on) are recorded. The last active Instance Admin
    cannot be disabled. The audit entry names ``actor``; the tokens module's trigger on it revokes every token the
    account minted, in this transaction."""
    acct = resolve_account(conn, ref)
    if acct.state == "disabled":
        raise IdentityRefused("the account is disabled already")
    if acct.instance_admin:
        others = conn.execute("SELECT count(*) FROM identity_accounts WHERE instance_admin = 1 AND state = 'active' "
                              "AND account_id != ?", (acct.account_id,)).fetchone()[0]
        if others == 0:
            raise IdentityRefused("this is the last active Instance Admin; invite or activate another first")
    ended = live_sessions_of(conn, acct.account_id)
    expire_links_of(conn, acct.account_id, now)
    # The state change ends every live session (the identity_accounts_end_sessions trigger).
    conn.execute("UPDATE identity_accounts SET state = 'disabled', updated_at = ?, disabled_at = ?, delete_after = ? "
                 "WHERE account_id = ?", (now, now, now + RETAIN_DISABLED_S, acct.account_id))
    audit(conn, now, "disable", acct.account_id, f"{mask(acct.address)}, {ended} session(s) ended", actor)
    return account_by_id(conn, acct.account_id), ended  # type: ignore[return-value]


# -- the Backend import ------------------------------------------------------------------------------------------

IMPORT_ACTOR = "backend import"


def import_account(conn: sqlite3.Connection, address: str, admin: bool, created_at: int, now: int,
                   source_key: str) -> tuple[str, bool]:
    """An account for an imported user: ``active``, so it signs in by a magic link to its address; no invitation, no
    mail. An account with that address already is taken as it is (its flag and name are not changed). Returns the
    account id and whether it was created. Its audit entry names the source key, never the address."""
    existing = account_by_address(conn, address)
    if existing is not None:
        return existing.account_id, False
    acct = Account(tokens.new_id("acc"), address, address[:NAME_MAX], admin, "active")
    conn.execute("INSERT INTO identity_accounts (account_id, address, display_name, instance_admin, state, "
                 "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                 (acct.account_id, acct.address, acct.display_name, int(admin), "active", created_at, created_at))
    audit(conn, now, "account_imported", acct.account_id, f"source_key={source_key}", actor=IMPORT_ACTOR)
    return acct.account_id, True
