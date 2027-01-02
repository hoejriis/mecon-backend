"""The Reader's own event stream client against the facade over the public core (Issue #509): the core and the facade run
as the processes a deployment runs, on loopback, and the client is the Reader's code in Node (`reader_client/run.mjs`).

The events are device status changes, the only ones the core serves. They are written to the core's database by the
core's own function, as an operator command beside a serving core writes. The core tells a caller at most once of each
device in one read, so the events made while the client is away are of different devices.

Everything is made up and in a temporary directory. Needs Node 22; without it the tests skip, but fail in CI."""
import json
import os
import pathlib
import queue
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[2]
for p in (ROOT / "core" / "src", ROOT / "core" / "tests"):
    if str(p) not in sys.path:
        sys.path.append(str(p))

pytest.importorskip("interop_driver")
from helpers import free_port, write_toml  # noqa: E402
from identity_helpers import key_file, token_file  # noqa: E402
from mecon_core.config import load  # noqa: E402
from mecon_core.db import connect, transaction  # noqa: E402
from mecon_core.devices import api as devices_api  # noqa: E402
from mecon_core.devices import store as dstore  # noqa: E402
from mecon_core.identity import store as istore  # noqa: E402
from mecon_core.service import Core  # noqa: E402
from mecon_reader_backend.app import COOKIE, PREFIX  # noqa: E402

pytestmark = pytest.mark.interop
ORIGIN = "https://reader.example.test"
NODE = shutil.which("node")
if NODE and int(subprocess.run([NODE, "-p", "process.versions.node"], capture_output=True, text=True).stdout.split(".")[0]) < 22:
    NODE = None  # it cannot run TypeScript
WAIT_S = 40.0  # a bound, never a pause: the client's own backoff is at most a few seconds here


def test_node_is_there_in_ci():
    assert NODE or not os.environ.get("CI"), "the Reader client tests need Node 22 on the PATH"


def spawn(cmd, **env):
    path = os.pathsep.join(str(ROOT / d / "src") for d in ("core", "reader-backend"))
    return subprocess.Popen(cmd, env={**os.environ, "PYTHONPATH": path, "PYTHONDONTWRITEBYTECODE": "1", **env},
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)


def stop(proc):
    """Killed, not asked to stop: the harder case for the client, and nothing gets to finish or say goodbye."""
    if proc is not None:
        proc.kill()
        proc.wait()


class World:
    """One account that holds four companions, a core and a facade on fixed ports, and the Reader's client."""

    def __init__(self, tmp):
        self.core_port, self.port = free_port(), free_port()
        self.token, _ = token_file(tmp)
        self.toml = write_toml(tmp / "core.toml", str(tmp / "data"), port=self.core_port, extra=(
            f'[identity]\norigins = ["{ORIGIN}"]\npublic_base_url = "{ORIGIN}{PREFIX}"\n'
            f'token_file = "{self.token}"\nhmac_key_file = "{key_file(tmp)}"\n'))
        self.db = str(tmp / "data" / "core.sqlite3")
        self.core = self.facade = self.client = None
        self.seen, self.lines = [], queue.Queue()
        core = Core(load(self.toml)).open()  # the schema; closed again, so the process can take the lock
        core.close()
        self.write(self.seed)

    def seed(self, c, now):
        acct, token, _ = istore.invite(c, "alice@example.test", "Alice (synthetic)", False, now, printed=False)
        self.account = acct.account_id
        istore.approve(c, token, b"k" * 32, now)
        fleet = dstore.create_fleet(c, "north", self.account, now)
        self.devices = [dstore.add_device(c, fleet, "companion", f"Companion {n}", now) for n in range(4)]
        for d in self.devices:
            dstore.assign(c, d, self.account, now)
        session = istore.create_session(c, self.account, now)
        self.session_id, self.credential = session.session_id, session.credential

    def write(self, fn):
        conn = connect(self.db)
        try:
            with transaction(conn):
                return fn(conn, int(time.time()))
        finally:
            conn.close()

    def status(self, n):
        """A status change of companion `n`; the id its event will have."""
        return f"evc_{self.write(lambda c, now: devices_api.record_device_status(c, self.devices[n], now))}"

    def end_session(self):
        self.write(lambda c, now: istore.end_session(c, self.session_id, "revoked", now))

    def age_out(self):
        """Every cursor issued so far falls outside the retention, as after a week away."""
        def prune(c, now):
            for _ in range(2):
                c.execute("INSERT INTO messaging_events (kind, resource_id, audience_kind, audience_id, occurred_at) "
                          "VALUES ('authorization_changed', NULL, 'account', '', 0)")
            c.execute("DELETE FROM messaging_events WHERE seq < (SELECT max(seq) FROM messaging_events)")
        self.write(prune)

    def up(self, proc, port, path):
        end = time.monotonic() + WAIT_S
        while time.monotonic() < end:
            assert proc.poll() is None, f"the process ended with {proc.returncode}"
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=2):
                    return proc
            except urllib.error.HTTPError:
                return proc  # it answers
            except OSError:
                time.sleep(0.05)
        raise AssertionError(f"nothing answers on {path}")

    def start_core(self):
        self.core = self.up(spawn([sys.executable, "-m", "mecon_core", "--config", self.toml, "serve"]),
                            self.core_port, "/healthz")

    def start_facade(self):
        self.facade = self.up(spawn([sys.executable, "-m", "mecon_reader_backend", "--core-url",
                                     f"http://127.0.0.1:{self.core_port}", "--token-file", self.token,
                                     "--port", str(self.port), "--origin", ORIGIN]), self.port, PREFIX + "/session")

    def start_client(self, **env):
        self.client = spawn([NODE, "--experimental-strip-types", str(ROOT / "reader-backend/tests/reader_client/run.mjs"),
                             f"http://127.0.0.1:{self.port}", str(ROOT / "reader/src/api")],
                            SESSION_COOKIE=f"{COOKIE}={self.credential}", **env)

        def pump(out, lines):
            for line in out:
                lines.put(json.loads(line))
            lines.put(None)
        threading.Thread(target=pump, args=(self.client.stdout, self.lines), daemon=True).start()

    def until(self, want, count=1):
        """Read what the client says until `want` has been said `count` more times."""
        end, got = time.monotonic() + WAIT_S, 0
        while got < count:
            try:
                item = self.lines.get(timeout=max(0.01, end - time.monotonic()))
            except queue.Empty:
                raise AssertionError(f"no {want}; the client said {self.seen}") from None
            assert item is not None, f"the client ended before {want}; it said {self.seen}"
            self.seen.append(item)
            got += all(item.get(k) == v for k, v in want.items())

    def ended(self):
        """What is left to say when the client stops for good: its process ends by itself."""
        assert self.client.wait(WAIT_S) == 0
        while (item := self.lines.get(timeout=5)) is not None:
            self.seen.append(item)

    def events(self):
        return [i["id"] for i in self.seen if "event" in i]

    def opens(self):
        return [(i["open"], i["cursor"]) for i in self.seen if "open" in i]


