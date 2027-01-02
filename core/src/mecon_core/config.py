"""The core's config file (core/README.md, "Config"): TOML, ``config_version = 1``, unknown keys refused.

    config_version = 1

    [storage]
    data_dir = "/data"            # required; the database files live here
    backup_dir = "/data/backups"  # optional; where a migration's backup goes (default <data_dir>/backups)
    writer_queue = 1000           # optional; jobs a file's writer holds before answering 503 core_unavailable
    busy_timeout_ms = 5000        # optional
    migrate_on_start = true       # optional; apply pending migrations (after a backup) when the service starts

    [http]
    host = "127.0.0.1"            # optional
    port = 8080                   # optional
    health_probe_interval_s = 5   # optional; /healthz commits its write probe at most once per interval

    [log]
    level = "info"                # optional; debug, info, warn or error
    ring_events = 2000            # optional; how many of the newest log events are kept in memory (readInstanceEvents)

    [identity]                    # optional; without it the identity routes are not served
    origins = ["https://reader.example.org"]           # the login and write Origin allow-list
    public_base_url = "https://reader.example.org/api/reader/v1"   # where sign-in links point (the Reader API)
    token_file = "/run/secrets/core_service_token"     # the facade's service token (mode 600, at least 32 bytes)
    hmac_key_file = "/run/secrets/core_identity_key"   # the key of the CSRF and code HMACs (mode 600, 32+ bytes)

    [broker_admin]                # optional; without it the core administers no broker
    url = "mqtts://broker-a.example.org:8883"          # the broker whose dynamic-security channel it writes
    login = "core-admin"          # the administrator login (never the Backend's own) and its password file
    credential_file = "/run/secrets/broker_admin_credential"
    writer = false                # optional, default false: true only on the one core that writes broker administration

    [coverage_sources]            # optional; without it the native coverage credential operations are not served
    enabled = true                # false: the capability is reported unavailable and every operation answers 404

    [assignment_offers]           # optional; without it the offered account's operations are not served or reported
    enabled = true                # only with a facade of session lookup draft 14 or later: an older one refuses the lookup
    [native_push]                 # optional; without it, or with enabled = false, no push is queued or sent
    enabled = true                # needs [identity] and every key below
    app_ids = ["org.example.reader"]                   # the app's own bundle ids; no other registration is pushed to
    key_file = "/run/secrets/apns_key"                 # the APNs provider key, the .p8 file (mode 600)
    key_id_file = "/run/secrets/apns_key_id"           # its key id, 10 characters (mode 600)
    team_id_file = "/run/secrets/apns_team_id"         # the team id, 10 characters (mode 600)

    [fleet_receivers]             # optional; without it GET /fleet-receivers (the public map feed's question) is not served
    token_file = "/run/secrets/fleet_receivers_token"  # this operation's own service token (mode 600, 32+ bytes), never the facade's
    owner_account_id = "acc_..."  # the instance's owner: their fleets' receivers are `own`

    [custody]                     # optional; needs [endpoints] and [deployment]; without it no export is accepted
    kek_dir = "/var/lib/mecon-custody"   # the key-encryption keys (kek-<n>.key, mode 600), outside data_dir and any backup

    [identity.smtp]               # optional; without it no mail is sent and links are printed by the commands
    host = "smtp.example.org"
    port = 587
    sender = "mecon@example.org"
    username = "mecon@example.org" # optional; the sender by default
    password_file = "/run/secrets/smtp_password"       # optional
    tls = "starttls"              # starttls | implicit | none (none only for a relay on the loopback interface)

    [broker]                      # optional; without it no broker is attached and no job is delivered
    urls = ["mqtts://broker-a.example.org:8883", "wss://broker-b.example.org/mqtt"]   # each attached at once
    login = "backend-a"           # this Backend's login and client id on every broker
    credential_file = "/run/secrets/broker_credential"  # its password (mode 600)
    ca_file = "/etc/mecon-core/broker-ca.pem"           # optional; the system's trust anchors by default
    keepalive_s = 30              # optional
    poll_s = 1                    # optional; how often the worker looks for due jobs

    [signer]                      # optional; the manager key that signs device requests (needed with [broker])
    manager_key_file = "/run/secrets/manager_key"       # the Ed25519 seed, 64 hex characters (mode 600, own user)
    deployment_id = "<32 lowercase hex>"                # the Deployment the devices belong to
    authority_revision = 1        # the authority-set revision this manager signs under

    [deployment]                  # optional; this peer is its Deployment's authority (needs [signer])
    root_key_file = "/run/secrets/root_key"             # the root (DAK) Ed25519 seed, 64 hex characters (mode 600)
    deployment_id = "dep_<32 lowercase hex>"            # as mecon-core deployment create printed it
    deliver_updates = false       # optional (false); true: read what each device holds, and send the held authority set
                                  # to every device behind it (needs [broker])

    [enrolment]                   # optional; serves device enrolment (needs [deployment] and [identity])
    peer_id = "peer-a"            # this peer's id on the enrolment jobs it owns
    deployment_name = "Home"      # the name every provisioning carries (1 to 64 bytes)
    broker_host = "broker.example.org"   # the broker profile a device is given
    broker_port = 8883
    broker_tls = true             # optional (true); false is refused
    broker_profile = 1            # optional (1); the device's profile slot
    broker_role = "primary"       # optional ("primary")
    broker_fingerprint = "<the broker CA's fingerprint>"   # exactly one of broker_fingerprint and broker_ca
    broker_ca = "<base64 DER, at most 1920 characters>"

    [leases]                      # optional; issues offline leases (needs [identity])
    signing_key_file = "/run/secrets/lease_key"         # the Ed25519 seed mecon-core leases keygen made (mode 600)

Secrets are named only by the path of a file that holds them, never by value: every key that names a secret ends in
``_file`` (``SECRET_WORDS``). A test checks the rule against the schema. ``read_secret_file`` reads every such file:
it must be a regular file with no group or other permission bits (mode 600 or 400), and one trailing newline is
stripped. Its refusals name the config key, never the path or the value.
"""
from __future__ import annotations

