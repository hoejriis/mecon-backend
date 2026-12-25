"""An in-process world for the jobs module's broker transport: fake brokers with the broker contract's ACL, retained
and will semantics (a Python port of the parts of contracts/broker-reference.mjs the transport touches), fake links
that join the transport to them, fake devices, and test-only envelopes.

Nothing here opens a socket or sleeps: the brokers deliver synchronously and the clock moves only when a test moves it.
Every id, login and credential is made up.

``TestOnlyEnvelopes`` is a stand-in for the device-request signing key custody the core does not have yet: an HMAC
over the request with a made-up key, and the device's answers opened the same way. It is never used outside tests.
"""
from __future__ import annotations

import hashlib
import hmac
import json

from devices_helpers import T0, account, device, fleet, migrated
from mecon_core.db import transaction
from mecon_core.jobs.broker import BrokerTransport, LinkDown
from mecon_core.jobs.signer import SignerRefused, sensitive
from mecon_core.jobs.worker import BrokerWorker

TEST_KEY = b"made-up-test-key-not-a-secret"
BACKEND_LOGIN = "backend-test"
BACKEND_CREDENTIAL = "made-up-broker-credential-7f3a"


def canon(v: object) -> str:
    return json.dumps(v, sort_keys=True, separators=(",", ":"))


def topic_matches(f: str, t: str) -> bool:
    fl, tl = f.split("/"), t.split("/")
    if tl[0].startswith("$") and fl[0] in ("+", "#"):
        return False
    for i, part in enumerate(fl):
        if part == "#":
            return True
        if i >= len(tl) or (part != "+" and part != tl[i]):
            return False
    return len(fl) == len(tl)


def acl_covers(acl: str, req: str) -> bool:
    a, r = acl.split("/"), req.split("/")
    for i, part in enumerate(a):
        if part == "#":
            return True
        if i >= len(r) or r[i] == "#":
            return False
        if part != "+" and r[i] != part:
            return False
    return len(a) == len(r)


class FakeBroker:
    """One broker: logins with the role ACLs of contracts/broker/v1, retained messages, wills, and a log of every
    publish with its QoS and retain flag."""

    def __init__(self, name: str) -> None:
        self.name = name
        self.logins: dict[str, dict] = {}
        self.conns: dict[str, dict] = {}
        self.retained: dict[str, bytes] = {}
        self.log: list[dict] = []

    def add_login(self, username: str, credential: str, role: str, device_ids: list[str]) -> None:
        self.logins[username] = {"credential": credential, "role": role, "device_ids": device_ids}

    @staticmethod
    def acl(role: str, ids: list[str]) -> dict:
        if role == "device":
            root = f"mecon/{ids[0]}"
            return {"publish": [f"{root}/resp", f"{root}/status", f"{root}/probe", f"{root}/ev/+"],
                    "subscribe": [f"{root}/req", f"{root}/probe"]}
        return {"publish": [f"mecon/{d}/req" for d in ids],
                "subscribe": [f"mecon/{d}/{k}" for d in ids for k in ("resp", "status", "ev/+")]}

    def connect(self, client: str, username: str, credential: str, listener, will: dict | None = None) -> bool:
        login = self.logins.get(username)
        if login is None or login["credential"] != credential or client != username:
            return False
        if client in self.conns:
            self.drop(client, clean=False)
        self.conns[client] = {"acl": self.acl(login["role"], login["device_ids"]), "subs": [], "listener": listener,
                              "will": will}
        return True

    def drop(self, client: str, clean: bool) -> None:
        c = self.conns.pop(client, None)
        if c is not None and not clean and c["will"] is not None:
            self.deliver(c["will"]["topic"], c["will"]["payload"], True)

    def subscribe(self, client: str, filt: str) -> bool:
        c = self.conns.get(client)
        if c is None or not any(acl_covers(p, filt) for p in c["acl"]["subscribe"]):
            return False
        c["subs"].append(filt)
        for topic, payload in list(self.retained.items()):
            if topic_matches(filt, topic):
                c["listener"](topic, payload, True)
        return True

    def publish(self, client: str, topic: str, payload: bytes, qos: int = 0, retain: bool = False) -> bool:
        c = self.conns.get(client)
        if c is None:
            return False
        self.log.append({"client": client, "topic": topic, "payload": payload, "qos": qos, "retain": retain})
        if any(topic_matches(p, topic) for p in c["acl"]["publish"]):
            self.deliver(topic, payload, retain)
        return True  # a denied publish is acknowledged and delivered to nobody

    def deliver(self, topic: str, payload: bytes, retain: bool) -> None:
        if retain:
            self.retained[topic] = payload
        for c in list(self.conns.values()):
            if any(topic_matches(f, topic) for f in c["subs"]):
                c["listener"](topic, payload, False)

    def publishes(self, topic_end: str = "/req") -> list[dict]:
        return [m for m in self.log if m["topic"].endswith(topic_end)]


