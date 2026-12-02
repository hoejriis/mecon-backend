"""The failback probe is a TLS handshake with full verification and no MQTT session.

A real TLS server (synthetic CA made with openssl) records every byte a client sends after the handshake;
a fake broker enforces the broker contract's rule that a client id other than the login is refused.
"""

import shutil
import socket
import ssl
import subprocess
import threading
from dataclasses import replace

import pytest

from conftest import make_cfg
from mecon_connector.paho_transport import PahoTransport

pytestmark = pytest.mark.skipif(shutil.which("openssl") is None, reason="needs openssl to make a synthetic CA")


def make_cert(d, name, san):
    key, crt = d / f"{name}.key", d / f"{name}.pem"
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(key), "-out", str(crt), "-days", "2",
         "-subj", f"/CN={name}", "-addext", f"subjectAltName={san}"],
        check=True, capture_output=True,
    )
    return key, crt


class TlsServer:
    """Accepts TLS, then records what the client sends until it closes. Optionally speaks MQTT's refusal rule."""

    def __init__(self, key, crt, tls=True):
        self.ctx = None
        if tls:
            self.ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            self.ctx.load_cert_chain(str(crt), str(key))
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self.received: list[bytes] = []
        self.handshakes = 0
        self.connections = 0
        self._t = threading.Thread(target=self._run, daemon=True)
        self._t.start()

    def _run(self):
        while True:
            try:
                c, _ = self.sock.accept()
            except OSError:
                return
            self.connections += 1
            try:
                c.settimeout(3)
                if self.ctx is not None:
                    c = self.ctx.wrap_socket(c, server_side=True)
                    self.handshakes += 1
                data = b""
                while True:
                    chunk = c.recv(4096)
                    if not chunk:
                        break
                    data += chunk
                self.received.append(data)
            except (OSError, ssl.SSLError):
                self.received.append(b"")
            finally:
                try:
                    c.close()
                except OSError:
                    pass

    def wait_closed(self, n):
        for _ in range(200):
            if len(self.received) >= n:
                return
            threading.Event().wait(0.02)

    def close(self):
        self.sock.close()


def broker(port, ca=None, host="127.0.0.1", tls=True):
    cfg = make_cfg(brokers=("better",))
    b = cfg.mqtt.brokers[0]
    return replace(b, host=host, port=port, tls=tls, ca_file=str(ca) if ca else None, insecure_allow_plain=not tls)


@pytest.fixture
def tp():
    return PahoTransport("cid", 30)


def test_probe_completes_the_handshake_and_sends_no_mqtt_packet(tmp_path, tp):
    key, crt = make_cert(tmp_path, "good", "IP:127.0.0.1")
    srv = TlsServer(key, crt)
    try:
        r = tp.probe(broker(srv.port, crt), 3.0)
        srv.wait_closed(1)
        assert r.ok and srv.handshakes == 1
        assert srv.received == [b""]  # not one byte after the handshake: no CONNECT
    finally:
        srv.close()


def test_a_certificate_that_does_not_chain_to_the_anchor_fails_the_probe(tmp_path, tp):
    key, crt = make_cert(tmp_path, "server", "IP:127.0.0.1")
    _, other = make_cert(tmp_path, "other", "IP:127.0.0.1")
    srv = TlsServer(key, crt)
    try:
        r = tp.probe(broker(srv.port, other), 3.0)
        assert (r.ok, r.kind) == (False, "tls")
        assert srv.handshakes == 0
    finally:
        srv.close()


def test_a_host_name_that_is_not_in_the_certificate_fails_the_probe(tmp_path, tp):
    key, crt = make_cert(tmp_path, "wrongname", "DNS:elsewhere.invalid")
    srv = TlsServer(key, crt)
    try:
        # the anchor is right (the certificate is its own anchor), only the name differs
        r = tp.probe(broker(srv.port, crt), 3.0)
        assert (r.ok, r.kind) == (False, "tls")
        control = make_cert(tmp_path, "rightname", "IP:127.0.0.1")
        srv2 = TlsServer(*control)
        try:
            assert tp.probe(broker(srv2.port, control[1]), 3.0).ok  # the same setup with the right name passes
        finally:
            srv2.close()
    finally:
        srv.close()


def test_a_server_that_closes_mid_handshake_is_a_network_failure_not_a_bad_certificate(tmp_path, tp):
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    s.listen(4)

    def slam():
        while True:
            try:
                c, _ = s.accept()
            except OSError:
                return
            c.recv(1)  # the ClientHello starts, then the broker goes away (a restart)
            c.close()

    threading.Thread(target=slam, daemon=True).start()
    try:
        r = tp.probe(broker(s.getsockname()[1]), 3.0)
        assert (r.ok, r.kind) == (False, "network")
    finally:
        s.close()


def test_a_server_that_answers_with_something_that_is_not_tls_is_a_network_failure(tmp_path, tp):
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    s.listen(4)

    def babble():
        while True:
            try:
                c, _ = s.accept()
            except OSError:
                return
            c.recv(4096)
            c.sendall(b"HTTP/1.1 400 Bad Request\r\n\r\n")  # a protocol error (ssl.SSLError), not a certificate
            c.close()

    threading.Thread(target=babble, daemon=True).start()
    try:
        r = tp.probe(broker(s.getsockname()[1]), 3.0)
        assert (r.ok, r.kind) == (False, "network")
    finally:
        s.close()


