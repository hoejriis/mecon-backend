"""The broker worker as the running core starts it (``[broker]`` in the config). Internal to the jobs module.

``BrokerService`` holds one ``broker.BrokerTransport`` with a link per configured broker, every one attached at once,
and a ``worker.BrokerWorker`` that runs a round every ``poll_s`` on its own thread. It holds one ``hold.HoldTransport``
too (``hold``), the second transport the core's ``/gateway/ws`` endpoint serves; the worker sends a request over
a device's armed hold and over the broker otherwise, and is the hold's sink, so a result that came by a hold reaches the
job store as one that came by a broker. Every store and presence write
goes through the core's writer of the jobs module's file.

It is built only when ``[broker]`` is configured, and refuses (``ConfigError``) without ``Envelopes``. A running core
builds them with ``device_envelopes`` from ``[signer]``: the ``DeviceSigner`` with the manager key read once from its
file (``signer.load_manager_key``: a regular file, not a link, owned by the running user, mode 600 or stricter), the
``DeviceVerifier`` and the ``DeviceTopicIds`` of the devices module. Without ``[signer]`` there is nothing to sign with
and the start is refused. The credential file is read once at build so that a missing or open file refuses the start;
every refusal names the config key, never the path or the value.
"""
from __future__ import annotations

import logging
import threading
from collections.abc import Callable

from ..config import BrokerConfig, BrokerUrl, ConfigError, SignerConfig, read_secret_file
from ..devices import api as devices_api
from .authority_delivery import AuthorityDelivery
from .broker import BrokerTransport, Link
from .hold import HoldTransport
from .device_ports import DeviceTopicIds, DeviceVerifier, Read
from .ports import Clock, Envelopes, wall_clock
from .signer import DeviceSigner, load_manager_key
from .worker import BrokerWorker, Write

LOG = logging.getLogger("mecon_core.jobs.service")
NO_ENVELOPES = ("[broker] is configured, but [signer] is not: this core has no manager key to sign device requests "
                "with, and the broker worker does not start without one (configure [signer], or remove [broker] to "
                "start the core without it)")


def device_envelopes(cfg: SignerConfig, read: Read, *, clock: Clock = wall_clock) -> Envelopes:
    """The running core's ``Envelopes``: requests signed with the manager key of ``[signer]`` for the node key each
    device proved at its enrolment, answers verified with that key, and the devices' own ids on the topics, each read
    now through ``read`` (a read connection to the core's file). Refuses (``ConfigError``) a key file that fails the
    custody checks."""
    key = load_manager_key(cfg.manager_key_file)

    def node_key(device: str) -> str | None:
        ident = read(lambda c: devices_api.device_identity(c, device))
        return ident["node_key"] if isinstance(ident, dict) else None

    signer = DeviceSigner(key, deployment_id=cfg.deployment_id,
                          authority_revision=cfg.authority_revision, node_key=node_key, clock=clock)
    return Envelopes(signer=signer, verifier=DeviceVerifier(read), device_ids=DeviceTopicIds(read))


def paho_link(url: BrokerUrl, cfg: BrokerConfig, transport: BrokerTransport) -> Link:
    from .mqtt import PahoLink  # paho is imported only when a broker is configured
    return PahoLink(url, cfg, transport)


class BrokerService:
    def __init__(self, cfg: BrokerConfig, write: Write, envelopes: Envelopes | None, *, clock: Clock = wall_clock,
                 link: Callable[[BrokerUrl, BrokerConfig, BrokerTransport], Link] = paho_link,
                 node_key: Callable[[str], str | None] | None = None,
                 authority: AuthorityDelivery | None = None,
                 log: logging.Logger = LOG) -> None:
        if envelopes is None:
            raise ConfigError(NO_ENVELOPES)
        read_secret_file(cfg.credential_file, what="broker.credential_file")  # refuse now, not at the first connect
        self.cfg, self.write, self.envelopes, self.clock, self.log = cfg, write, envelopes, clock, log
        self.authority = authority
        self.transport = BrokerTransport({}, envelopes.device_ids, envelopes.verifier, clock)
        self.transport.links = {u.name: link(u, cfg, self.transport) for u in cfg.brokers}
        # The hold transport (``/gateway/ws``) answers through the same worker, as its sink. Without a ``node_key``
        # source there is none.
        self.hold: HoldTransport | None = (None if node_key is None else
                                           HoldTransport(envelopes.verifier, clock, node_key, seen=self.transport.seen,
                                                         lock=self.transport.lock))
        self.worker: BrokerWorker | None = None
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self.worker = BrokerWorker(self.write, self.transport, signer=self.envelopes.signer, clock=self.clock,
                                   authority=self.authority, hold=self.hold)
        self.transport.refresh()
        for link in self.transport.links.values():
            link.start()
        self._thread = threading.Thread(target=self._loop, name="jobs-broker-worker", daemon=True)
        self._thread.start()
        self.log.info("broker worker started: %d broker(s)", len(self.transport.links),
                      extra={"brokers": len(self.transport.links)})

    def _loop(self) -> None:
        while not self._stop.wait(self.cfg.poll_s):
            try:
                self.worker.step()  # type: ignore[union-attr]
            except Exception:  # noqa: BLE001 - a failed round is tried again at the next
                self.log.exception("broker worker round failed", extra={"brokers": len(self.transport.links)})

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(10)
        for link in self.transport.links.values():
            link.stop()
