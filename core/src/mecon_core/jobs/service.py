"""The broker worker as the running core starts it (``[broker]`` in the config). Internal to the jobs module.

``BrokerService`` holds one ``broker.BrokerTransport`` with a link per configured broker, every one attached at once,
and a ``worker.BrokerWorker`` that runs a round every ``poll_s`` on its own thread. Every store and presence write
goes through the core's writer of the jobs module's file.

It is built only when ``[broker]`` is configured, and refuses (``ConfigError``) without ``Envelopes``: this core holds
no signing key custody for device requests, no verifier of device signatures and no device-id map yet, so a running
core has nothing to sign with and the worker does not start. The credential file is read once at build so that a
missing or open file refuses the start; the refusal names the config key, never the path or the value.
"""
from __future__ import annotations

import logging
import threading
from collections.abc import Callable

from ..config import BrokerConfig, BrokerUrl, ConfigError, read_secret_file
from .broker import BrokerTransport, Link
from .ports import Clock, Envelopes, wall_clock
from .worker import BrokerWorker, Write

LOG = logging.getLogger("mecon_core.jobs.service")
NO_ENVELOPES = ("[broker] is configured, but this core has no device-request signer, no verifier of device "
                "signatures and no map of device ids yet; the broker worker does not start without them (remove "
                "[broker] to start the core without it)")


def paho_link(url: BrokerUrl, cfg: BrokerConfig, transport: BrokerTransport) -> Link:
    from .mqtt import PahoLink  # paho is imported only when a broker is configured
    return PahoLink(url, cfg, transport)


class BrokerService:
    def __init__(self, cfg: BrokerConfig, write: Write, envelopes: Envelopes | None, *, clock: Clock = wall_clock,
                 link: Callable[[BrokerUrl, BrokerConfig, BrokerTransport], Link] = paho_link,
                 log: logging.Logger = LOG) -> None:
        if envelopes is None:
            raise ConfigError(NO_ENVELOPES)
        read_secret_file(cfg.credential_file, what="broker.credential_file")  # refuse now, not at the first connect
        self.cfg, self.write, self.envelopes, self.clock, self.log = cfg, write, envelopes, clock, log
        self.transport = BrokerTransport({}, envelopes.device_ids, envelopes.verifier, clock)
        self.transport.links = {u.name: link(u, cfg, self.transport) for u in cfg.brokers}
        self.worker: BrokerWorker | None = None
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self.worker = BrokerWorker(self.write, self.transport, signer=self.envelopes.signer, clock=self.clock)
        self.transport.refresh()
        for link in self.transport.links.values():
            link.start()
        self._thread = threading.Thread(target=self._loop, name="jobs-broker-worker", daemon=True)
        self._thread.start()
        self.log.info("broker worker started: %d broker(s)", len(self.transport.links))

    def _loop(self) -> None:
        while not self._stop.wait(self.cfg.poll_s):
            try:
                self.worker.step()  # type: ignore[union-attr]
            except Exception:  # noqa: BLE001 - a failed round is tried again at the next
                self.log.exception("broker worker round failed")

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(10)
        for link in self.transport.links.values():
            link.stop()
