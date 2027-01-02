"""The isolation suite through the facade against the public core (Issue #12), over real HTTP and SSE.

The core runs on a loopback socket through its interop driver (core/tests/interop_driver.py), seeded with a two-fleet
world: alice (devices a and r) and carol (device c) are device users in north and south; dora and bram are members of
north who hold nothing; nora and sam own north and south and hold nothing; root is an Instance Admin in no fleet;
stella is in no fleet. The facade runs with its real HTTP adapters (`HttpSessionLookup`, `HttpReaderCore`) on its
own loopback socket, as in the interop harness (facade_interop.py), and every request and stream goes over it.

- `GET /devices`: each caller lists only the devices assigned to them; after a reassignment the former holder's next
  list and older cursor show nothing of the device.
- `GET /events`: a device's status reaches its assignee's stream only; a reassignment while both assignees' streams
  are open tells each of them once, within 2 s, and the former holder's stream and a reconnect with her old
  `Last-Event-ID` carry nothing of the device afterwards, while the new holder, reconnecting from a position below a
  status of the former holder's period, gets nothing of it; disabling an account with a stream open sends
  `session_revoked` and ends the stream, and the system unassigns its devices.

Every label is a random canary; no stream or answer for a caller may hold another caller's label or device id.
"""
import asyncio
import contextlib
import json
import pathlib
import secrets
import sys

import httpx
import pytest

CORE = pathlib.Path(__file__).resolve().parents[2] / "core"
for p in (CORE / "src", CORE / "tests"):
    if str(p) not in sys.path:
        sys.path.append(str(p))

from facade_interop import COOKIE_DOMAIN, SocketTransport  # noqa: E402
from mecon_reader_backend import FacadeConfig, create_app  # noqa: E402
from mecon_reader_backend.app import COOKIE, PREFIX  # noqa: E402
from mecon_reader_backend.http_core import HttpReaderCore  # noqa: E402
from mecon_reader_backend.http_lookup import HttpSessionLookup  # noqa: E402
from replay import BASE, SAME_ORIGIN  # noqa: E402
from stub_core import serve  # noqa: E402

interop_driver = pytest.importorskip("interop_driver")

CALLERS = ("root", "nora", "sam", "bram", "alice", "dora", "carol", "stella")
HOLDS = {"alice": {"a", "r"}, "carol": {"c"}}
HEADERS = {"Origin": SAME_ORIGIN, "Sec-Fetch-Site": "same-origin"}
# A quiet stream carries nothing but a heartbeat every 25 s, and httpx ends a read after 5 s by default: no read timeout.
STREAM_TIMEOUT = httpx.Timeout(10, read=None)
DELIVERY_S = 20  # how long a frame may take on a loaded runner; it arrives in well under a second on an idle one


def world() -> dict:
    users = {
        "alice": {"fleet": "north", "devices": ["a", "r"]}, "dora": {"fleet": "north"}, "bram": {"fleet": "north"},
        "nora": {"fleet": "north", "owns": ["north"]}, "carol": {"fleet": "south", "devices": ["c"]},
        "sam": {"fleet": "south", "owns": ["south"]}, "root": {"role": "instance_admin"}, "stella": {},
    }
    for name, u in users.items():
        u["email"] = f"{name}-{secrets.token_hex(4)}@example.test"
        u["display_name"] = f"cnryname{secrets.token_hex(8)}"
    devices = {k: {"role": "companion", "label": f"cnrylabel{secrets.token_hex(8)}"} for k in ("a", "r", "c")}
    return {"users": users, "fleets": ["north", "south"], "devices": devices}


class Stream:
    """One `GET /events` over the facade's socket, read on a task; its frames are kept as they arrive."""

    def __init__(self, client: httpx.AsyncClient, last_event_id: str | None = None):
        self.client, self.headers = client, dict(HEADERS)
        if last_event_id is not None:
            self.headers["Last-Event-ID"] = last_event_id
        self.raw = bytearray()
        self.frames: list[dict] = []  # {"id": ..., "data": envelope}
        self.status: int | None = None
        self.ended = asyncio.Event()
        self.caught_up = asyncio.Event()
        self.task: asyncio.Task | None = None

    async def open(self) -> "Stream":
        self.task = asyncio.create_task(self._read())
        await asyncio.wait_for(self.caught_up.wait(), 10)
        return self

    async def _read(self) -> None:
        try:
            async with self.client.stream("GET", PREFIX + "/events", headers=self.headers,
                                          timeout=STREAM_TIMEOUT) as r:
                self.status = r.status_code
                if r.status_code != 200:
                    self.caught_up.set()
                    return
                async for chunk in r.aiter_raw():
                    self.raw.extend(chunk)
                    while b"\n\n" in self.raw:
                        block, _, rest = bytes(self.raw).partition(b"\n\n")
                        self.raw[:] = rest
                        self._block(block.decode("utf-8"))
        finally:
            self.caught_up.set()
            self.ended.set()

    def _block(self, block: str) -> None:
        if block.startswith(": heartbeat"):
            self.caught_up.set()
            return
        frame = {"id": None, "data": None}
        for line in block.splitlines():
            if line.startswith("id: "):
                frame["id"] = line[4:]
            elif line.startswith("data: "):
                frame["data"] = json.loads(line[6:])
        self.frames.append(frame)

    def kinds(self, devices: dict[str, str]) -> list[tuple]:
        back = {v: k for k, v in devices.items()}
        return [(f["data"]["kind"], back.get(f["data"]["resource_id"], f["data"]["resource_id"]))
                for f in self.frames]

    async def wait_for(self, pred, timeout: float) -> bool:
        loop = asyncio.get_running_loop()
        end = loop.time() + timeout
        while loop.time() < end:
            if pred():
                return True
            await asyncio.sleep(0.05)
        return pred()

    async def close(self) -> None:
        if self.task is not None:
            self.task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self.task