import ipaddress
import os
import re
import tomllib
from dataclasses import dataclass
from urllib.parse import urlsplit

from . import jsonlog, logring

CONFIG_VERSION = 1
CONFIG_ENV = "MECON_CORE_CONFIG"
DEFAULT_PATH = "/etc/mecon-core/config.toml"
SECRET_WORDS = ("secret", "token", "password", "passphrase", "key", "credential")

# table -> key -> (type, required, (min, max) for ints or None). A dotted table is a sub-table ([identity.smtp]).
SCHEMA: dict[str, dict[str, tuple[type, bool, tuple[int, int] | None]]] = {
    "storage": {
        "data_dir": (str, True, None),
        "backup_dir": (str, False, None),
        "writer_queue": (int, False, (1, 100_000)),
        "busy_timeout_ms": (int, False, (0, 600_000)),
        "migrate_on_start": (bool, False, None),
    },
    "http": {
        "host": (str, False, None),
        "port": (int, False, (1, 65535)),
        "health_probe_interval_s": (int, False, (1, 3600)),
    },
    "log": {
        "level": (str, False, None),
        "ring_events": (int, False, (1, logring.MAX_SIZE)),
    },
    "identity": {
        "origins": (list, True, (1, 50)),
        "public_base_url": (str, True, None),
        "token_file": (str, True, None),
        "hmac_key_file": (str, True, None),
    },
    "broker": {
        "urls": (list, True, (1, 8)),
        "login": (str, True, None),
        "credential_file": (str, True, None),
        "ca_file": (str, False, None),
        "keepalive_s": (int, False, (5, 600)),
        "poll_s": (int, False, (1, 60)),
    },
    "broker_admin": {
        "url": (str, True, None),
        "login": (str, True, None),
        "credential_file": (str, True, None),
        "ca_file": (str, False, None),
        "writer": (bool, False, None),
    },
    "coverage_sources": {
        "enabled": (bool, True, None),
    },
    "assignment_offers": {
        "enabled": (bool, True, None),
    },
    "native_push": {
        "enabled": (bool, True, None),
        "app_ids": (list, False, (1, 10)),
        "key_file": (str, False, None),
        "key_id_file": (str, False, None),
        "team_id_file": (str, False, None),
    },
    "fleet_receivers": {
        "token_file": (str, True, None),
        "owner_account_id": (str, True, None),
    },
    "signer": {
        "manager_key_file": (str, True, None),
        "deployment_id": (str, True, None),
        "authority_revision": (int, True, (1, 4_294_967_295)),
    },
    "deployment": {
        "root_key_file": (str, True, None),
        "deployment_id": (str, True, None),
        "deliver_updates": (bool, False, None),
    },
    "enrolment": {
        "peer_id": (str, True, None),
        "deployment_name": (str, True, None),
        "broker_host": (str, True, None),
        "broker_port": (int, True, (1, 65535)),
        "broker_tls": (bool, False, None),
        "broker_profile": (int, False, (0, 255)),
        "broker_role": (str, False, None),
        "broker_fingerprint": (str, False, None),
        "broker_ca": (str, False, None),
    },
    "device_jobs": {
        "peer_id": (str, True, None),
    },
    "endpoints": {
        "catalogue_file": (str, True, None),
        "instance_key_file": (str, True, None),
        "instance_id": (str, True, None),
    },
    "custody": {
        "kek_dir": (str, True, None),
    },
    "leases": {
        "signing_key_file": (str, True, None),
    },
    "identity.smtp": {
        "host": (str, True, None),
        "port": (int, True, (1, 65535)),
        "sender": (str, True, None),
        "username": (str, False, None),
        "password_file": (str, False, None),
        "tls": (str, False, None),
    },
}
# absent: the feature is off
OPTIONAL_TABLES = ("identity", "identity.smtp", "broker", "broker_admin", "coverage_sources", "assignment_offers", "fleet_receivers", "signer",
                   "deployment", "enrolment", "device_jobs", "endpoints", "custody", "native_push", "leases")
