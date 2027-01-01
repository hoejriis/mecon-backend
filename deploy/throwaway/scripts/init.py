"""Makes everything the throwaway stack (README.md) keeps secret or signs with, fresh for each stack: a CA and two
certificates, the broker's logins and rights, the core's keys and Deployment, every config file and the simulated
device's key. Runs once, before anything else, in the core's image; a second run changes nothing.

    python init.py [--root /stack] [--data /data] [--origin https://localhost:8443] [--chown]

Each service gets a directory of its own under ``--root`` (``core``, ``facade``, ``coverage``, ``broker``, ``reader``,
``device``), on a volume of its own, so it holds only its own secrets. The CA's private key is never written down.

The core runs without ``[broker_admin]``: the device's broker login is made here, because a serving core has no source
for a device's password yet and refuses to start with that table and enrolment both on.
"""
from __future__ import annotations

import argparse
import base64
import contextlib
import datetime
import hashlib
import io
import ipaddress
import json
import os
import secrets
import sys
import tempfile

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

import device
from mecon_core import cli

APP_UID, BROKER_UID = 10001, 1883
BACKEND_LOGIN = "backend-throwaway"
DAYS = 30


def write(path: str, text: str) -> str:
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as f:
        f.write(text)
    return path


class Authority:
    """A CA whose key lives only in this process."""

    def __init__(self) -> None:
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "MECON throwaway stack")])
        usage = x509.KeyUsage(digital_signature=False, content_commitment=False, key_encipherment=False,
                              data_encipherment=False, key_agreement=False, key_cert_sign=True, crl_sign=True,
                              encipher_only=False, decipher_only=False)
        self.cert = (self._new(self.name, self.key).add_extension(x509.BasicConstraints(ca=True, path_length=0), True)
                     .add_extension(usage, True).sign(self.key, hashes.SHA256()))

    def _new(self, subject: x509.Name, key) -> x509.CertificateBuilder:
        now = datetime.datetime.now(datetime.timezone.utc)
        return (x509.CertificateBuilder().subject_name(subject).issuer_name(self.name).public_key(key.public_key())
                .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(minutes=5))
                .not_valid_after(now + datetime.timedelta(days=DAYS))
                .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), False)
                .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(self.key.public_key()), False))

    def issue(self, *names: str) -> tuple[str, str]:
        """(certificate, key) as PEM for the host names and addresses."""
        key = ec.generate_private_key(ec.SECP256R1())
        alt: list[x509.GeneralName] = []
        for n in names:
            try:
                alt.append(x509.IPAddress(ipaddress.ip_address(n)))
            except ValueError:
                alt.append(x509.DNSName(n))
        cert = (self._new(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, names[0])]), key)
                .add_extension(x509.SubjectAlternativeName(alt), False)
                .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), False)
                .sign(self.key, hashes.SHA256()))
        return (cert.public_bytes(serialization.Encoding.PEM).decode(),
                key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                  serialization.NoEncryption()).decode())

    @property
    def pem(self) -> str:
        return self.cert.public_bytes(serialization.Encoding.PEM).decode()

    @property
    def der_b64(self) -> str:
        return base64.b64encode(self.cert.public_bytes(serialization.Encoding.DER)).decode()


def password_line(login: str, password: str) -> str:
    """One line of mosquitto's password file (PBKDF2-SHA512)."""
    salt, rounds = os.urandom(12), 1000
    h = hashlib.pbkdf2_hmac("sha512", password.encode(), salt, rounds)
    return f"{login}:$7${rounds}${base64.b64encode(salt).decode()}${base64.b64encode(h).decode()}\n"


def core_command(*args: str) -> str:
    """A core command's stdout; its failure ends the set-up."""
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        status = cli.main(list(args))
    if status != 0:
        raise SystemExit(f"init: mecon-core {args[2]} failed")
    return out.getvalue()