class Rig:
    def __init__(self, driver, w: dict, url: str):
        self.driver, self.w, self.url = driver, w, url
        self.clients: dict[str, httpx.AsyncClient] = {}

    async def sign_in(self, who: str) -> httpx.AsyncClient:
        client = httpx.AsyncClient(transport=SocketTransport(self.url), base_url=BASE)
        client.cookies.set(COOKIE, await self.driver.sign_in(who), domain=COOKIE_DOMAIN, path="/")
        self.clients[who] = client
        return client

    async def devices(self, who: str, **params) -> dict:
        r = await self.clients[who].get(PREFIX + "/devices", params=params, headers=HEADERS)
        assert r.status_code == 200, (who, r.status_code, r.text)
        return r.json()

    def labels(self, page: dict) -> set[str]:
        back = {d["label"]: k for k, d in self.w["devices"].items()}
        return {back[d["label"]] for d in page["items"]}

    def foreign(self, who: str) -> set[str]:
        """The canaries ``who`` must never see: every other user's display name, and every device's label and id
        that ``who`` does not hold now."""
        mine = HOLDS.get(who, set())
        out = {u["display_name"] for n, u in self.w["users"].items() if n != who}
        for k, d in self.w["devices"].items():
            if k not in mine:
                out |= {d["label"], self.driver.devices[k]}
        return out

    async def close(self) -> None:
        for c in self.clients.values():
            await c.aclose()


@contextlib.asynccontextmanager
async def facade():
    driver = interop_driver.make_driver()
    w = world()
    async with driver.case("isolation", w) as ep:
        lookup = HttpSessionLookup(ep.lookup_url, str(ep.token_file), timeout_s=2.0)
        core = HttpReaderCore(ep.core_url, str(ep.token_file), timeout_s=5.0, events_margin_s=5.0)
        app = create_app(lookup, core, FacadeConfig(reader_origins=ep.reader_origins, lookup_timeout_s=2.5,
                                                    core_timeout_s=11.0))
        async with serve(app) as url:
            rig = Rig(driver, w, url)
            try:
                for who in CALLERS:
                    await rig.sign_in(who)
                yield rig
            finally:
                await rig.close()
                feed = app.state.sessions._feed_task
                if feed is not None:
                    feed.cancel()
                    with contextlib.suppress(asyncio.CancelledError, Exception):
                        await feed


def run(coro):
    asyncio.run(asyncio.wait_for(coro, 90))


@pytest.mark.interop
def test_rest_each_caller_lists_only_their_own_devices_and_a_reassignment_moves_them():
    async def go():
        async with facade() as rig:
            pages = {who: await rig.devices(who) for who in CALLERS}
            assert {who: rig.labels(p) for who, p in pages.items()} == \
                {who: HOLDS.get(who, set()) for who in CALLERS}
            for who, p in pages.items():
                assert not {c for c in rig.foreign(who) if c in json.dumps(p)}, who
            first = await rig.devices("alice", limit=1)
            old = first["next_cursor"]
            assert old is not None and len(first["items"]) == 1
            await rig.driver.reassign_device("r", "dora")
            HOLDS_AFTER = {"alice": {"a"}, "dora": {"r"}, "carol": {"c"}}
            for who in CALLERS:
                assert rig.labels(await rig.devices(who)) == HOLDS_AFTER.get(who, set()), who
            rest = rig.labels(await rig.devices("alice", cursor=old))
            assert "r" not in rest and rest <= {"a"}
    run(go())