SMTP_TLS = ("starttls", "implicit", "none")
LOOPBACK_NAMES = ("localhost",)
# contracts/broker/v1, "Transports and TLS": TLS over TCP or secure WebSocket; plain only on the closed test profile,
# which this core allows on the loopback interface only.
BROKER_SCHEMES = {"mqtts": (8883, True, False), "wss": (443, True, True), "mqtt": (1883, False, False),
                  "ws": (80, False, True)}  # scheme -> (default port, TLS, WebSocket)
LOGIN = re.compile(r"[A-Za-z0-9._-]{1,64}")
HEX_ID = re.compile(r"[0-9a-f]{32}")
DEP_ID = re.compile(r"dep_[0-9a-f]{32}")
INSTANCE_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")  # the endpoint-discovery contract's instance_id
APP_ID = re.compile(r"[A-Za-z0-9.-]{1,155}")  # a bundle id, as the Reader API's NativePushRequest has it
BROKER_HOST = re.compile(r"[A-Za-z0-9.-]+")  # a DNS name or an IPv4 literal; host:port at most 64 characters, as [broker]


class ConfigError(Exception):
    pass


@dataclass(frozen=True)
class SmtpConfig:
    host: str
    port: int
    sender: str
    username: str | None = None
    password_file: str | None = None
    tls: str = "starttls"


@dataclass(frozen=True)
class IdentityConfig:
    origins: tuple[str, ...]
    public_base_url: str
    token_file: str
    smtp: SmtpConfig | None = None
    hmac_key_file: str = ""  # required in the file; a start without it is refused


@dataclass(frozen=True)
class BrokerUrl:
    """One broker: ``name`` (``host:port``, the name presence records it under), where and how to reach it."""
    name: str
    host: str
    port: int
    tls: bool
    websocket: bool
    path: str = "/"


@dataclass(frozen=True)
class BrokerConfig:
    brokers: tuple[BrokerUrl, ...]
    login: str
    credential_file: str
    ca_file: str | None = None
    keepalive_s: int = 30
    poll_s: int = 1


@dataclass(frozen=True)
class BrokerAdminConfig:
    """The broker administration port (Issue #19): the broker's dynamic-security control channel, the administrator's
    login and its password file, and ``writer``, whether this core holds the admin-writer setting. Only one Backend
    may write broker administration at a time; ``writer`` is false unless set."""
    url: BrokerUrl
    login: str
    credential_file: str
    ca_file: str | None = None
    writer: bool = False


@dataclass(frozen=True)
class SignerConfig:
    """The manager key that signs device requests (the firmware's authority contract): where its file is, and the
    Deployment and authority-set revision it signs under (its instance id is derived from the key). The key itself
    is read at start only."""
    manager_key_file: str
    deployment_id: str
    authority_revision: int


@dataclass(frozen=True)
class DeploymentConfig:
    """This peer as its Deployment's authority: the root key's file and the Deployment id (``dep_`` form). The key
    is read at start only, with the manager key's custody checks."""
    root_key_file: str
    deployment_id: str
    deliver_updates: bool = False


@dataclass(frozen=True)
class EnrolmentConfig:
    """Device enrolment is on: this peer's id, the Deployment's name and the broker part of the provisioning record
    (the one anchor, ``fingerprint`` or ``ca``, is a public value). The rest of the record is the held authority set."""
    peer_id: str
    deployment_name: str
    broker: dict


@dataclass(frozen=True)
class DeviceJobsConfig:
    """The device-management job operations are served: this peer's id on the jobs it owns."""
    peer_id: str


@dataclass(frozen=True)
class EndpointsConfig:
    """Endpoint discovery (contracts/endpoint-discovery/v1): the operator's catalogue spec, this instance's key file and
    its id in the catalogue. The Deployment's root key is ``[deployment]``'s. Both files are read at start only."""
    catalogue_file: str
    instance_key_file: str
    instance_id: str


