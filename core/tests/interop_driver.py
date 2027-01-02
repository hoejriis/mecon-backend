"""The core's side of the facade interop harness (reader-backend/tests/facade_interop.py) and of the reader-core
replay against this core (reader-backend/tests/core_replay.py, ``DriverReplay``): a driver that runs this core on a
loopback socket for each case, and maps the cases' world actions to the core's own test hooks.

The world is seeded as the core would hold it: each user becomes an invited and active account (address and display
name from the world; ``role: instance_admin`` sets the Instance Admin flag); each fleet is created with its owner (a
user whose ``owns`` names it, else a synthetic owner account outside the world); every other user of a fleet is a
member; and each Companion or repeater a user holds is registered in that user's fleet, a Companion assigned to them.
A device no user holds, or of another kind, is not registered.

The actions it maps: for the Reader API cases ``sign-in``, ``approve-login`` (which answers the confirmation code the
link's page would show), ``invite-link`` (a mailed invitation's token), ``login-link``, ``sign-in-link``,
``unissued-request-id`` (a well-formed request id this core never issued), ``end-session``, ``events-checkpoint``,
``age-out-events`` and ``session-authority-down``/``-up``; for the reader-core cases ``issue-session``, ``user-id``, ``end-session`` and
``expire-session`` (by ``session_ref``), ``core-degraded``/``-recovered``, ``age-out-events``, ``reassign-device`` and
``device-status`` (reader-core draft 14), the switches ``sending`` (the send and lease cases) and ``lease_signing`` (the lease cases), and the switch ``endpoint_discovery`` (the discovery cases: off, the world's
start, is a core with no ``[endpoints]``). The facade isolation suite (reader-backend/tests/test_core_isolation.py)
also uses ``disable_account``, which no published case names. Every other action is missing here on purpose, so the harness reports the
cases that use it as not applicable. The world's messages are put into the history of its Companions, and ``receive-channel`` (with a
packet hash or without) adds one. Its identities are in the core's directory. Sends, contacts, channels and the other capabilities are not served by
this core yet, so the cases that need them fail and say why.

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
import hashlib
import pathlib
import secrets
import shutil
import socket
import sys
import tempfile
import time
from dataclasses import dataclass
from typing import Any, AsyncIterator

import uvicorn

from helpers import make_cfg
from identity_helpers import Recorder, key_file, token_file
from mecon_core import logring
from mecon_core.app import create_app
from mecon_core.config import IdentityConfig
from mecon_core.devices import api as devices_api
from mecon_core.devices import store as dstore
from mecon_core.errors import CoreUnavailable
from mecon_core.identity import api as identity_api
from mecon_core.identity import store, tokens
from mecon_core.messaging import api as messaging_api
from mecon_core.messaging import history as mhistory
from mecon_core.messaging import store as mstore
from mecon_core.leases import api as leases_api
from mecon_core.service import Core
from send_world import ports as send_ports

# The coverage service (coverage/src) stands in for the Deployment's coverage ingestion route, reading this core's file.
sys.path.append(str(pathlib.Path(__file__).resolve().parents[2] / "coverage" / "src"))

try:  # the harness's own class, so a hook that cannot express an action is reported not applicable
    from replay import NotApplicable
except ImportError:  # the driver used without the harness
    class NotApplicable(Exception):
        pass

# The switch value that is this core's only state, because it does not serve what the switch turns on: such a step changes
# nothing, and the case then says whether the facade shows the capability as absent. The core that comes to serve one
# takes the entry out and gives the switch its hook.
NOT_SERVED = {"contact_channel_writes": "off", "web_push": "off", "assignment_offers": "off", "reports": "off"}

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


class _LeaseDirectory:
    """The port of offline leases to identities, channels and the send switch, from the world: the core holds none of
    them yet (Issue #541)."""

    def __init__(self, driver: "CoreDriver", world: dict) -> None:
        self.driver, self.world = driver, world
        self.sending = world.get("switches", {}).get("sending") != "off"

    def _user(self, account_id: str) -> dict:
        return next(u for n, u in self.world["users"].items() if self.driver.accounts[n] == account_id)

    def sending_enabled(self, conn) -> bool:
        return self.sending

    def identities(self, conn, account_id: str) -> list:
        mine = {n: self.world["identities"][n] for n in self._user(account_id).get("identities", [])}
        return [leases_api.LeaseIdentity(f"idn_{n}", self.driver.devices.get(i.get("device"), ""),
                                         i.get("can_send", True)) for n, i in mine.items()]

    def channels(self, conn, account_id: str) -> list[str]:
        fleet = self._user(account_id).get("fleet")
        return [f"channel_{n}" for n, c in self.world.get("channels", {}).items() if fleet in c.get("fleets", [])]


class CoreDriver:
    def __init__(self) -> None:
        self.core = self.identity = self.mailer = self.app = self.discovery = self._stale_check = None
        self.accounts: dict[str, str] = {}  # world user name -> account id
        self.devices: dict[str, str] = {}  # world device name -> device id
        self.identities: dict[str, str] = {}  # world identity name -> identity id
        self.world: dict = {}
        self._read = None
        self._uploads: list[dict] = []
        self.coverage = None  # (Store, CoreAuthority, TestClient) while the world serves native coverage credentials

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
            self._open_coverage(tmp, world)
            self.sends = send_ports()
            if "push_native" in world.get("switches", {}):
                self.identity.push_native = world["switches"]["push_native"] == "on"
            await self._seed(world)
            await self._open_leases(tmp, world)
            port = _free_port()
            self.discovery = _Degradable(_discovery(tmp))
            ring = logring.attach("mecon_core")
            self.app = _Switch(create_app(self.core, close_on_shutdown=False, identity=self.identity, ring=ring,
                                          sends=self.sends),
                               create_app(self.core, close_on_shutdown=False, identity=self.identity,
                                          discovery=self.discovery, sends=self.sends))
            self._stale_check, self.identity.stale_check = self.identity.stale_check, None  # off: no [endpoints]
            server = uvicorn.Server(uvicorn.Config(self.app, host="127.0.0.1", port=port, log_level="warning",
                                                   timeout_graceful_shutdown=2))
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
            self._close_coverage()
            if self.core is not None:
                self.core.close()
            shutil.rmtree(tmp, ignore_errors=True)
            self.accounts, self.devices, self.identities, self._uploads = {}, {}, {}, []

    async def _open_leases(self, tmp: pathlib.Path, world: dict) -> None:
        """Offline leases as ``[leases]`` configures them, with the world's ``lease_signing`` switch."""
        self._lease_dir, self._leases = tmp, leases_api.Leases(None, _LeaseDirectory(self, world))
        await self.rotate_lease_key()
        self._lease_signing(world.get("switches", {}).get("lease_signing", "on"))

    async def rotate_lease_key(self) -> None:
        """What an operator does: a new key file, and a start with it."""
        path = str(self._lease_dir / f"lease-key-{secrets.token_hex(4)}")
        leases_api.generate_key_file(path)
        loaded = await self.identity.write(lambda c: leases_api.load(c, path, self.identity.now()))
        self._leases.key = self._lease_key = loaded.key

    async def revoke_lease_keys(self) -> None:
        """The operator revokes every key on record, then starts with a new one."""
        await self.identity.write(lambda c: [leases_api.revoke(c, k[0], self.identity.now())
                                             for k in leases_api.keys(c)])
        await self.rotate_lease_key()

    def _lease_signing(self, value: str) -> None:
        """``on``; ``off``: the core offers leases and cannot sign (no usable key file); ``absent``: no ``[leases]``."""
        self._leases.key = self._lease_key if value == "on" else None
        self.identity.leases = None if value == "absent" else self._leases

    def _open_coverage(self, tmp: pathlib.Path, world: dict) -> None:
        """A world that lists the `coverage_sources` switch serves native coverage credentials: the core's capability
        follows the switch, and the coverage service runs in process over this core's own database file."""
        switch = world.get("switches", {}).get("coverage_sources")
        if switch is None:
            return
        self.identity.coverage_sources = switch == "on"
        from starlette.testclient import TestClient
        from mecon_coverage.app import create_app as coverage_app
        from mecon_coverage.coreauthority import CoreAuthority
        from mecon_coverage.store import Store
        authority = CoreAuthority(self.core.path("core"), "dep_interop")
        store = Store(str(tmp / "coverage-store"), clock=time.time)
        client = TestClient(coverage_app(store, authority))
        client.__enter__()
        self.coverage = (store, authority, client)

    def _close_coverage(self) -> None:
        if self.coverage is not None:
            store, authority, client = self.coverage
            with contextlib.suppress(Exception):
                client.__exit__(None, None, None)
            authority.close()
            store.close()
            self.coverage = None

    async def set_switch(self, switch: str, value: Any) -> None:
        if switch == "endpoint_discovery":
            # the second app's build set the shared identity's ``ses-stale`` check; a core without discovery has none
            self.app.discovery = value == "on"
            self.identity.stale_check = self._stale_check if self.app.discovery else None
            return
        if switch == "push_native":
            self.identity.push_native = value == "on"
            return
        if NOT_SERVED.get(switch) == value:
            return  # this core serves none of it, which is the state the case asks for
        if switch == "lease_signing":
            self._lease_signing(value)
            return
        if switch == "sending":  # both read it: a send, and what a lease grants
            self.sends.directory.enabled = value == "on"
            self._leases.directory.sending = value == "on"
            return
        if switch != "coverage_sources" or self.coverage is None:
            raise NotApplicable(f"switch {switch}: this core has no such hook")
        self.identity.coverage_sources = value == "on"

    async def native_upload(self, value: str) -> None:
        """One valid observation to the coverage ingestion route with `value` as the bearer; the answer is kept."""
        if self.coverage is None:
            raise NotApplicable("this world serves no native coverage credentials")
        store, _, client = self.coverage
        item = {"observation_id": "n_" + secrets.token_hex(16), "kind": "rx", "captured_at": int(time.time()) - 60,
                "position": {"lat": 11.1, "lon": 21.1}, "heard": [{"repeater_id": "4E", "id_bytes": 1, "snr_db": 5}]}
        before = store.count_all()
        r = await asyncio.to_thread(lambda: client.post("/api/coverage/v1/observations", json={"observations": [item]},
                                                        headers={"authorization": f"Bearer {value}"}))
        body = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
        self._uploads.append({"credential": value, "status": r.status_code,
                              "code": None if r.status_code == 200 else body.get("code"),
                              "stored": store.count_all() - before})

    async def delete_account(self, user: str) -> None:
        """The account's deletion: the account is disabled (its sessions end, its credentials are revoked by the module's
        trigger), then ``retire_account`` runs as the code that deletes the account at ``delete_after`` will: consent is
        withdrawn with deletion and the sources are retired. A disable alone deletes nothing."""
        from mecon_core.coverage_sources import api as cs_api
        account_id = self._account(user)
        await self.disable_account(user)
        now = self.identity.now()
        await self.identity.write(lambda c: cs_api.retire_account(c, account_id, now))

    async def native_observations(self, name: str) -> list[dict]:
        if name == "native-push-tokens":
            names = {account_id: user for user, account_id in self.accounts.items()}
            rows = await self.identity.read(lambda c: c.execute(
                "SELECT account_id, platform, app_id, environment, token FROM identity_native_push").fetchall())
            return [{"user": names.get(r[0], r[0]), "platform": r[1], "app_id": r[2], "environment": r[3],
                     "token": r[4]} for r in rows]
        if self.coverage is None:
            raise NotApplicable("this world serves no native coverage credentials")
        store, authority, _ = self.coverage
        if name == "native-uploads":
            return [dict(r) for r in self._uploads]
        from mecon_coverage.coreauthority import apply_retirements
        await asyncio.to_thread(apply_retirements, store, authority)  # the service's maintenance pass
        return [{"source_id": sid} for sid in await asyncio.to_thread(authority.retired_sources)
                if store.is_retired(sid)]

    async def _seed(self, world: dict) -> None:
        """Every user of the world as an invited account whose (mailed) invitation was confirmed: active, with no
        session yet. Then the fleets, their roles, and the devices the users hold."""
        users = world.get("users", {})
        for name, user in users.items():
            addr = store.normalize_address(user["email"])
            now = self.identity.now()
            admin = user.get("role") == "instance_admin"

            def invite_and_redeem(c, addr=addr, display=user.get("display_name"), now=now, admin=admin):
                acct, token, _ = store.invite(c, addr, display, admin, now, printed=False)
                assert store.approve(c, token, self.identity.code_key, now)["outcome"] == "activated"
                return acct.account_id
            self.accounts[name] = await self.identity.write(invite_and_redeem)
        await self.identity.write(lambda c: self._seed_fleets(c, world, self.identity.now()))
        self.world = world
        await self.identity.write(self._seed_identities)
        await self.identity.write(lambda c: self._seed_messages(c, self.identity.now()))
        self._seed_directory(world)

    def address_book(self, user: str) -> tuple[dict[str, str], dict[str, str]]:
        """``(contacts, channels)`` the world's user can address, each id -> title: the contacts a device of their
        fleet holds and the channels of their fleet, under the ids the history uses."""
        who = self.world["users"][user]
        fleet_devices = {d for u in self.world["users"].values() if u.get("fleet") == who.get("fleet")
                         for d in u.get("devices", [])}
        contacts = {f"contact_{n}": e["display_name"] for n, e in self.world.get("contacts", {}).items()
                    if e.get("held_by") in fleet_devices}
        channels = {f"channel_{n}": e["name"] for n, e in self.world.get("channels", {}).items()
                    if who.get("fleet") in e.get("fleets", [])}
        return contacts, channels

    def _seed_directory(self, world: dict) -> None:
        """The send ports' directory (``send_world``): the ports do not read the core's own identities, and the core holds no
        contacts or channels."""
        directory, radio = self.sends.directory, world.get("radio", {})
        directory.native = radio.get("native_payload_bytes", directory.native)
        directory.framing = radio.get("framing_bytes", directory.framing)
        directory.scope = radio.get("scope_bytes", directory.scope)
        directory.separator = radio.get("label_separator_bytes", directory.separator)
        for user, u in world.get("users", {}).items():
            for name in u.get("identities", []):
                i = world.get("identities", {}).get(name, {})
                directory.identities[f"idn_{name}"] = (self.accounts[user], self.devices.get(i.get("device")),
                                                       i.get("can_send", True), i.get("sender_label", ""))
            contacts, channels = self.address_book(user)
            for kind, book in (("contact", contacts), ("channel", channels)):
                for target_id, title in book.items():
                    directory.targets[(self.accounts[user], kind, target_id)] = title

    def _seed_identities(self, c) -> None:
        """The world's identities, in the order the world lists each user's. A world gives a public key's prefix only:
        the rest of the key is made up from the identity's name."""
        for name, user in self.world.get("users", {}).items():
            for i in user.get("identities", []):
                desc = self.world["identities"][i]
                rest = hashlib.sha256(i.encode()).hexdigest()
                self.identities[i] = messaging_api.record_identity(
                    c, account_id=self.accounts[name], display_name=desc["display_name"],
                    public_key=(desc["public_key_prefix"] + rest)[:64], device_id=self.devices.get(desc.get("device")),
                    may_send=desc.get("send_authorization") != "receive_only")

    def _identity_user(self, identity: str) -> str:
        return next(n for n, u in self.world.get("users", {}).items() if identity in u.get("identities", []))

    def _record(self, c, identity: str, text: str, now: int, *, peer: str | None = None, channel: str | None = None,
                direction: str = "inbound", sender_label: str | None = None, source_path: str = "backend",
                packet_hash: str | None = None) -> tuple[str, str] | None:
        """One of the world's messages in the history of the identity's Companion: ``(conversation_id, message_id)``,
        or None when the Companion is not registered. The ids of contacts and channels are made up from
        the world's names."""
        device_id = self.devices.get(self.world.get("identities", {}).get(identity, {}).get("device"))
        if device_id is None:
            return None
        kind, name = ("contact", peer) if peer is not None else ("channel", channel)
        entry = self.world.get("contacts" if kind == "contact" else "channels", {}).get(name, {})
        message_id = messaging_api.record_message(
            c, device_id=device_id, identity_id=self.identities[identity], target_kind=kind, target_id=f"{kind}_{name}",
            title=entry.get("display_name" if kind == "contact" else "name", name), direction=direction,
            source_path=source_path, text=text, observed_at=now, sender_label=sender_label, packet_hash=packet_hash)
        if message_id is None:
            return None
        row = c.execute("SELECT conversation_id FROM messaging_messages WHERE message_id = ?", (message_id,)).fetchone()
        return row[0], message_id

    def _seed_messages(self, c, now: int) -> None:
        """The world's messages. A row the world gives a ``read`` flag has a status of its own, not the initial read
        mark's: its user counts as signed in before it was recorded, and the read ones are marked. A row without the
        flag is left to the initial mark."""
        messages = self.world.get("messages", [])
        for m in messages:
            if "read" in m:
                c.execute("INSERT OR IGNORE INTO identity_first_sign_ins (account_id, at) VALUES (?, ?)",
                          (self.accounts[self._identity_user(m["identity"])], now))
        marks = []
        for m in messages:
            made = self._record(c, m["identity"], m["text"], now, peer=m.get("peer"), channel=m.get("channel"),
                                direction=m.get("direction", "inbound"), sender_label=m.get("sender_label"),
                                source_path=m.get("source_path", "backend"), packet_hash=m.get("packet_hash"))
            if made is not None and m.get("read"):
                marks.append((self.accounts[self._identity_user(m["identity"])], *made))
        for account_id, conversation_id, message_id in marks:
            assert mhistory.mark_read(c, account_id, conversation_id, message_id)

    async def receive_channel(self, identity: str, channel: str, sender_label: str, text: str,
                              packet_hash: str | None = None) -> None:
        """A channel message arriving at the Backend for ``identity``'s Companion."""
        now = self.identity.now()
        await self.identity.write(lambda c: self._record(c, identity, text, now, channel=channel,
                                                         sender_label=sender_label, packet_hash=packet_hash))

    def _seed_fleets(self, c, world: dict, now: int) -> None:
        users = world.get("users", {})
        fleet_ids = {}
        for i, f in enumerate(world.get("fleets", [])):
            owners = [n for n, u in users.items() if f in u.get("owns", [])]
            if owners:
                first = self.accounts[owners[0]]
            else:  # a fleet the world gives no owner gets one outside the world, so the core's rule holds
                first = store.invite(c, f"fleet-owner-{i}@example.test", None, False, now, printed=False)[0].account_id
            fleet_ids[f] = dstore.create_fleet(c, f, first, now)
            for n in owners[1:]:
                dstore.grant_role(c, fleet_ids[f], self.accounts[n], "owner", now)
        for name, u in users.items():
            f = u.get("fleet")
            if f in fleet_ids and f not in u.get("owns", []):
                dstore.grant_role(c, fleet_ids[f], self.accounts[name], "member", now)
        for name, u in users.items():
            for d in u.get("devices", []):
                desc = world.get("devices", {}).get(d, {})
                role = desc.get("role", "companion")
                if role not in dstore.DEVICE_ROLES:  # a kind the operator's `device add` does not register
                    continue
                device_id = dstore.add_device(c, fleet_ids[u["fleet"]], role, desc.get("label", d), now)
                self.devices[d] = device_id
                if role == "companion":
                    dstore.assign(c, device_id, self.accounts[name], now)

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

    # ---- the reader-core runner actions (contracts/reader-core/v1/cases/worlds.json) ----

    async def issue_session(self, user: str) -> str:
        """A new live session for ``user``; answers its ``session_ref``."""
        account_id, now = self._account(user), self.identity.now()
        return await self.identity.write(lambda c: store.create_session(c, account_id, now).session_ref)

    async def user_id(self, user: str) -> str:
        return self._account(user)

    def _session_id(self, c, session_ref: str) -> str:
        row = c.execute("SELECT session_id FROM identity_sessions WHERE session_ref = ?", (session_ref,)).fetchone()
        if row is None:
            raise LookupError("no session has that session_ref")
        return row[0]

    async def end_session_ref(self, session_ref: str) -> None:
        now = self.identity.now()
        await self.identity.write(lambda c: store.end_session(c, self._session_id(c, session_ref), "revoked", now))

    async def expire_session(self, session_ref: str) -> None:
        now = self.identity.now()
        await self.identity.write(lambda c: c.execute(
            "UPDATE identity_sessions SET expires_at = ? WHERE session_id = ?",
            (now - 1, self._session_id(c, session_ref))))

    async def events_checkpoint(self) -> str:
        """The cursor of the newest event, as a stream caught up now would carry it."""
        return await self.identity.read(lambda c: mstore.cursor_of(mstore.newest(c)))

    async def age_out_events(self) -> None:
        """Every event cursor issued so far falls outside retention: two newer rows that no one is the audience of,
        then every row below the newest is pruned (the newest row is never pruned, so a cursor one below the oldest
        kept row would still be whole; the second row makes every issued cursor older than that)."""
        def age_out(c):
            for _ in range(2):
                c.execute("INSERT INTO messaging_events (kind, resource_id, audience_kind, audience_id, occurred_at) "
                          "VALUES ('authorization_changed', NULL, 'account', '', 0)")
            c.execute("DELETE FROM messaging_events WHERE seq < (SELECT max(seq) FROM messaging_events)")
        await self.identity.write(age_out)

    def _device(self, device: str) -> str:
        if device not in self.devices:
            raise KeyError(f"no device for world device {device}")
        return self.devices[device]

    async def reassign_device(self, device: str, to: str) -> None:
        """Unassign the device, then assign it to ``to``, in one transaction, as the device-management API will."""
        device_id, account_id, now = self._device(device), self._account(to), self.identity.now()

        def reassign(c):
            dstore.unassign(c, device_id, now)
            dstore.assign(c, device_id, account_id, now)
        await self.identity.write(reassign)

    async def device_status(self, device: str) -> None:
        device_id, now = self._device(device), self.identity.now()
        await self.identity.write(lambda c: devices_api.record_device_status(c, device_id, now))

    async def disable_account(self, user: str) -> None:
        """Disable the user's account, as the operator's ``disable`` does: its sessions end and its devices are
        unassigned by the system, in one transaction (the isolation suite, reader-backend/tests/test_core_isolation.py;
        no published case uses it)."""
        account_id, now = self._account(user), self.identity.now()
        await self.identity.write(lambda c: store.disable(c, account_id, now))

    async def core_degraded(self, degraded: bool) -> None:
        """The case README's ``core-degraded``, a core unable to answer anything: the session authority is down, and so
        is the endpoint-discovery service, whose catalogue and identity answers read no session (after the service
        token, as a real outage would be met)."""
        await self.session_authority(not degraded)
        self.discovery.down = degraded

    async def session_authority(self, up: bool) -> None:
        if up:
            self.identity._read = self._read
            return

        def down(fn: Any):
            raise CoreUnavailable("the session authority is down (interop test hook)")
        self.identity._read = down


def _unavailable(*_: Any) -> None:
    raise CoreUnavailable("the core is degraded (interop test hook)")


class _Degradable:
    """The endpoint-discovery service as the app is given it, answering nothing while ``down``: its catalogue and
    identity answers raise ``CoreUnavailable``, which the app answers 503 ``core_unavailable``. Everything else is the
    service's own."""

    def __init__(self, service) -> None:
        self._service, self.down = service, False

    def __getattr__(self, name: str) -> Any:
        if self.down and name in ("catalogue", "identity"):
            return _unavailable
        return getattr(self._service, name)


class _Switch:
    """The case's one listener over two apps of the same core and identity: without endpoint discovery, as a core with
    no ``[endpoints]`` (the world's start), and with it. The discovery routes take the service when the app is built,
    so the ``endpoint_discovery`` switch picks the app for each request (and sets the shared identity's ``ses-stale``
    check, which only a core with discovery has). The lifespan (the sweepers) is the first app's: the second app's
    would start them again over the same identity, and it has no start-up work of its own here (no broker)."""

    def __init__(self, off, on) -> None:
        self.off, self.on, self.discovery = off, on, False

    async def __call__(self, scope, receive, send) -> None:
        app = self.on if self.discovery and scope["type"] == "http" else self.off
        await app(scope, receive, send)


def _discovery(tmp: pathlib.Path):
    """The endpoint-discovery service of the core tests' made-up Deployment (discovery_world.Env: keys from
    labels, this instance ``inst-cloud``), set to what the reader-core discovery cases expect of it (their README):
    catalogue version 1; the endpoints ordered so that the first is this instance and the second another instance of
    the Deployment; and this instance serving the two hosts the identity cases probe, ``reader.example.test`` (the
    harness's origin) and ``other.example.test`` (its relay endpoint, renamed)."""
    from discovery_world import Env
    where = tmp / "endpoints"
    where.mkdir()
    env = Env(where)
    env.spec["version"] = 1
    eps = env.spec["endpoints"]
    for e in eps:
        if e["id"] == "relay":
            e["origin"] = "https://other.example.test"
    mine = [e for e in eps if e["instance_id"] == env.instance_id]
    env.spec["endpoints"] = mine[:1] + [e for e in eps if e["instance_id"] != env.instance_id] + mine[1:]
    return env.load()


def make_driver() -> CoreDriver:
    return CoreDriver()
