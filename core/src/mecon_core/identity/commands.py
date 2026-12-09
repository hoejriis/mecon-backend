"""The identity module's operator commands: ``bootstrap-admin``, ``invite``, ``recover`` and ``disable``.

They run on the host, on the instance's own data directory, beside a serving process or without one: each change is
one ``BEGIN IMMEDIATE`` transaction on a connection of its own, which SQLite serialises with the service's writer,
and it writes its audit entry (actor ``local operator``, the account id, masked addresses, the time) in the same
transaction, so a change whose entry cannot be written does not happen. A serving process sees the change at its
next read and announces ended sessions on its revocation feed. Nothing here is reachable over the network.

Printed links are bearer links (``signin``): whoever confirms one first is signed in. They are made only for a first
admin, a recovery, or an invitation that cannot be mailed, and are never mailed. Mailed links are the normal flows:
an invitation only activates its account; a sign-in needs the code its page shows.

A command prints only the one link it was asked for, after the transaction that made it has committed; it never
prints a credential.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Callable
from dataclasses import dataclass

from ..config import IdentityConfig
from . import store
from .mailer import SmtpMailer, address_changed_mail, link_mail, recovered_mail
from .service import iso, link_for

BEARER = ("This is a bearer link: whoever confirms it first is signed in as that account. Hand it over yourself, "
          "privately; it works once, until {expires}.")


@dataclass(frozen=True)
class Outcome:
    message: str               # what the operator reads (stderr)
    link: str | None = None    # a printed bearer link, when one was made
    expires_at: str | None = None


def _mailer(cfg: IdentityConfig):
    s = cfg.smtp
    if s is None:
        return None
    return SmtpMailer(host=s.host, port=s.port, sender=s.sender, username=s.username, password_file=s.password_file,
                      tls=s.tls)


def immediate(conn: sqlite3.Connection, fn: Callable[[sqlite3.Connection], object]):
    """``fn`` in one ``BEGIN IMMEDIATE`` transaction: the write lock is taken before the first read, so a check and
    the insert it guards (the bootstrap's "no account yet") are one step against every other writer."""
    conn.execute("BEGIN IMMEDIATE")
    try:
        out = fn(conn)
        conn.execute("COMMIT")
        return out
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


def _printed(cfg: IdentityConfig, token: str, expires: int, message: str) -> Outcome:
    e = iso(expires)
    return Outcome(f"{message}. {BEARER.format(expires=e)}", link_for(cfg.public_base_url, token), e)


def _send(mailer, mail) -> str | None:
    """None when sent, else the failure's type (never its message, which may name the address)."""
    try:
        mailer.send(mail)
        return None
    except Exception as e:  # noqa: BLE001
        return type(e).__name__


def bootstrap_admin(conn: sqlite3.Connection, cfg: IdentityConfig, address: str, name: str | None, now: int,
                    *, mailer=None) -> Outcome:
    """The first Instance Admin and its printed bearer link (15 minutes). A lost link is replaced with ``recover``."""
    addr = store.normalize_address(address)
    acct, token, expires = immediate(conn, lambda c: store.bootstrap_admin(c, addr, name, now))
    return _printed(cfg, token, expires, f"made the first Instance Admin {acct.account_id} ({acct.address}); if this "
                                         f"link is lost, run recover {acct.account_id} --address {acct.address} "
                                         f"--confirm {acct.address}")


def invite(conn: sqlite3.Connection, cfg: IdentityConfig, address: str, name: str | None, admin: bool, now: int,
           *, mailer=None) -> Outcome:
    """With SMTP: an invitation mailed (7 days) that only activates the account. Without SMTP, or when the mail
    fails: a printed bearer link (15 minutes) in its place."""
    addr = store.normalize_address(address)
    mailer = mailer if mailer is not None else _mailer(cfg)
    role = "an Instance Admin" if admin else "a user"
    if mailer is None:
        acct, token, expires = immediate(conn, lambda c: store.invite(c, addr, name, admin, now, printed=True))
        return _printed(cfg, token, expires, f"invited {acct.account_id} ({acct.address}) as {role}; no SMTP is "
                                             f"configured")
    acct, token, _ = immediate(conn, lambda c: store.invite(c, addr, name, admin, now, printed=False))
    failed = _send(mailer, link_mail(acct.address, link_for(cfg.public_base_url, token), purpose="invite",
                                     lifetime="7 days"))
    if failed is None:
        return Outcome(f"invited {acct.account_id} ({acct.address}) as {role}; the invitation was mailed")
    acct, token, expires = immediate(conn, lambda c: store.invite(c, addr, name, admin, now, printed=True))
    return _printed(cfg, token, expires, f"invited {acct.account_id} ({acct.address}) as {role}; the mail could not "
                                         f"be sent ({failed}), so the mailed invitation was voided")


def recover(conn: sqlite3.Connection, cfg: IdentityConfig, account: str, new_address: str, now: int,
            *, confirm: str | None = None, mailer=None) -> Outcome:
    """End every session of the account, void its links and move it to ``new_address``. Without SMTP a printed
    bearer link (15 minutes) follows. With SMTP the old address is told of the change, and the new one gets a new
    invitation (an invited account) or a notice (an active one, which then signs in by the normal flow)."""
    addr = store.normalize_address(new_address)
    mailer = mailer if mailer is not None else _mailer(cfg)
    printed = mailer is None
    acct, old, token, expires, ended = immediate(
        conn, lambda c: store.recover(c, account, addr, now, confirm_address=confirm, printed=printed))
    what = f"recovered {acct.account_id}: {ended} session(s) ended, sign-in moved to {acct.address}"
    if printed:
        return _printed(cfg, token, expires, f"{what}; no SMTP is configured")
    notes = []
    if old != acct.address:
        failed = _send(mailer, address_changed_mail(old, store.mask(acct.address)))
        notes.append("the old address was told" if failed is None
                     else f"the notice to the old address could not be sent ({failed})")
    if token is not None:
        failed = _send(mailer, link_mail(acct.address, link_for(cfg.public_base_url, token), purpose="invite",
                                         lifetime="7 days"))
        if failed is not None:
            acct, token, expires = immediate(
                conn, lambda c: store.invite(c, acct.address, acct.display_name, acct.instance_admin, now,
                                             printed=True))
            return _printed(cfg, token, expires, f"{what}; {', '.join(notes + [f'the invitation could not be sent '
                                                                                f'({failed})'])}")
        notes.append("a new invitation was mailed")
    else:
        failed = _send(mailer, recovered_mail(acct.address))
        notes.append("the new address was told to sign in" if failed is None
                     else f"the notice to the new address could not be sent ({failed})")
    return Outcome(f"{what}; {', '.join(notes)}")


def disable(conn: sqlite3.Connection, account: str, now: int) -> Outcome:
    acct, ended = immediate(conn, lambda c: store.disable(c, account, now))
    return Outcome(f"disabled {acct.account_id} ({acct.address}): {ended} session(s) ended; its data is kept until "
                   f"{iso(now + store.RETAIN_DISABLED_S)} (delete_after)")