class FakeLink:
    """A ``broker.Link`` onto a ``FakeBroker``. A publish is taken by the broker at once, but its acceptance reaches
    the transport only at ``accept()`` (as paho's callback would, later, on its own thread)."""

    def __init__(self, broker: FakeBroker, transport: BrokerTransport, credential: str = BACKEND_CREDENTIAL) -> None:
        self.broker, self.transport, self.credential = broker, transport, credential
        self.name = broker.name
        self.up = False
        self.mid = 0
        self.pending: list[int] = []
        self.subscriptions: list[tuple[str, int]] = []
        self.refused_subscriptions: list[str] = []

    def start(self) -> None:
        ok = self.broker.connect(BACKEND_LOGIN, BACKEND_LOGIN, self.credential,
                                 lambda t, p, r: self.transport.message(self.name, t, p, r))
        self.up = ok
        if ok:
            self.transport.connected(self.name)

    def stop(self) -> None:
        if self.up:
            self.broker.drop(BACKEND_LOGIN, clean=True)
            self.lose()

    def lose(self) -> None:
        """The session drops before the broker took anything pending."""
        self.broker.conns.pop(BACKEND_LOGIN, None)
        self.up = False
        self.pending.clear()
        self.transport.lost(self.name)

    def subscribe(self, topic: str, qos: int) -> None:
        self.subscriptions.append((topic, qos))
        if not self.broker.subscribe(BACKEND_LOGIN, topic):
            self.refused_subscriptions.append(topic)

    def publish(self, topic: str, payload: bytes, qos: int, retain: bool) -> int:
        if not self.up:
            raise LinkDown(self.name)
        self.mid += 1
        self.broker.publish(BACKEND_LOGIN, topic, payload, qos, retain)
        self.pending.append(self.mid)
        return self.mid

    def accept(self) -> None:
        pending, self.pending = self.pending, []
        for mid in pending:
            self.transport.published(self.name, mid)


class FakeDevice:
    """A device (or a Connector bridging one) holding one broker session at a time."""

    def __init__(self, core_id: str, topic_id: str, brokers: dict[str, FakeBroker], connector: bool = False) -> None:
        self.core_id, self.topic_id, self.brokers, self.connector = core_id, topic_id, brokers, connector
        self.login = f"mecon-{topic_id[:8]}"
        self.on: str | None = None
        self.requests: list[bytes] = []
        for b in brokers.values():
            b.add_login(self.login, f"cred-{self.login}", "device", [topic_id])

    @property
    def root(self) -> str:
        return f"mecon/{self.topic_id}"

    def connect(self, broker: str, *, announce: bool = True) -> None:
        if self.on is not None and self.on != broker:
            self.disconnect()
        b = self.brokers[broker]
        will = {"topic": f"{self.root}/status", "payload": b'{"online":false}'}
        assert b.connect(self.login, self.login, f"cred-{self.login}",
                         lambda t, p, r: self.requests.append(p) if t.endswith("/req") and self.on == broker else None,
                         will)
        self.on = broker
        b.subscribe(self.login, f"{self.root}/req")
        if announce:
            self.status()

    def status(self, online: bool = True) -> None:
        body = {"online": online}
        if online and not self.connector:
            body.update({"profile": 1, "tls": "verified"})
        self.brokers[self.on].publish(self.login, f"{self.root}/status", json.dumps(body).encode(), retain=True)

    def disconnect(self) -> None:
        """A deliberate close: a plain DISCONNECT, no will; its retained online stays on the old broker."""
        self.brokers[self.on].drop(self.login, clean=True)
        self.on = None

    def vanish(self, broker_expires: bool = True) -> None:
        """The link is lost; the broker publishes the will when it notices."""
        b, self.on = self.on, None
        if broker_expires:
            self.brokers[b].drop(self.login, clean=False)

    def send(self, kind: str, payload: bytes) -> None:
        self.brokers[self.on].publish(self.login, f"{self.root}/{kind}", payload, qos=1)