@dataclass(frozen=True)
class CustodyConfig:
    """Identity custody (contracts/identity-custody/v1): the directory of the key-encryption keys, outside the data
    directory and every backup of it. The instance key (``[endpoints]``) opens an export; a KEK wraps each copy."""
    kek_dir: str


@dataclass(frozen=True)
class NativePushConfig:
    """The native push sender is on: the bundle ids it pushes to, and the files of the APNs provider key, its key id and
    the team id. All three are read at start only."""
    app_ids: tuple[str, ...]
    key_file: str
    key_id_file: str
    team_id_file: str


@dataclass(frozen=True)
class LeasesConfig:
    """Offline leases are issued: the file of the key that signs them. It is read at start only, and a file that cannot
    be used does not refuse the start (``leases.api.load``)."""
    signing_key_file: str


@dataclass(frozen=True)
class FleetReceiversConfig:
    """``[fleet_receivers]``: the public map feed's ``GET /fleet-receivers`` (contracts/fleet-receivers/v1). The token is
    this operation's own and is accepted for nothing else; ``owner_account_id`` is the instance's owner, whose fleets'
    receivers are ``own``."""
    token_file: str
    owner_account_id: str


@dataclass(frozen=True)
class Config:
    data_dir: str
    backup_dir: str
    writer_queue: int = 1000
    busy_timeout_ms: int = 5000
    migrate_on_start: bool = True
    host: str = "127.0.0.1"
    port: int = 8080
    health_probe_interval_s: int = 5
    config_version: int = CONFIG_VERSION
    log_level: str = "info"
    ring_events: int = logring.DEFAULT_SIZE  # the newest log events kept in memory for readInstanceEvents
    identity: IdentityConfig | None = None
    broker: BrokerConfig | None = None
    broker_admin: BrokerAdminConfig | None = None
    coverage_sources: bool | None = None  # None: not configured (not served, not reported); else the capability's switch
    assignment_offers: bool | None = None  # as ``coverage_sources``
    signer: SignerConfig | None = None
    deployment: DeploymentConfig | None = None
    endpoints: EndpointsConfig | None = None
    enrolment: EnrolmentConfig | None = None
    device_jobs: DeviceJobsConfig | None = None
    custody: CustodyConfig | None = None
    native_push: NativePushConfig | None = None  # None: not configured, or switched off
    fleet_receivers: FleetReceiversConfig | None = None
    leases: LeasesConfig | None = None


def config_path(explicit: str | None = None) -> str:
    return explicit or os.environ.get(CONFIG_ENV) or DEFAULT_PATH


def _check_value(where: str, value: object, kind: type, bounds: tuple[int, int] | None) -> None:
    # bool is an int in Python; neither stands in for the other here
    if kind is int and (isinstance(value, bool) or not isinstance(value, int)):
        raise ConfigError(f"{where} is not an integer")
    if kind is not int and not isinstance(value, kind):
        raise ConfigError(f"{where} is not a {kind.__name__}")
    if kind is str and not value:
        raise ConfigError(f"{where} is empty")
    if kind is list:
        # a list of non-empty strings; the bounds are its length
        if not all(isinstance(x, str) and x for x in value):  # type: ignore[union-attr]
            raise ConfigError(f"{where} is not a list of non-empty strings")
        if bounds is not None and not bounds[0] <= len(value) <= bounds[1]:  # type: ignore[arg-type]
            raise ConfigError(f"{where} holds {len(value)} entries, not {bounds[0]}..{bounds[1]}")  # type: ignore
        return
    if bounds is not None and not bounds[0] <= value <= bounds[1]:  # type: ignore[operator]
        raise ConfigError(f"{where} is outside {bounds[0]}..{bounds[1]}")


def _section(data: dict, table: str) -> object:
    node: object = data
    for part in table.split("."):
        if not isinstance(node, dict):
            return {}
        node = node.get(part, {})
    return node


def _is_loopback(host: str) -> bool:
    if host.lower() in LOOPBACK_NAMES:
        return True
    try:
        return ipaddress.ip_address(host.strip("[]")).is_loopback
    except ValueError:
        return False


def _origin(where: str, value: str) -> str:
    u = urlsplit(value)
    if u.scheme not in ("https", "http") or not u.hostname or u.path not in ("", "/") or u.query or u.fragment \
            or u.username or u.password:
        raise ConfigError(f"{where}: {value!r} is not an origin (scheme://host[:port])")
    if u.scheme == "http" and not _is_loopback(u.hostname):
        raise ConfigError(f"{where}: {value!r} is plain http; only a loopback origin may be")
    return value.rstrip("/")


