"""One broker session over paho-mqtt (MQTT 3.1.1), a ``broker.Link``. Internal to the jobs module.

A new paho client is made for every session and thrown away when it ends: paho keeps unacknowledged publishes inside
the client object and sends them again on its own reconnect, so a fresh object per session means nothing from a dead
session can go out again. paho's own reconnect is held off; the link reconnects after ``retry_s``.

The session: client id equal to the login (rule: a client id other than the login is refused), clean session, the
login's password read from ``credential_file`` at every connect (never kept, never logged; a refusal names the config
key only), TLS 1.2 or later with the certificate and host name verified for ``mqtts`` and ``wss``. No will: a Backend
publishes no status. paho's own logger is not enabled.
"""
from __future__ import annotations

import logging
import ssl
import threading

import paho.mqtt.client as mqtt

from ..config import BrokerConfig, BrokerUrl, ConfigError, read_secret_file
from .broker import BrokerTransport, LinkDown

LOG = logging.getLogger("mecon_core.jobs.mqtt")
RETRY_S = 5.0


def tls_context(ca_file: str | None) -> ssl.SSLContext:
    ctx = ssl.create_default_context(cafile=ca_file)
    ctx.check_hostname = True
    ctx.verify_mode = ssl.CERT_REQUIRED
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    return ctx


class PahoLink:
    def __init__(self, url: BrokerUrl, cfg: BrokerConfig, transport: BrokerTransport, *, retry_s: float = RETRY_S,
                 log: logging.Logger = LOG) -> None:
        self.url, self.cfg, self.transport, self.retry_s, self.log = url, cfg, transport, retry_s, log
        self.name = url.name
        self._client: mqtt.Client | None = None
        self._session = 0
        self._up = False
        self._stopped = False
        self._lock = threading.Lock()
        self._timer: threading.Timer | None = None

    def __repr__(self) -> str:
        return f"PahoLink({self.name})"

    # -- life ----------------------------------------------------------------------------------------------------------

    def start(self) -> None:
        self._stopped = False
        self._connect()

    def stop(self) -> None:
        with self._lock:
            self._stopped = True
            if self._timer is not None:
                self._timer.cancel()
        self._drop()

    def _retry(self) -> None:
        with self._lock:
            if self._stopped:
                return
            self._timer = threading.Timer(self.retry_s, self._connect)
            self._timer.daemon = True
            self._timer.start()

    def _drop(self) -> None:
        with self._lock:
            c, self._client = self._client, None
            self._session += 1  # the old client's callbacks no longer match
            was_up, self._up = self._up, False
        if c is not None:
            try:
                c.disconnect()
            except Exception:  # noqa: BLE001
                pass
            try:
                c.loop_stop()
            except AttributeError:  # paho's thread ended between loop_stop's check and its join: it is stopped (Issue #468)
                pass
        if was_up:
            self.transport.lost(self.name)

    def _connect(self) -> None:
        self._drop()
        if self._stopped:
            return
        try:
            password = read_secret_file(self.cfg.credential_file, what="broker.credential_file").decode("utf-8")
        except (ConfigError, UnicodeDecodeError) as e:
            self.log.error("broker %s: %s", self.name, e if isinstance(e, ConfigError) else
                           "broker.credential_file: not UTF-8", extra={"broker": self.name})
            self._retry()
            return
        c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=self.cfg.login, protocol=mqtt.MQTTv311,
                        clean_session=True, transport="websockets" if self.url.websocket else "tcp")
        c.reconnect_delay_set(min_delay=3600, max_delay=3600)  # the link reconnects, with a fresh client
        c.username_pw_set(self.cfg.login, password)
        del password
        if self.url.websocket:
            c.ws_set_options(path=self.url.path)
        if self.url.tls:
            c.tls_set_context(tls_context(self.cfg.ca_file))
        with self._lock:
            self._session += 1
            session = self._session
            self._client = c

        def on_connect(_c, _u, _flags, rc, _props):  # type: ignore[no-untyped-def]
            if session != self._session:
                return
            if rc.is_failure:
                self.log.warning("broker %s refused the session: %s", self.name, rc,
                                 extra={"broker": self.name, "reason": str(rc)})
                threading.Thread(target=self._fail, args=(session,), daemon=True).start()
                return
            with self._lock:
                self._up = True
            self.transport.connected(self.name)

        def on_connect_fail(_c, _u):  # type: ignore[no-untyped-def]
            if session == self._session:
                self.log.warning("broker %s: no connection", self.name, extra={"broker": self.name})
                threading.Thread(target=self._fail, args=(session,), daemon=True).start()

        def on_disconnect(_c, _u, _flags, _rc, _props):  # type: ignore[no-untyped-def]
            if session == self._session:
                threading.Thread(target=self._fail, args=(session,), daemon=True).start()

        def on_message(_c, _u, msg):  # type: ignore[no-untyped-def]
            if session == self._session:
                try:
                    self.transport.message(self.name, msg.topic, bytes(msg.payload), bool(msg.retain))
                except Exception:  # noqa: BLE001 - one bad message never stops the session
                    self.log.exception("broker %s: a message on %s could not be handled", self.name, msg.topic,
                                       extra={"broker": self.name, "topic": msg.topic})

        def on_publish(_c, _u, mid, _rc, _props):  # type: ignore[no-untyped-def]
            if session == self._session:
                try:
                    self.transport.published(self.name, mid)
                except Exception:  # noqa: BLE001
                    self.log.exception("broker %s: an acceptance could not be recorded", self.name,
                                       extra={"broker": self.name})

        c.on_connect, c.on_connect_fail, c.on_disconnect = on_connect, on_connect_fail, on_disconnect
        c.on_message, c.on_publish = on_message, on_publish
        try:
            c.connect_async(self.url.host, self.url.port, self.cfg.keepalive_s)
            c.loop_start()
        except (OSError, ValueError) as e:
            self.log.warning("broker %s: %s", self.name, type(e).__name__,
                             extra={"broker": self.name, "error": type(e).__name__})
            self._fail(session)

    def _fail(self, session: int) -> None:
        """The session ``session`` ended or never began: drop it (telling the transport if it was up), retry later."""
        if session != self._session:
            return
        self._drop()
        self.transport.failed(self.name)
        self._retry()

    # -- the Link ------------------------------------------------------------------------------------------------------

    def subscribe(self, topic: str, qos: int) -> None:
        c = self._client
        if c is not None:
            c.subscribe(topic, qos)

    def publish(self, topic: str, payload: bytes, qos: int, retain: bool) -> int:
        with self._lock:
            c, up = self._client, self._up
        if c is None or not up:
            raise LinkDown(self.name)
        info = c.publish(topic, payload, qos, retain)
        if info.rc != mqtt.MQTT_ERR_SUCCESS:
            raise LinkDown(self.name)
        return info.mid