@pytest.fixture
def w(tmp_path):
    if NODE is None:
        pytest.skip("no Node 22 on the PATH")
    world = World(tmp_path)
    world.start_core()
    world.start_facade()
    try:
        yield world
    finally:
        for proc in (world.client, world.facade, world.core):
            stop(proc)


def live(w, **env):
    """The client is live and has had one event, so it holds a cursor."""
    w.start_client(**env)
    w.until({"status": "live"})
    first = w.status(0)
    w.until({"event": "device_status"})
    assert w.events() == [first]
    return first


@pytest.mark.parametrize("which", ["core", "facade"])
def test_after_a_restart_every_event_made_meanwhile_arrives_once_and_in_order(w, which):
    first = live(w)
    stop(getattr(w, which))
    w.until({"status": "reconnecting"})
    missed = [w.status(n) for n in (3, 1, 2)]
    getattr(w, "start_" + which)()
    w.until({"id": missed[-1]})
    after = w.status(0)
    w.until({"id": after})
    assert w.events() == [first, *missed, after]
    assert {cursor for _, cursor in w.opens()[1:]} == {first}  # every attempt to resume named the last event it had
    assert not [i for i in w.seen if "resync" in i]


def test_an_expired_cursor_is_410_then_one_resync_and_a_live_stream(w):
    first = live(w)
    stop(w.facade)
    w.until({"status": "reconnecting"})
    w.age_out()
    w.start_facade()
    w.until({"open": 410})
    w.until({"status": "live"})
    after = w.status(1)
    w.until({"id": after})
    assert [i["resync"] for i in w.seen if "resync" in i] == ["cursor_expired"]
    assert w.events() == [first, after]
    assert w.opens()[-2:] == [(410, first), (200, None)]


@pytest.mark.parametrize("live_when_it_ends", [True, False])
def test_an_ended_session_stops_the_client_for_good(w, live_when_it_ends):
    """While the stream is open the server says so in it; otherwise the next attempt is a 401."""
    first = live(w)
    if live_when_it_ends:
        w.end_session()
    else:
        stop(w.facade)
        w.until({"status": "reconnecting"})
        w.end_session()
        w.start_facade()
    w.until({"signed_out": True})
    w.status(1)
    w.ended()
    assert w.seen[-1] == {"status": "stopped"} and w.events() == [first]
    assert [s for s, _ in w.opens() if s != "refused"] == ([200] if live_when_it_ends else [200, 401])


def test_a_client_that_sends_no_last_event_id_loses_the_events(w):
    """What the restart tests rest on: without the header the events made meanwhile never come."""
    first = live(w, DROP_CURSOR="1")
    stop(w.facade)
    w.until({"status": "reconnecting"})
    missed = [w.status(n) for n in (3, 1, 2)]
    w.start_facade()
    w.until({"status": "live"})
    after = w.status(0)
    w.until({"id": after})
    assert w.events() == [first, after] and not set(missed) & set(w.events())