def _identity(values: dict[str, dict[str, object]]) -> IdentityConfig | None:
    ident = values.get("identity")
    smtp = values.get("identity.smtp")
    if ident is None:
        if smtp is not None:
            raise ConfigError("[identity.smtp] needs [identity]")
        return None
    origins = tuple(_origin(f"identity.origins[{i}]", o) for i, o in enumerate(ident["origins"]))  # type: ignore
    base = str(ident["public_base_url"])
    u = urlsplit(base)
    if u.scheme not in ("https", "http") or not u.hostname or u.query or u.fragment or u.username or u.password:
        raise ConfigError("identity.public_base_url is not an https URL without query or fragment")
    if u.scheme == "http" and not _is_loopback(u.hostname):
        raise ConfigError("identity.public_base_url is plain http; only a loopback URL may be")
    smtp_cfg = None
    if smtp is not None:
        tls = str(smtp.get("tls", "starttls"))
        if tls not in SMTP_TLS:
            raise ConfigError(f"identity.smtp.tls is {tls!r}, not one of {', '.join(SMTP_TLS)}")
        if tls == "none" and not _is_loopback(str(smtp["host"])):
            raise ConfigError("identity.smtp.tls = \"none\" is allowed only for a relay on the loopback interface")
        smtp_cfg = SmtpConfig(host=str(smtp["host"]), port=int(smtp["port"]), sender=str(smtp["sender"]),  # type: ignore
                              username=smtp.get("username"), password_file=smtp.get("password_file"),  # type: ignore
                              tls=tls)
    return IdentityConfig(origins=origins, public_base_url=base.rstrip("/"), token_file=str(ident["token_file"]),
                          smtp=smtp_cfg, hmac_key_file=str(ident["hmac_key_file"]))


def _broker_url(where: str, value: str) -> BrokerUrl:
    u = urlsplit(value)
    scheme = BROKER_SCHEMES.get(u.scheme)
    try:
        port = u.port
    except ValueError:
        port = None
        scheme = None
    if scheme is None or not u.hostname or u.query or u.fragment or u.username or u.password:
        raise ConfigError(f"{where}: {value!r} is not a broker URL (mqtts://host[:port] or wss://host[:port]/path)")
    default_port, tls, websocket = scheme
    if not websocket and u.path not in ("", "/"):
        raise ConfigError(f"{where}: {value!r} has a path; only a WebSocket URL may")
    if not tls and not _is_loopback(u.hostname):
        raise ConfigError(f"{where}: {value!r} is plain; only a broker on the loopback interface may be")
    port = port or default_port
    name = f"{u.hostname}:{port}"
    if len(name) > 64:
        raise ConfigError(f"{where}: the broker's host:port is longer than 64 characters")
    return BrokerUrl(name=name, host=u.hostname, port=port, tls=tls, websocket=websocket, path=u.path or "/")


def _broker(values: dict[str, dict[str, object]]) -> BrokerConfig | None:
    b = values.get("broker")
    if b is None:
        return None
    urls = tuple(_broker_url(f"broker.urls[{i}]", str(v)) for i, v in enumerate(b["urls"]))  # type: ignore
    if len({u.name for u in urls}) != len(urls):
        raise ConfigError("broker.urls names one broker twice")
    login = str(b["login"])
    if not LOGIN.fullmatch(login):
        raise ConfigError("broker.login is not 1 to 64 letters, digits, '.', '_' or '-'")
    return BrokerConfig(brokers=urls, login=login, credential_file=str(b["credential_file"]),
                        ca_file=b.get("ca_file"), keepalive_s=int(b.get("keepalive_s", 30)),  # type: ignore
                        poll_s=int(b.get("poll_s", 1)))  # type: ignore


def _broker_admin(values: dict[str, dict[str, object]]) -> BrokerAdminConfig | None:
    b = values.get("broker_admin")
    if b is None:
        return None
    login = str(b["login"])
    if not LOGIN.fullmatch(login):
        raise ConfigError("broker_admin.login is not 1 to 64 letters, digits, '.', '_' or '-'")
    return BrokerAdminConfig(url=_broker_url("broker_admin.url", str(b["url"])), login=login,
                             credential_file=str(b["credential_file"]), ca_file=b.get("ca_file"),  # type: ignore
                             writer=bool(b.get("writer", False)))


def _signer(values: dict[str, dict[str, object]]) -> SignerConfig | None:
    s = values.get("signer")
    if s is None:
        return None
    if not HEX_ID.fullmatch(str(s["deployment_id"])):
        raise ConfigError("signer.deployment_id is not 32 lowercase hex characters")
    return SignerConfig(manager_key_file=str(s["manager_key_file"]), deployment_id=str(s["deployment_id"]),
                        authority_revision=int(s["authority_revision"]))  # type: ignore[arg-type]


