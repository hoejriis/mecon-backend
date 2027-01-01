"""A fake APNs for the native push sender's tests: an HTTP/2 server over TLS on the loopback interface with a made-up
certificate, which records every request and answers as the test says; and a made-up provider key (never a real one)."""
from __future__ import annotations

import datetime
import ipaddress
import json
import os
import socket
import ssl
import threading
from dataclasses import dataclass

import h2.config
import h2.connection
import h2.events
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from mecon_core.config import NativePushConfig

KEY_ID = "SYNTHKEY01"
TEAM_ID = "SYNTHTEAM1"


def pem(key) -> bytes:
    return key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                             serialization.NoEncryption())


def secret(path, value: bytes) -> str:
    path.write_bytes(value)
    os.chmod(path, 0o600)
    return str(path)


def key_files(tmp_path, app_ids, key=None) -> tuple[NativePushConfig, ec.EllipticCurvePrivateKey]:
    """The three files of a generated provider key, and the config that names them."""
    key = key or ec.generate_private_key(ec.SECP256R1())
    return NativePushConfig(app_ids=tuple(app_ids), key_file=secret(tmp_path / "apns.p8", pem(key)),
                            key_id_file=secret(tmp_path / "apns-key-id", KEY_ID.encode() + b"\n"),
                            team_id_file=secret(tmp_path / "apns-team-id", TEAM_ID.encode() + b"\n")), key


@dataclass(frozen=True)
class Request:
    path: str
    headers: dict
    body: bytes

    @property
    def token(self) -> str:
        return self.path.removeprefix("/3/device/")


class FakeApns:
    """``answer(request)`` gives ``(status, body or None, headers)``; it runs on the server's thread, before the answer."""

    def __init__(self, tmp_path) -> None:
        key = ec.generate_private_key(ec.SECP256R1())
        serial = x509.random_serial_number()
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, f"fake-apns-{serial}")])  # two fakes, two issuers
        start = datetime.datetime(2020, 1, 1)
        cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
                .serial_number(serial).not_valid_before(start).not_valid_after(start + datetime.timedelta(days=36500))
                .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), False)
                .add_extension(x509.BasicConstraints(ca=True, path_length=None), True)
                .sign(key, hashes.SHA256()))
        path = tmp_path / "fake-apns.pem"
        path.write_bytes(pem(key) + cert.public_bytes(serialization.Encoding.PEM))
        self._tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self._tls.load_cert_chain(path)
        self._tls.set_alpn_protocols(["h2"])
        self.verify = ssl.create_default_context(cadata=cert.public_bytes(serialization.Encoding.PEM).decode())
        self.requests: list[Request] = []
        self.connections = 0
        self.answer = lambda request: (200, None, {})
        self._sock = socket.create_server(("127.0.0.1", 0))
        self.url = f"https://127.0.0.1:{self._sock.getsockname()[1]}"
        self._open: list[socket.socket] = []
        threading.Thread(target=self._accept, daemon=True).start()

    def close(self) -> None:
        for s in (self._sock, *self._open):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            s.close()

    def _accept(self) -> None:
        while True:
            try:
                raw, _ = self._sock.accept()
            except OSError:
                return
            self.connections += 1
            threading.Thread(target=self._serve, args=(raw,), daemon=True).start()

    def _serve(self, raw: socket.socket) -> None:
        try:
            s = self._tls.wrap_socket(raw, server_side=True)
            self._open.append(s)
            conn = h2.connection.H2Connection(h2.config.H2Configuration(client_side=False, header_encoding="utf-8"))
            conn.initiate_connection()
            s.sendall(conn.data_to_send())
            streams: dict[int, tuple[dict, bytearray]] = {}
            while data := s.recv(65535):
                for e in conn.receive_data(data):
                    if isinstance(e, h2.events.RequestReceived):
                        streams[e.stream_id] = (dict(e.headers), bytearray())
                    elif isinstance(e, h2.events.DataReceived):
                        streams[e.stream_id][1].extend(e.data)
                        conn.acknowledge_received_data(e.flow_controlled_length, e.stream_id)
                    elif isinstance(e, h2.events.StreamEnded):
                        headers, body = streams.pop(e.stream_id)
                        request = Request(headers[":path"], headers, bytes(body))
                        self.requests.append(request)
                        status, answer, extra = self.answer(request)
                        if status == 0:  # no answer: the connection is cut
                            s.close()
                            return
                        conn.send_headers(e.stream_id, [(":status", str(status)), *extra.items()], end_stream=not answer)
                        if answer:
                            conn.send_data(e.stream_id, json.dumps(answer).encode(), end_stream=True)
                s.sendall(conn.data_to_send())
        except (OSError, ValueError):
            return  # the client went away, or the test closed the server
