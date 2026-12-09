"""Test helpers for the identity module: a core with ``[identity]`` over a temp directory, a made-up service token in
a mode-600 file, a clock the test moves, a mailer that records instead of sending, and HTTP calls with the token."""
from __future__ import annotations

import os
import secrets
from dataclasses import dataclass, field

import pytest
from starlette.testclient import TestClient

from helpers import make_cfg
from mecon_core.app import create_app
from mecon_core.config import IdentityConfig
from mecon_core.identity import api as identity_api
from mecon_core.service import Core

ORIGIN = "https://reader.example.org"
FOREIGN = "https://elsewhere.example.com"
BASE_URL = "https://reader.example.org/api/reader/v1"
T0 = 1_900_000_000


class Clock:
    def __init__(self, t: float = T0) -> None:
        self.t = t

    def __call__(self) -> float:
        return self.t

    def advance(self, s: float) -> None:
        self.t += s


@dataclass
class Recorder:
    """A mailer that keeps what it was asked to send."""
    sent: list = field(default_factory=list)

    def send(self, mail) -> None:
        self.sent.append(mail)


def token_file(tmp_path, value: str | None = None) -> tuple[str, str]:
    value = value or "synthetic-service-token-" + secrets.token_hex(16)
    p = tmp_path / "service-token"
    p.write_text(value + "\n")
    os.chmod(p, 0o600)
    return str(p), value


def key_file(tmp_path) -> str:
    """A made-up HMAC key in a mode-600 file."""
    p = tmp_path / "identity-key"
    p.write_text(secrets.token_hex(32))  # printable: a random trailing newline byte would be stripped
    os.chmod(p, 0o600)
    return str(p)


def identity_cfg(tmp_path, **kw) -> IdentityConfig:
    path, _ = token_file(tmp_path, kw.pop("token", None))
    return IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                          hmac_key_file=kw.pop("hmac_key_file", None) or key_file(tmp_path), **kw)


@dataclass
class Rig:
    core: Core
    identity: identity_api.Identity
    client: TestClient
    token: str
    clock: Clock
    mailer: Recorder

    def auth(self, token: str | None = None) -> dict:
        return {"Authorization": f"Bearer {token or self.token}"}

    def post(self, path: str, body, *, token: str | None = None, headers: dict | None = None):
        return self.client.post(path, json=body, headers={**self.auth(token), **(headers or {})})

    # ---- the steps a Reader and its user take ----

    def start(self, email: str, *, client_address: str = "192.0.2.10", origin: str | None = ORIGIN,
              sec_fetch_site: str | None = "same-origin"):
        return self.post("/reader/login/start", {"email": email, "origin": origin, "sec_fetch_site": sec_fetch_site,
                                                 "client_address": client_address})

    def poll(self, request_id: str, *, client_address: str = "192.0.2.10"):
        return self.post("/reader/login/poll", {"request_id": request_id, "client_address": client_address})

    def confirm(self, request_id: str, code: str, *, client_address: str = "192.0.2.10"):
        return self.post("/reader/login/confirm", {"request_id": request_id, "code": code,
                                                   "client_address": client_address})

    def approve(self, token: str, *, client_address: str = "198.51.100.7", origin: str | None = ORIGIN,
                sec_fetch_site: str | None = "same-origin"):
        return self.post("/reader/login/approve", {"token": token, "origin": origin,
                                                   "sec_fetch_site": sec_fetch_site,
                                                   "client_address": client_address})

    def lookup(self, credential: str, purpose: str = "read", *, origin: str | None = ORIGIN,
               sec_fetch_site: str | None = "same-origin", csrf: str | None = None):
        body = {"credential": credential, "purpose": purpose, "origin": origin, "sec_fetch_site": sec_fetch_site}
        if csrf is not None:
            body["csrf_token"] = csrf
        return self.post("/lookup", body)

    def logout(self, user_id: str, session_ref: str):
        return self.post("/reader/logout", {"caller": {"user_id": user_id, "session_ref": session_ref}})

    def mailed_token(self) -> str:
        """The approve token in the newest recorded mail (what the user's mailbox would hold)."""
        self.identity.mail.join()
        body = self.mailer.sent[-1].body
        return body.split("token=", 1)[1].split()[0]

    def sign_in(self, email: str) -> dict:
        """Start, confirm the mailed link (its page shows the code), type the code: the session the Reader gets."""
        rid = self.start(email).json()["request_id"]
        a = self.approve(self.mailed_token()).json()
        assert a["outcome"] == "approved", a
        assert self.poll(rid).json() == {"state": "approved"}
        r = self.confirm(rid, a["code"])
        assert r.status_code == 200, r.text
        return r.json()


def link_token(link: str) -> str:
    return link.split("token=", 1)[1]


@pytest.fixture
def rig(tmp_path):
    clock = Clock()
    core = Core(make_cfg(tmp_path), clock=clock).open()
    path, token = token_file(tmp_path)
    cfg = IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                         hmac_key_file=key_file(tmp_path))
    mailer = Recorder()
    ident = identity_api.Identity(core, cfg, mailer=mailer, clock=clock, sweep_s=3600)
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident)) as client:
        yield Rig(core, ident, client, token, clock, mailer)
    core.close()


def run_command(rig: Rig, name: str, *args, **kw):
    """An operator command against the rig's data directory, on its own connection (as the CLI runs it)."""
    from mecon_core.db import connect
    conn = connect(rig.core.path("core"))
    try:
        fn = getattr(identity_api.commands, name)
        if name == "disable":
            return fn(conn, *args, int(rig.clock()), **kw)
        return fn(conn, rig.identity.cfg, *args, int(rig.clock()), **kw)
    finally:
        conn.close()


def active_account(rig: Rig, email: str, *, admin: bool = False) -> str:
    """Invite (a printed bearer link, as without SMTP) and redeem: an active account. Returns its id."""
    out = run_command(rig, "invite", email, None, admin, mailer=None)
    r = rig.approve(link_token(out.link))
    assert r.status_code == 200 and r.json()["outcome"] == "signed_in", r.text
    return out.message.split()[1]