def _deployment(values: dict[str, dict[str, object]], signer: SignerConfig | None) -> DeploymentConfig | None:
    d = values.get("deployment")
    if d is None:
        return None
    dep = str(d["deployment_id"])
    if not DEP_ID.fullmatch(dep):
        raise ConfigError("deployment.deployment_id is not dep_ and 32 lowercase hex characters")
    if signer is None:
        raise ConfigError("[deployment] needs [signer]: the authority set lists this peer's manager key")
    if signer.deployment_id != dep[4:]:
        raise ConfigError("signer.deployment_id is not deployment.deployment_id without its dep_ prefix")
    deliver = bool(d.get("deliver_updates", False))
    if deliver and values.get("broker") is None:
        raise ConfigError("deployment.deliver_updates needs [broker]: an update goes to a device over a broker")
    return DeploymentConfig(root_key_file=str(d["root_key_file"]), deployment_id=dep, deliver_updates=deliver)


def _enrolment(values: dict[str, dict[str, object]], deployment: DeploymentConfig | None,
               identity: IdentityConfig | None) -> EnrolmentConfig | None:
    e = values.get("enrolment")
    if e is None:
        return None
    if deployment is None:
        raise ConfigError("[enrolment] needs [deployment]: every provisioning carries the held authority set")
    if identity is None:
        raise ConfigError("[enrolment] needs [identity]: its routes are called with the facade's service token")
    if not INSTANCE_ID.fullmatch(str(e["peer_id"])):
        raise ConfigError("enrolment.peer_id is not 1 to 64 letters, digits, '_' or '-'")
    if not 1 <= len(str(e["deployment_name"]).encode("utf-8")) <= 64:
        raise ConfigError("enrolment.deployment_name is not 1 to 64 bytes")
    if ("broker_ca" in e) == ("broker_fingerprint" in e):
        raise ConfigError("[enrolment] needs exactly one of broker_ca and broker_fingerprint")
    if "broker_ca" in e and not 1 <= len(str(e["broker_ca"])) <= 1920:
        raise ConfigError("enrolment.broker_ca is not 1 to 1920 characters")
    if "broker_fingerprint" in e and not 1 <= len(str(e["broker_fingerprint"])) <= 128:
        raise ConfigError("enrolment.broker_fingerprint is not 1 to 128 characters")
    if not 1 <= len(str(e.get("broker_role", "primary"))) <= 32:
        raise ConfigError("enrolment.broker_role is not 1 to 32 characters")
    if not bool(e.get("broker_tls", True)):
        # Every device provisioned here would log in to the broker in clear. contracts/broker/v1 allows a plain transport
        # only on the closed test profile, and a device never reaches this core's loopback, so there is no plain case.
        raise ConfigError("enrolment.broker_tls = false is refused: devices would send their broker login in clear")
    host = str(e["broker_host"])
    if not BROKER_HOST.fullmatch(host) or host.startswith((".", "-")) or ".." in host:
        raise ConfigError("enrolment.broker_host is not a host name (letters, digits, '.', '-')")
    if len(f"{host}:{int(e['broker_port'])}") > 64:  # type: ignore[call-overload]
        raise ConfigError("enrolment.broker_host:broker_port is longer than 64 characters")
    broker = {"profile": int(e.get("broker_profile", 1)),  # type: ignore[call-overload]
              "role": str(e.get("broker_role", "primary")),
              "keys": {"host": str(e["broker_host"]), "port": int(e["broker_port"]),  # type: ignore[call-overload]
                       "tls": bool(e.get("broker_tls", True))}}
    broker.update({"ca": str(e["broker_ca"])} if "broker_ca" in e else {"fingerprint": str(e["broker_fingerprint"])})
    return EnrolmentConfig(peer_id=str(e["peer_id"]), deployment_name=str(e["deployment_name"]), broker=broker)


def _device_jobs(values: dict[str, dict[str, object]], identity: IdentityConfig | None, broker: BrokerConfig | None,
                 enrolment: EnrolmentConfig | None) -> DeviceJobsConfig | None:
    d = values.get("device_jobs")
    if d is None:
        return None
    if identity is None:
        raise ConfigError("[device_jobs] needs [identity]: its routes are called with the facade's service token")
    if broker is None:
        raise ConfigError("[device_jobs] needs [broker]: without its worker a job would be accepted and never sent")
    peer = str(d["peer_id"])
    if not INSTANCE_ID.fullmatch(peer):
        raise ConfigError("device_jobs.peer_id is not 1 to 64 letters, digits, '_' or '-'")
    if enrolment is not None and enrolment.peer_id != peer:
        raise ConfigError("device_jobs.peer_id is not enrolment.peer_id: one peer has one id")
    return DeviceJobsConfig(peer)


