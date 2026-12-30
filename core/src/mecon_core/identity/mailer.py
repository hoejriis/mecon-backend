"""The optional SMTP mailer. Internal to the identity module.

The password is read from ``password_file`` at each send (``read_secret_file``: mode 600 or 400, one trailing
newline stripped), so a rotated file needs no restart, and it is never logged. TLS is required: ``implicit`` (SMTPS, usually port 465) or ``starttls`` (usually port 587). ``none`` is
accepted by the config only for a relay on the loopback interface.

The service sends from a background thread behind a bounded queue, so a login answers in the same time whether a
mail goes out or not. A full queue drops the mail and counts the drop. A failure is logged without the address, the
link or any credential.
"""
from __future__ import annotations

import logging
import queue
import smtplib
import ssl
import threading
from dataclasses import dataclass
from email.message import EmailMessage

from ..config import read_secret_file

LOG = logging.getLogger("mecon_core.identity")


@dataclass(frozen=True)
class Mail:
    to: str
    subject: str
    body: str


class SmtpMailer:
    def __init__(self, *, host: str, port: int, sender: str, username: str | None, password_file: str | None,
                 tls: str, timeout_s: float = 20.0) -> None:
        self.host, self.port, self.sender = host, port, sender
        self.username, self.password_file, self.tls, self.timeout_s = username, password_file, tls, timeout_s

    def _password(self) -> str | None:
        if not self.password_file:
            return None
        return read_secret_file(self.password_file, what="identity.smtp.password_file").decode("utf-8")

    def send(self, mail: Mail) -> None:
        msg = EmailMessage()
        msg["From"] = self.sender
        msg["To"] = mail.to
        msg["Subject"] = mail.subject
        msg.set_content(mail.body, cte="7bit")  # ASCII text: the link stays on one line, unwrapped
        ctx = ssl.create_default_context()
        if self.tls == "implicit":
            client: smtplib.SMTP = smtplib.SMTP_SSL(self.host, self.port, timeout=self.timeout_s, context=ctx)
        else:
            client = smtplib.SMTP(self.host, self.port, timeout=self.timeout_s)
        with client:
            if self.tls == "starttls":
                client.starttls(context=ctx)
            password = self._password()
            if password is not None:
                client.login(self.username or self.sender, password)
            client.send_message(msg)


class MailQueue:
    """Sends on its own thread. ``put`` never blocks: a full queue drops the mail (``dropped`` counts it)."""

    def __init__(self, mailer, bound: int = 100) -> None:
        self.mailer = mailer
        self._queue: queue.Queue = queue.Queue(maxsize=bound)
        self.dropped = 0
        self.failed = 0
        self._thread = threading.Thread(target=self._loop, name="identity-mail", daemon=True)
        self._thread.start()

    def put(self, mail: Mail) -> bool:
        try:
            self._queue.put_nowait(mail)
            return True
        except queue.Full:
            self.dropped += 1
            LOG.error("identity: the mail queue is full; a mail was dropped", extra={"queued": self._queue.qsize()})
            return False

    def join(self) -> None:
        self._queue.join()

    def _loop(self) -> None:
        while True:
            mail = self._queue.get()
            try:
                self.mailer.send(mail)
            except Exception as e:  # noqa: BLE001 - logged by type only: the message may name the address
                self.failed += 1
                LOG.error("identity: a mail could not be sent (%s)", type(e).__name__, extra={"error": type(e).__name__})
            finally:
                self._queue.task_done()


def link_mail(to: str, link: str, *, purpose: str, lifetime: str) -> Mail:
    """A mailed link: a sign-in request (``login``) or an invitation (``invite``). A login mail never carries the
    confirmation code: the link's page shows it, after the confirmation."""
    if purpose == "invite":
        subject = "Your MECON invitation"
        intro = ("You have been invited to a MECON Backend. Open this link and confirm to activate your account; "
                 "then sign in from the MECON Reader with this address:")
    elif purpose == "login":
        subject = "Your MECON sign-in link"
        intro = ("Someone asked to sign in to a MECON Backend with this address. If it was you, open this link and "
                 "confirm; the page then shows a code to type into the Reader that asked:")
    else:
        raise ValueError(f"no mail for a {purpose!r} link: printed links are never mailed")
    body = (f"{intro}\n\n{link}\n\nThe link works once and expires in {lifetime}. "
            "If you did not expect this mail, ignore it; nothing happens unless the link is confirmed.\n")
    return Mail(to=to, subject=subject, body=body)


def address_changed_mail(to: str, new_address_masked: str) -> Mail:
    """To the old address, on a recovery: the only signal if the old mailbox was not the owner's any more."""
    return Mail(to=to, subject="Your MECON sign-in address was changed",
                body=("An operator of your MECON Backend moved the sign-in of the account that used this address to "
                      f"{new_address_masked}, and ended its sessions. If you did not ask for this, contact the "
                      "operator at once.\n"))


def recovered_mail(to: str) -> Mail:
    """To the new address, on a recovery of an active account: no link; it signs in by the normal flow."""
    return Mail(to=to, subject="Your MECON account was recovered",
                body=("An operator of your MECON Backend moved your account's sign-in to this address. Sign in from "
                      "the MECON Reader with this address.\n"))
