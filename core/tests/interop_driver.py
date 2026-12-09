"""The core's side of the facade interop harness (reader-backend/tests/facade_interop.py): a driver that runs this
core, with its identity module, on a loopback socket for each case, and maps the cases' world actions to the core's
own test hooks.

What it can express today is the session part of the Reader API cases: a world's users become invited and active
accounts (address and display name from the world), and the actions ``sign-in``, ``approve-login`` (which answers the
confirmation code the link's page would show), ``invite-link`` (a mailed invitation's token), ``login-link``,
``sign-in-link``, ``unissued-request-id`` (a well-formed request id this core never issued), ``end-session`` and ``session-authority-down``/``-up`` act on the core directly. Every other action
is missing here on purpose, so the harness reports the cases that use it as not applicable. Devices, messaging and
the other capabilities are not served by this core yet, so the cases that need them fail and say why.

Run from reader-backend/, with this core on the path:

    PYTHONPATH=../core/src:../core/tests python tests/facade_interop.py \\
        --driver interop_driver:make_driver --report report.jsonl --case session-01 ...

Everything is made up per case and deleted afterwards: a temporary data directory, a service token file and an HMAC
key file of mode 600, and the world's synthetic accounts. The mails the core would send are kept in memory by a recording mailer, which is
how the driver finds a login request's link token. Nothing is printed.
"""
from __future__ import annotations

import asyncio
import contextlib
import pathlib
import shutil
import socket
import tempfile
from dataclasses import dataclass
from typing import Any, AsyncIterator

import uvicorn

from helpers import make_cfg
from identity_helpers import Recorder, key_file, token_file
from mecon_core.app import create_app
from mecon_core.config import IdentityConfig
from mecon_core.errors import CoreUnavailable
from mecon_core.identity import api as identity_api
from mecon_core.identity import store, tokens
from mecon_core.service import Core

READER_ORIGIN = "https://reader.example.test"  # the harness's browser origin
PUBLIC_BASE_URL = READER_ORIGIN + "/api/reader/v1"


@dataclass
class Endpoint:
    """Where the facade finds this core: the session lookup and reader-core routes share one listener."""
    core_url: str
    lookup_url: str
    token_file: pathlib.Path
    reader_origins: tuple[str, ...] = (READER_ORIGIN,)


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class CoreDriver:
    def __init__(self) -> None:
        self.core = self.identity = self.mailer = None
        self.accounts: dict[str, str] = {}  # world user name -> account id
        self._read = None

    @contextlib.asynccontextmanager
    async def case(self, world_name: str, world: dict) -> AsyncIterator[Endpoint]:
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="core-interop-"))
        server = task = None
        try:
            self.core = Core(make_cfg(tmp)).open()
            path, _ = token_file(tmp)
            cfg = IdentityConfig(origins=(READER_ORIGIN,), public_base_url=PUBLIC_BASE_URL, token_file=path,
                                 hmac_key_file=key_file(tmp))
            self.mailer = Recorder()
            self.identity = identity_api.Identity(self.core, cfg, mailer=self.mailer, heartbeat_s=1.0)
            self._read = self.identity._read
            await self._seed(world)
            port = _free_port()
            server = uvicorn.Server(uvicorn.Config(
                create_app(self.core, close_on_shutdown=False, identity=self.identity), host="127.0.0.1", port=port,
                log_level="warning", timeout_graceful_shutdown=2))
            task = asyncio.create_task(server.serve())
            for _ in range(500):
                if server.started:
                    break
                if task.done():
                    task.result()
                await asyncio.sleep(0.01)
            base = f"http://127.0.0.1:{port}"
            yield Endpoint(core_url=base, lookup_url=base, token_file=pathlib.Path(path))
        finally:
            if server is not None:
                server.should_exit = True
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(task, 10)
            if self.core is not None:
                self.core.close()
            shutil.rmtree(tmp, ignore_errors=True)
            self.accounts = {}

    async def _seed(self, world: dict) -> None:
        """Every user of the world as an invited account whose (mailed) invitation was confirmed: active, with no
        session yet."""
        for name, user in world.get("users", {}).items():
            addr = store.normalize_address(user["email"])
            now = self.identity.now()

            def invite_and_redeem(c, addr=addr, display=user.get("display_name"), now=now):
                acct, token, _ = store.invite(c, addr, display, False, now, printed=False)
                assert store.approve(c, token, self.identity.code_key, now)["outcome"] == "activated"
                return acct.account_id
            self.accounts[name] = await self.identity.write(invite_and_redeem)

    def _account(self, user: str) -> str:
        if user not in self.accounts:
            raise KeyError(f"no account for world user {user}")
        return self.accounts[user]

    async def _link_token(self, request_id: str) -> str:
        """The approve token the mail of this login request carries, matched by its stored digest."""
        await asyncio.to_thread(self.identity.mail.join)
        row = await self.identity.read(lambda c: c.execute(
            "SELECT token_hash FROM identity_login_requests WHERE request_id = ?", (request_id,)).fetchone())
        if row is None or row[0] is None:
            raise LookupError(f"login request {request_id} has no link")
        for mail in self.mailer.sent:
            for part in mail.body.split():
                if "token=" in part:
                    token = part.split("token=", 1)[1]
                    if tokens.digest(token) == row[0]:
                        return token
        raise LookupError(f"no mail carries the link of login request {request_id}")

    # ---- the runner actions ----

    async def sign_in(self, user: str) -> str:
        account_id, now = self._account(user), self.identity.now()

        def signin(c):
            _, token, _ = store.new_link(c, "signin", account_id, now, store.LOGIN_LIFETIME_S)
            return store.approve(c, token, self.identity.code_key, now)["credential"]
        return await self.identity.write(signin)

    async def approve_login(self, request_id: str) -> str | None:
        """What confirming the mailed link does: the request is approved; the code its page shows comes back."""
        token, now = await self._link_token(request_id), self.identity.now()
        result = await self.identity.write(lambda c: store.approve(c, token, self.identity.code_key, now))
        return None if result is None else result.get("code")

    async def invite_link(self, email: str) -> str:
        """A mailed invitation for a new account at ``email`` (it only activates the account)."""
        addr, now = store.normalize_address(email), self.identity.now()
        return await self.identity.write(lambda c: store.invite(c, addr, None, False, now, printed=False)[1])

    async def login_link(self, request_id: str) -> str:
        return await self._link_token(request_id)

    async def sign_in_link(self, user: str) -> str:
        account_id, now = self._account(user), self.identity.now()
        return await self.identity.write(
            lambda c: store.new_link(c, "signin", account_id, now, store.LOGIN_LIFETIME_S)[1])

    async def unissued_request_id(self, age_s: int) -> str:
        """A request id of this core's form, started ``age_s`` seconds ago, that no request has (nothing is stored)."""
        return store.new_request_id(self.identity.now() - age_s)

    async def end_session(self, credential: str) -> None:
        now = self.identity.now()

        def end(c):
            view = store.lookup(c, credential)
            if view is None or not store.end_session(c, view.session_id, "revoked", now):
                raise LookupError("end-session: the client holds no live session this core issued")
        await self.identity.write(end)

    async def session_authority(self, up: bool) -> None:
        if up:
            self.identity._read = self._read
            return

        def down(fn: Any):
            raise CoreUnavailable("the session authority is down (interop test hook)")
        self.identity._read = down


def make_driver() -> CoreDriver:
    return CoreDriver()