def _endpoints(values: dict[str, dict[str, object]], deployment: DeploymentConfig | None,
               identity: IdentityConfig | None) -> EndpointsConfig | None:
    e = values.get("endpoints")
    if e is None:
        return None
    if deployment is None:
        raise ConfigError("[endpoints] needs [deployment]: the catalogue is signed with the Deployment's root key")
    if identity is None:
        raise ConfigError("[endpoints] needs [identity]: its routes are called with the facade's service token")
    if not INSTANCE_ID.fullmatch(str(e["instance_id"])):
        raise ConfigError("endpoints.instance_id is not 1 to 64 letters, digits, '_' or '-'")
    return EndpointsConfig(catalogue_file=str(e["catalogue_file"]), instance_key_file=str(e["instance_key_file"]),
                           instance_id=str(e["instance_id"]))


def _inside(path: str, root: str) -> bool:
    """True when ``path`` is ``root`` or below it, both resolved through symlinks first."""
    path, root = os.path.realpath(path), os.path.realpath(root)
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def _custody(values: dict[str, dict[str, object]], data_dir: str, backup_dir: str, endpoints: EndpointsConfig | None,
             deployment: DeploymentConfig | None) -> CustodyConfig | None:
    c = values.get("custody")
    if c is None:
        return None
    if endpoints is None or deployment is None:
        raise ConfigError("[custody] needs [endpoints] and [deployment]: an export is sealed to the instance key of "
                          "the Deployment")
    kek_dir = os.path.abspath(str(c["kek_dir"]))
    if _inside(kek_dir, data_dir):
        raise ConfigError("custody.kek_dir is inside the data directory: the KEK must not travel with the database")
    if _inside(kek_dir, backup_dir):
        raise ConfigError("custody.kek_dir is inside the backup directory: the KEK must not travel with a backup")
    return CustodyConfig(kek_dir=kek_dir)


def _native_push(values: dict[str, dict[str, object]], identity: IdentityConfig | None) -> NativePushConfig | None:
    n = values.get("native_push")
    if n is None or not n["enabled"]:
        return None
    if identity is None:
        raise ConfigError("[native_push] needs [identity]: a push goes to a signed-in session's app")
    for key in ("app_ids", "key_file", "key_id_file", "team_id_file"):
        if key not in n:
            raise ConfigError(f"native_push.{key} is missing")
    app_ids = tuple(n["app_ids"])  # type: ignore[arg-type]
    if not all(APP_ID.fullmatch(a) for a in app_ids):
        raise ConfigError("native_push.app_ids holds an entry that is not a bundle id")
    return NativePushConfig(app_ids=app_ids, key_file=str(n["key_file"]), key_id_file=str(n["key_id_file"]),
                            team_id_file=str(n["team_id_file"]))


def parse(data: dict) -> Config:
    if "config_version" not in data:
        raise ConfigError("config_version is missing")
    v = data["config_version"]
    if isinstance(v, bool) or v != CONFIG_VERSION:
        raise ConfigError(f"config_version {v!r} is not supported (this code reads {CONFIG_VERSION})")
    top = {t.split(".")[0] for t in SCHEMA}
    unknown = sorted(set(data) - top - {"config_version"})
    if unknown:
        raise ConfigError(f"unknown config keys: {unknown}")
    values: dict[str, object] = {}
    tables: dict[str, dict[str, object]] = {}
    for table, keys in SCHEMA.items():
        present = _present(data, table)
        section = _section(data, table)
        if not isinstance(section, dict):
            raise ConfigError(f"[{table}] is not a table")
        if not present and table in OPTIONAL_TABLES:
            continue
        if table == "signer" and "instance_id" in section:
            raise ConfigError("signer.instance_id is no longer set: the instance id is derived from the manager key "
                              "(the first 16 bytes of the SHA-256 of its public key); remove it from [signer]")
        subtables = {t.split(".")[-1] for t in SCHEMA if t.startswith(table + ".")}
        unknown = sorted(set(section) - set(keys) - subtables)
        if unknown:
            raise ConfigError(f"unknown config keys in [{table}]: {unknown}")
        got: dict[str, object] = {}
        for key, (kind, required, bounds) in keys.items():
            if key not in section:
                if required:
                    raise ConfigError(f"{table}.{key} is missing")
                continue
            _check_value(f"{table}.{key}", section[key], kind, bounds)
            got[key] = section[key]
        if table in OPTIONAL_TABLES:
            tables[table] = got
        else:
            values.update(got)
    log_level = values.pop("level", "info")
    if log_level not in jsonlog.LEVELS:
        raise ConfigError("log.level must be debug, info, warn or error")
    identity = _identity(tables)
    broker = _broker(tables)
    broker_admin = _broker_admin(tables)
    signer = _signer(tables)
    deployment = _deployment(tables, signer)
    endpoints = _endpoints(tables, deployment, identity)
    enrolment = _enrolment(tables, deployment, identity)
    data_dir = os.path.abspath(str(values.pop("data_dir")))
    backup_dir = os.path.abspath(str(values.pop("backup_dir", os.path.join(data_dir, "backups"))))
    custody = _custody(tables, data_dir, backup_dir, endpoints, deployment)
    leases = _leases(tables, identity, (signer and signer.manager_key_file, deployment and deployment.root_key_file,
                                        endpoints and endpoints.instance_key_file))
    coverage = tables.get("coverage_sources")
    offers = tables.get("assignment_offers")
    receivers = tables.get("fleet_receivers")
    if receivers is not None and not str(receivers["owner_account_id"]).strip():
        raise ConfigError("fleet_receivers.owner_account_id is empty")
    return Config(data_dir=data_dir, backup_dir=backup_dir, log_level=str(log_level), identity=identity, broker=broker,
                  broker_admin=broker_admin, signer=signer,
                  deployment=deployment, endpoints=endpoints, enrolment=enrolment, custody=custody, leases=leases,
                  native_push=_native_push(tables, identity),
                  device_jobs=_device_jobs(tables, identity, broker, enrolment),
                  coverage_sources=None if coverage is None else bool(coverage["enabled"]),
                  assignment_offers=None if offers is None else bool(offers["enabled"]),
                  fleet_receivers=None if receivers is None else FleetReceiversConfig(
                      token_file=str(receivers["token_file"]), owner_account_id=str(receivers["owner_account_id"]).strip()),
                  **values)  # type: ignore[arg-type]


