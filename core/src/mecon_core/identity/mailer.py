"""The optional SMTP mailer. Internal to the identity module.

The password is read from ``password_file`` at each send, so a rotated file needs no restart, and it is never
logged. TLS is required: ``implicit`` (SMTPS, usually port 465) or ``starttls`` (usually port 587). ``none`` is
accepted by the config only for a relay on the loopback interface.

The service sends from a background thread behind a bounded queue, so a login answers in the same time whether a
mail goes out or not. A full queue drops the mail and counts the drop. A failure is logged without the address, the
link or any credential.
"""
from __future__ import annotations

import queue
import smtplib
import ssl
import sys
import threading
from dataclasses import dataclass
from email.message import EmailMessage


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
        with open(self.password_file, encoding="utf-8") as f:
            return f.read().strip()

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
            print("identity: the mail queue is full; a mail was dropped", file=sys.stderr, flush=True)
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
                print(f"identity: a mail could not be sent ({type(e).__name__})", file=sys.stderr, flush=True)
            finally:
                self._queue.task_done()


def link_mail(to: str, link: str, *, purpose: str, lifetime: str) -> Mail:
    if purpose == "invite":
        subject = "Your MECON invitation"
        intro = "You have been invited to a MECON Backend. Open this link to accept the invitation and sign in:"
    elif purpose == "login":
        subject = "Your MECON sign-in link"
        intro = ("Someone asked to sign in to a MECON Backend with this address. If it was you, open this link and "
                 "confirm; the Reader that asked will then be signed in:")
    else:
        subject = "Your MECON sign-in link"
        intro = "Open this link to sign in to your MECON Backend:"
    body = (f"{intro}\n\n{link}\n\nThe link works once and expires in {lifetime}. "
            "If you did not expect this mail, ignore it; nothing happens unless the link is confirmed.\n")
    return Mail(to=to, subject=subject, body=body)
