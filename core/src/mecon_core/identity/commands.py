"""The identity module's operator commands: ``bootstrap-admin``, ``invite``, ``recover`` and ``disable``.

They run on the host, on the instance's own data directory, beside a serving process or without one: each is one
``BEGIN IMMEDIATE`` transaction on a connection of its own, which SQLite serialises with the service's writer. A
serving process sees the change at its next read, and announces ended sessions on its revocation feed. Nothing here
is reachable over the network.

A command prints only the one link it was asked for, and only when no mail is sent; it never prints a credential.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Callable
from dataclasses import dataclass

from ..config import IdentityConfig
from ..db import transaction
from . import store
from .mailer import SmtpMailer, link_mail
from .service import iso, link_for


@dataclass(frozen=True)
class Outcome:
    message: str            # what the operator reads (stderr)
    link: str | None = None  # printed on stdout when it was not mailed


def _mailer(cfg: IdentityConfig):
    s = cfg.smtp
    if s is None:
        return None
    return SmtpMailer(host=s.host, port=s.port, sender=s.sender, username=s.username, password_file=s.password_file,
                      tls=s.tls)


def _deliver(cfg: IdentityConfig, mailer, address: str, token: str, *, purpose: str, lifetime: str,
             what: str) -> Outcome:
    link = link_for(cfg.public_base_url, token)
    if mailer is None:
        return Outcome(f"{what}; no SMTP is configured, so hand this link over yourself (it works once, for "
                       f"{lifetime}):", link)
    try:
        mailer.send(link_mail(address, link, purpose=purpose, lifetime=lifetime))
    except Exception as e:  # noqa: BLE001 - the link still exists; the operator may hand it over instead
        return Outcome(f"{what}; the mail could not be sent ({type(e).__name__}), so hand this link over "
                       f"yourself (it works once, for {lifetime}):", link)
    return Outcome(f"{what}; the link was mailed to {address}")


def _in_transaction(conn: sqlite3.Connection, fn: Callable[[sqlite3.Connection], object]):
    with transaction(conn):
        return fn(conn)


def bootstrap_admin(conn: sqlite3.Connection, cfg: IdentityConfig, address: str, name: str | None, now: int,
                    *, mailer=None) -> Outcome:
    addr = store.normalize_address(address)
    acct, token, expires = _in_transaction(conn, lambda c: store.bootstrap_admin(c, addr, name, now))
    # The bootstrap link is always printed: the first admin may have no working mail yet.
    return Outcome(f"made the first Instance Admin {acct.account_id} ({acct.address}); sign in with this link "
                   f"(it works once, until {iso(expires)}):", link_for(cfg.public_base_url, token))


def invite(conn: sqlite3.Connection, cfg: IdentityConfig, address: str, name: str | None, admin: bool, now: int,
           *, mailer=None) -> Outcome:
    addr = store.normalize_address(address)
    acct, token, _ = _in_transaction(conn, lambda c: store.invite(c, addr, name, admin, now))
    role = "an Instance Admin" if admin else "a user"
    return _deliver(cfg, mailer if mailer is not None else _mailer(cfg), acct.address, token, purpose="invite",
                    lifetime="7 days", what=f"invited {acct.account_id} ({acct.address}) as {role}")


def recover(conn: sqlite3.Connection, cfg: IdentityConfig, account: str, new_address: str, now: int,
            *, mailer=None) -> Outcome:
    addr = store.normalize_address(new_address)
    acct, token, _, ended = _in_transaction(conn, lambda c: store.recover(c, account, addr, now))
    purpose, lifetime = ("invite", "7 days") if acct.state == "invited" else ("signin", "15 minutes")
    return _deliver(cfg, mailer if mailer is not None else _mailer(cfg), acct.address, token, purpose=purpose,
                    lifetime=lifetime,
                    what=f"recovered {acct.account_id}: {ended} session(s) ended, sign-in moved to {acct.address}")


def disable(conn: sqlite3.Connection, account: str, now: int) -> Outcome:
    acct, ended = _in_transaction(conn, lambda c: store.disable(c, account, now))
    return Outcome(f"disabled {acct.account_id} ({acct.address}): {ended} session(s) ended")