def _leases(values: dict[str, dict[str, object]], identity: IdentityConfig | None,
            others: tuple[str | None, ...]) -> LeasesConfig | None:
    t = values.get("leases")
    if t is None:
        return None
    if identity is None:
        raise ConfigError("[leases] needs [identity]: a lease is issued to a signed-in caller")
    path = str(t["signing_key_file"])
    if os.path.abspath(path) in {os.path.abspath(o) for o in others if o is not None}:
        raise ConfigError("leases.signing_key_file is another key's file: a lease has a key of its own")
    return LeasesConfig(signing_key_file=path)


def _present(data: dict, table: str) -> bool:
    node: object = data
    for part in table.split("."):
        if not isinstance(node, dict) or part not in node:
            return False
        node = node[part]
    return True


def load(path: str) -> Config:
    try:
        with open(path, "rb") as f:
            data = tomllib.load(f)
    except FileNotFoundError:
        raise ConfigError(f"no config file at {path}") from None
    except tomllib.TOMLDecodeError as e:
        raise ConfigError(f"the config file is not valid TOML: {e}") from None
    except OSError as e:
        raise ConfigError(f"the config file cannot be read: {type(e).__name__}") from None
    return parse(data)


def secret_keys_by_value() -> list[str]:
    """Schema keys that look like secrets but do not end in ``_file``. Must be empty (a test checks)."""
    return [f"{t}.{k}" for t, keys in SCHEMA.items() for k in keys
            if any(w in k for w in SECRET_WORDS) and not k.endswith("_file")]


def read_secret_file(path: str, *, what: str, min_bytes: int = 1) -> bytes:
    """A secret's bytes from its file, one trailing newline (``\\n`` or ``\\r\\n``) removed. Refused
    (``ConfigError``) when the file is missing, unreadable, not a regular file, has any group or other permission bit
    (it must be mode 600 or 400), or holds fewer than ``min_bytes`` bytes. The reason names ``what`` (the config key),
    never the path and never the value."""
    if not path:
        raise ConfigError(f"{what} is not set")
    try:
        st = os.stat(path)
        if not os.path.isfile(path):
            raise ConfigError(f"{what}: not a regular file")
        if st.st_mode & 0o077:
            raise ConfigError(f"{what}: the file has group or other permissions (it must be mode 600 or 400)")
        with open(path, "rb") as f:
            value = f.read()
    except FileNotFoundError:
        raise ConfigError(f"{what}: no such file") from None
    except PermissionError:
        raise ConfigError(f"{what}: the file cannot be read") from None
    if value.endswith(b"\r\n"):
        value = value[:-2]
    elif value.endswith(b"\n"):
        value = value[:-1]
    if len(value) < min_bytes:
        raise ConfigError(f"{what}: the file holds fewer than {min_bytes} bytes" if min_bytes > 1
                          else f"{what}: the file is empty")
    return value