def test_unreachable_and_silent_brokers_fail_the_probe(tmp_path, tp):
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    assert tp.probe(broker(port), 1.0).kind == "network"
    silent = socket.socket()  # accepts at the kernel level, never answers the handshake
    silent.bind(("127.0.0.1", 0))
    silent.listen(1)
    try:
        r = tp.probe(broker(silent.getsockname()[1]), 0.3)
        assert (r.ok, r.kind) == (False, "timeout")
    finally:
        silent.close()


def test_a_plain_broker_gets_a_tcp_connect_and_no_bytes(tmp_path, tp):
    srv = TlsServer(None, None, tls=False)
    try:
        r = tp.probe(broker(srv.port, tls=False), 3.0)
        srv.wait_closed(1)
        assert r.ok and srv.received == [b""]
    finally:
        srv.close()


# ---- failback against a broker that refuses any client id but the login ------------------------------------

LOGIN = "mecon-ab12cd34"


class StrictMqttServer:
    """TLS plus the smallest MQTT 3.1.1 broker that enforces the broker contract's client id rule: a CONNECT whose
    client id is not the login is refused (CONNACK 2, identifier rejected). Records every CONNECT's client id."""

    def __init__(self, key, crt, port=0):
        self.ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.ctx.load_cert_chain(str(crt), str(key))
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", port))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self.client_ids: list[str] = []
        self.accepted = 0
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        while True:
            try:
                c, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._serve, args=(c,), daemon=True).start()

    @staticmethod
    def _read(c, n):
        buf = b""
        while len(buf) < n:
            d = c.recv(n - len(buf))
            if not d:
                raise OSError("closed")
            buf += d
        return buf

    def _serve(self, c):
        try:
            c.settimeout(30)
            c = self.ctx.wrap_socket(c, server_side=True)
            first = self._read(c, 1)
            mult, length = 1, 0
            while True:
                b = self._read(c, 1)[0]
                length += (b & 127) * mult
                mult *= 128
                if not b & 128:
                    break
            body = self._read(c, length)
            if first[0] >> 4 == 1:
                n = int.from_bytes(body[:2], "big")
                off = 2 + n + 1 + 1 + 2  # protocol name, level, flags, keepalive
                cl = int.from_bytes(body[off:off + 2], "big")
                cid = body[off + 2:off + 2 + cl].decode()
                self.client_ids.append(cid)
                ok = cid == LOGIN
                c.sendall(bytes([0x20, 2, 0, 0 if ok else 2]))
                if ok:
                    self.accepted += 1
                    while c.recv(4096):  # keep the session, ignore subscribes and publishes
                        pass
        except (OSError, ssl.SSLError):
            pass
        finally:
            try:
                c.close()
            except OSError:
                pass

    def close(self):
        self.sock.close()


def _until(pred, timeout):
    import time
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        time.sleep(0.05)
    return False


def test_failback_succeeds_against_brokers_that_refuse_any_client_id_but_the_login(tmp_path):
    """Real bridge, real PahoTransport, real TLS: both brokers follow the client id rule. The primary is dead at
    first, so the Connector sits on the backup; when it returns, the TLS-only probe passes and the Connector
    fails back. The old MQTT probe (client id `<id>-probe`) would be refused here and never fail back."""
    from mecon_connector.bridge import Bridge
    from mecon_connector.metrics import Metrics
    from fakes.fake_serial import FakeOpener

    key, crt = make_cert(tmp_path, "strict", "IP:127.0.0.1")
    pw = tmp_path / "pw"
    pw.write_text("secret\n")
    pw.chmod(0o600)
    backup = StrictMqttServer(key, crt)
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    dead = s.getsockname()[1]
    s.close()

    def entry(name, port):
        return {"name": name, "host": "127.0.0.1", "port": port, "tls": True, "ca_file": str(crt),
                "username": LOGIN, "password_file": str(pw)}

    cfg = make_cfg(mqtt={
        "client_id": None,
        "brokers": [entry("primary", dead), entry("backup", backup.port)],
        "keepalive_s": 5, "connect_timeout_s": 3.0,
        "backoff": {"base_s": 0.2, "max_s": 1.0, "jitter": 0.0, "stable_after_s": 5, "hold_down_s": 1.5},
    })
    metrics = Metrics()
    opener = FakeOpener(enrolment="provisioned")
    opener.plug()
    bridge = Bridge(cfg, PahoTransport(cfg.mqtt.client_id, cfg.mqtt.keepalive_s), opener, metrics)
    stop = threading.Event()
    t = threading.Thread(target=bridge.run, args=(stop,), daemon=True)
    t.start()
    primary = None
    try:
        assert _until(lambda: bridge.snapshot()["broker_name"] == "backup", 15)
        primary = StrictMqttServer(key, crt, port=dead)
        assert _until(lambda: bridge.snapshot()["broker_name"] == "primary", 20), "never failed back"
        assert primary.accepted == 1
        assert set(primary.client_ids + backup.client_ids) == {LOGIN}  # no `-probe`, no configured id
    finally:
        stop.set()
        t.join(10)
        backup.close()
        if primary:
            primary.close()