def make(root: str, data: str, origin: str, *, broker_host: str = "broker", broker_port: int = 8883,
         core_host: str = "0.0.0.0", core_port: int = 8080) -> None:
    dirs = {n: os.path.join(root, n) for n in ("core", "facade", "coverage", "broker", "reader", "device")}
    for d in dirs.values():
        os.makedirs(d, mode=0o700, exist_ok=True)
    ca = Authority()
    core = dirs["core"]
    for name in ("core", "reader"):
        write(os.path.join(dirs[name], "ca.pem"), ca.pem)

    # the simulated device and the broker: two logins, each with the rights of its role (contracts/broker/v1)
    identity, backend_password = device.new_identity(), secrets.token_urlsafe(32)
    dev = device.Device(identity)
    write(os.path.join(dirs["device"], "identity.json"), json.dumps(identity))
    cert, key = ca.issue(broker_host)
    b = dirs["broker"]
    write(os.path.join(b, "cert.pem"), cert)
    write(os.path.join(b, "key.pem"), key)
    write(os.path.join(b, "passwords"), password_line(BACKEND_LOGIN, backend_password)
          + password_line(dev.login, dev.password))
    write(os.path.join(b, "acl"), "\n".join([
        f"user {BACKEND_LOGIN}", f"topic write {dev.root}/req",
        *(f"topic read {dev.root}/{t}" for t in ("resp", "status", "ev/+")), "",
        f"user {dev.login}", f"topic read {dev.root}/req", f"topic readwrite {dev.root}/probe",
        *(f"topic write {dev.root}/{t}" for t in ("resp", "status", "ev/+")), ""]))
    write(os.path.join(b, "mosquitto.conf"),
          f"listener {broker_port}\ncertfile {b}/cert.pem\nkeyfile {b}/key.pem\ntls_version tlsv1.2\n"
          f"allow_anonymous false\npassword_file {b}/passwords\nacl_file {b}/acl\npersistence false\n"
          f"log_dest stdout\nlog_type error\nlog_type warning\nlog_type notice\n")

    # the Reader's own certificate
    cert, key = ca.issue("localhost", "127.0.0.1", "reader")
    write(os.path.join(dirs["reader"], "cert.pem"), cert)
    write(os.path.join(dirs["reader"], "key.pem"), key)

    # the core: its Deployment is made by its own command, then named in the config it serves with
    token = secrets.token_urlsafe(48)
    write(os.path.join(core, "service-token"), token)
    write(os.path.join(dirs["facade"], "service-token"), token)
    write(os.path.join(core, "hmac-key"), secrets.token_urlsafe(48))
    write(os.path.join(core, "broker-credential"), backend_password)
    base = (f'config_version = 1\n[storage]\ndata_dir = "{data}"\n'
            f'[http]\nhost = "{core_host}"\nport = {core_port}\n')
    with tempfile.TemporaryDirectory() as tmp:
        bare = write(os.path.join(tmp, "bare.toml"), base)
        core_command("--config", bare, "signer", "keygen", f"{core}/manager-key")
        passphrase = secrets.token_urlsafe(24)  # the recovery file is not kept: this Deployment is never recovered
        cli.read_passphrase = lambda _prompt: passphrase
        dep = json.loads(core_command("--config", bare, "deployment", "create", f"{core}/root-key",
                                      f"{tmp}/recovery.json"))["deployment_id"]
    write(os.path.join(dirs["coverage"], "config.json"), json.dumps(
        {"store_dir": "/data/store", "core_database": "/core-data/core.sqlite3", "deployment_id": dep}))
    write(os.path.join(core, "origin"), origin)
    write(os.path.join(core, "config.toml"), base + f"""[identity]
origins = ["{origin}"]
public_base_url = "{origin}/api/reader/v1"
token_file = "{core}/service-token"
hmac_key_file = "{core}/hmac-key"
[coverage_sources]
enabled = true
[broker]
urls = ["mqtts://{broker_host}:{broker_port}"]
login = "{BACKEND_LOGIN}"
credential_file = "{core}/broker-credential"
ca_file = "{core}/ca.pem"
[signer]
manager_key_file = "{core}/manager-key"
deployment_id = "{dep[4:]}"
authority_revision = 1
[deployment]
root_key_file = "{core}/root-key"
deployment_id = "{dep}"
[enrolment]
peer_id = "throwaway"
deployment_name = "Throwaway"
broker_host = "{broker_host}"
broker_port = {broker_port}
broker_ca = "{ca.der_b64}"
""")


def own(path: str, uid: int) -> None:
    for d, _dirs, files in os.walk(path):
        for p in (d, *(os.path.join(d, f) for f in files)):
            os.chown(p, uid, uid)


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--root", default="/stack")
    p.add_argument("--data", default="/data")
    p.add_argument("--origin", default="https://localhost:8443")
    p.add_argument("--chown", action="store_true", help="give each directory to the user its service runs as")
    a = p.parse_args()
    os.umask(0o077)
    held = os.path.join(a.root, "core", "origin")
    if os.path.exists(os.path.join(a.root, "core", "config.toml")):  # written last, so the set-up finished
        with open(held, encoding="utf-8") as f:
            was = f.read()
        if was != a.origin:
            print(f"init: this stack was made for {was}, not {a.origin}; run make throwaway-down first", file=sys.stderr)
            return 1
        print("init: this stack is set up already", file=sys.stderr)
        return 0
    if os.path.exists(os.path.join(a.root, "core", "ca.pem")):
        print("init: an earlier set-up stopped half-way; run make throwaway-down first", file=sys.stderr)
        return 1
    make(a.root, a.data, a.origin)
    if a.chown:
        for name in ("core", "facade", "coverage", "reader", "device"):
            own(os.path.join(a.root, name), APP_UID)
        own(os.path.join(a.root, "broker"), BROKER_UID)
        own(a.data, APP_UID)
    print("init: done", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