class TestOnlyEnvelopes:
    """Test stand-in for the signing key custody the core does not have: a request is a JSON text with an HMAC over
    it under a made-up key; a device's answer is opened only when its HMAC verifies for that device."""
    __test__ = False

    def __init__(self) -> None:
        self.ids: dict[str, str] = {}
        self.signed: list[str] = []
        self.channel_nonce = None  # the signer's nonce source, when a test wires a hold
        self.sensitive_ops: set[str] = set()  # ops a test makes sensitive (the catalogue's own are not)

    # Signer
    def sign(self, device: str, request_id: str, job_number: int | None, command: dict) -> str:
        assert request_id not in self.signed, "a request was signed twice"
        body = {"device": device, "id": request_id, "job_number": job_number, "command": command}
        if sensitive(command.get("op", ""), command.get("args", {})) or command.get("op") in self.sensitive_ops:
            # as the real signer: a sensitive operation carries the link's nonce or is refused (nothing signed)
            nonce = None if self.channel_nonce is None else self.channel_nonce(device)
            if not isinstance(nonce, str) or not nonce:
                raise SignerRefused("no_channel_nonce", device)
            body["channel_nonce"] = nonce
        self.signed.append(request_id)
        return canon({**body, "tsig": hmac.new(TEST_KEY, canon(body).encode(), hashlib.sha256).hexdigest()})

    @staticmethod
    def nonce_of(wire: str) -> str | None:
        try:
            nonce = json.loads(wire).get("channel_nonce")
        except (ValueError, AttributeError):
            return None
        return nonce if isinstance(nonce, str) and nonce else None

    # Verifier
    def open(self, device: str, payload: bytes, stream: str | None = None) -> dict | None:
        try:
            env = json.loads(payload)
            result, tsig = env["result"], env["tsig"]
        except (ValueError, KeyError, TypeError):
            return None
        # an event's HMAC covers its stream name, as the firmware's event signature does
        tag = device if stream is None else device + "\x00" + stream
        want = hmac.new(TEST_KEY, (tag + canon(result)).encode(), hashlib.sha256).hexdigest()
        if not isinstance(tsig, str) or not hmac.compare_digest(tsig, want):
            return None
        if stream is not None and result.get("stream", stream) != stream:
            return None
        return {**result, "signed_by": device} if stream is None else {**result, "stream": stream, "signed_by": device}

    # DeviceIds
    def topic_ids(self) -> dict[str, str]:
        return dict(self.ids)

    @staticmethod
    def answer(device: str, result: dict, *, key: bytes = TEST_KEY) -> bytes:
        """The envelope a device would publish on ``resp``."""
        tsig = hmac.new(key, (device + canon(result)).encode(), hashlib.sha256).hexdigest()
        return canon({"result": result, "tsig": tsig}).encode()

    @staticmethod
    def event(device: str, stream: str, result: dict, *, key: bytes = TEST_KEY) -> bytes:
        """The envelope a device would publish on ``ev/<stream>`` or a hold would forward as ``iface_event``."""
        tsig = hmac.new(key, (device + "\x00" + stream + canon(result)).encode(), hashlib.sha256).hexdigest()
        return canon({"result": result, "tsig": tsig}).encode()


class Clock:
    def __init__(self, t: int) -> None:
        self.t = t

    def __call__(self) -> int:
        return self.t


REBOOT = {"op": "device.reboot", "args": {}}


class World:
    """Two brokers (``cloud`` and ``proxy``), one fleet, a Companion ``dev`` and a Repeater ``rpt``, each with its own
    id on the topics, a Backend login on both brokers, the transport and the worker on one SQLite core."""

    def __init__(self, path: str, *, brokers: tuple[str, ...] = ("cloud", "proxy")) -> None:
        self.conn = migrated(path)
        c = self.conn
        with transaction(c):
            self.owner = account(c, "owner")
        self.fleet = fleet(c, self.owner, "north")
        self.dev = device(c, self.fleet, "companion", "handheld")
        self.rpt = device(c, self.fleet, "repeater", "mast")
        self.clock = Clock(T0)
        self.env = TestOnlyEnvelopes()
        self.env.ids = {self.dev: "00112233445566778899aabbccddeeff", self.rpt: "0123456789abcdef0123456789abcdef"}
        self.brokers = {n: FakeBroker(n) for n in brokers}
        for b in self.brokers.values():
            b.add_login(BACKEND_LOGIN, BACKEND_CREDENTIAL, "backend", list(self.env.ids.values()))
        self.transport = BrokerTransport({}, self.env, self.env, self.clock)
        self.links = {n: FakeLink(b, self.transport) for n, b in self.brokers.items()}
        self.transport.links = self.links
        self.worker = BrokerWorker(self.write, self.transport, signer=self.env, clock=self.clock)
        self.store = self.worker.store
        self.devices = {d: FakeDevice(d, t, self.brokers) for d, t in self.env.ids.items()}
        self.transport.refresh()

    def write(self, fn):
        with transaction(self.conn):
            return fn(self.conn)

    def attach(self, *names: str) -> None:
        for n in names or tuple(self.links):
            self.links[n].start()

    def later(self, s: int) -> None:
        self.clock.t += s

    def job(self, command: dict = REBOOT, dev: str | None = None) -> str:
        a = self.store.create(self.owner, {"device": dev or self.dev, "command": command})
        assert a.response["outcome"] == "created", a.response
        return a.response["job_id"]

    def view(self, job_id: str) -> dict:
        return self.store.read(self.owner, job_id).job

    def reqs(self, broker: str | None = None) -> list[dict]:
        names = [broker] if broker else list(self.brokers)
        return [m for n in names for m in self.brokers[n].publishes("/req")]

    def result(self, job_id: str, **kw) -> dict:
        """A device result naming the job's current attempt."""
        a = self.view(job_id)["attempts"][-1]
        return {"request_id": a["request_id"], "job_number": a["job_number"], **kw}