@pytest.mark.interop
def test_sse_a_device_status_reaches_its_assignee_only():
    async def go():
        async with facade() as rig:
            streams = {who: await Stream(rig.clients[who]).open() for who in CALLERS}
            try:
                await rig.driver.device_status("a")
                await rig.driver.device_status("c")
                assert await streams["alice"].wait_for(lambda: streams["alice"].frames, DELIVERY_S)
                assert await streams["carol"].wait_for(lambda: streams["carol"].frames, DELIVERY_S)
                await asyncio.sleep(1.0)  # time for a stray frame to reach anyone else
                assert not [who for who, s in streams.items() if s.ended.is_set()]  # an ended stream proves nothing
                got = {who: s.kinds(rig.driver.devices) for who, s in streams.items()}
                assert got == {**{who: [] for who in CALLERS}, "alice": [("device_status", "a")],
                               "carol": [("device_status", "c")]}
                for who, s in streams.items():
                    text = json.dumps(s.frames)
                    assert not {c for c in rig.foreign(who) if c in text}, who
            finally:
                for s in streams.values():
                    await s.close()
    run(go())


@pytest.mark.interop
def test_sse_a_reassignment_with_both_streams_open_and_a_reconnect_with_an_old_last_event_id():
    async def go():
        async with facade() as rig:
            devs = rig.driver.devices
            alice, dora = await Stream(rig.clients["alice"]).open(), await Stream(rig.clients["dora"]).open()
            others = {who: await Stream(rig.clients[who]).open() for who in ("bram", "nora", "root", "carol")}
            try:
                await rig.driver.device_status("r")  # while alice holds it
                assert await alice.wait_for(lambda: alice.kinds(devs) == [("device_status", "r")], DELIVERY_S)
                old_id = alice.frames[-1]["id"]
                started = asyncio.get_running_loop().time()
                await rig.driver.reassign_device("r", "dora")
                told = ("authorization_changed", None)
                assert await alice.wait_for(lambda: told in alice.kinds(devs), 2), alice.frames
                assert await dora.wait_for(lambda: told in dora.kinds(devs), 2), dora.frames
                assert asyncio.get_running_loop().time() - started < 2.5
                # dora, reconnecting from a position below alice's status, gets the change and nothing of alice's
                # period: a status reaches only an account that held the device when it was recorded.
                below = f"evc_{int(old_id[4:]) - 1}"
                early = await Stream(rig.clients["dora"], last_event_id=below).open()
                await early.close()
                assert early.status == 200 and early.kinds(devs) == [told], early.frames
                await rig.driver.device_status("r")  # now dora's
                assert await dora.wait_for(lambda: ("device_status", "r") in dora.kinds(devs), DELIVERY_S)
                await asyncio.sleep(1.0)
                assert alice.kinds(devs) == [("device_status", "r"), told]
                assert dora.kinds(devs) == [told, ("device_status", "r")]
                for who, s in others.items():
                    assert not s.ended.is_set() and s.kinds(devs) == [], who
            finally:
                for s in (alice, dora, *others.values()):
                    await s.close()
            # A reconnect from alice's last id of before the move replays the change and nothing of the device.
            again = await Stream(rig.clients["alice"], last_event_id=old_id).open()
            await again.close()
            assert again.status == 200 and again.kinds(devs) == [told]
            # The same position for dora replays what is hers now: the change and the device's newest status.
            hers = await Stream(rig.clients["dora"], last_event_id=old_id).open()
            await hers.close()
            assert hers.kinds(devs) == [told, ("device_status", "r")]
    run(go())


@pytest.mark.interop
def test_sse_disabling_an_account_with_a_stream_open_revokes_it_and_the_system_unassigns_its_devices():
    async def go():
        async with facade() as rig:
            alice = await Stream(rig.clients["alice"]).open()
            dora = await Stream(rig.clients["dora"]).open()
            try:
                await rig.driver.disable_account("alice")
                assert await alice.wait_for(lambda: alice.ended.is_set(), 10), alice.frames
                assert [f["data"]["kind"] for f in alice.frames][-1:] == ["session_revoked"]
                assert alice.frames[-1]["data"]["resource_id"] is None and alice.frames[-1]["id"] is None
                await rig.driver.device_status("a")
                await asyncio.sleep(1.0)
                assert not dora.ended.is_set() and dora.kinds(rig.driver.devices) == []
            finally:
                await alice.close()
                await dora.close()
            r = await rig.clients["alice"].get(PREFIX + "/devices", headers=HEADERS)
            assert r.status_code == 401
            account = rig.driver.accounts["alice"]
            rows = await rig.driver.identity.read(lambda c: c.execute(
                "SELECT actor, device_id FROM devices_audit WHERE action = 'device_unassigned' AND account_id = ?",
                (account,)).fetchall())
            assert sorted(rows) == sorted(("system", rig.driver.devices[k]) for k in ("a", "r"))
            for who in CALLERS:
                if who != "alice":
                    assert rig.labels(await rig.devices(who)) == HOLDS.get(who, set()) - {"a", "r"}, who
    run(go())
