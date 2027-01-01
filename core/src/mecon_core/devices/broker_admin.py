"""The broker administration port (Issue #19): the core creates, reads and deletes a device's broker login and its
role through Mosquitto's dynamic-security plugin, instead of an operator editing the broker by hand.

Two parts:

- ``BrokerAdmin``, the port the core calls (``create_device``, ``delete_device``, ``get_device``), and
  ``DynsecAdmin``, its Mosquitto implementation. It encodes dynamic-security commands as one JSON document published
  on ``$CONTROL/dynamic-security/v1`` and decodes the answer read from ``$CONTROL/dynamic-security/v1/response``. The
  wire is a ``Transport`` (``PahoTransport`` in service, a fake in the unit tests).
- ``DeviceEnrolment``, the device lifecycle hook: what the core calls once an enrolment has completed (create the
  device's login and role) and, when a device is removed or revoked, to delete them.

**What a device may do** is derived from the broker contract (contracts/broker/v1, ``roles.device``): it publishes
``mecon/<device_id>/resp``, ``/status``, ``/probe`` and ``/ev/+`` and subscribes ``mecon/<device_id>/req`` and
``/probe``, and nothing else. The role carries exactly those grants and no wildcard device level. ``DEVICE_PUBLISH``
and ``DEVICE_SUBSCRIBE`` restate the contract's templates; a test compares them with the contract file. A deployment
must keep the plugin's default ACL access denied, so that a client holds only what its role grants.

**One writer.** Only one Backend may write broker administration at a time; the hand-over is a deliberate switch
(``[broker_admin] writer = true``). Without it every write is refused with ``AdminWriterRefused`` (code
``not_admin_writer``) before anything is sent; reads are not writes and stay allowed.

**The password** of a device's login is sent once, inside its ``createClient`` command. It is never logged (commands
are logged through ``redact``), never part of a refusal, never returned by a read-back (the read-back keeps an
allowlist of fields) and never stored by the core.
"""
from __future__ import annotations

import json
import logging
import re
import secrets
import threading
from collections.abc import Callable
from typing import Protocol

LOG = logging.getLogger("mecon_core.devices.broker_admin")

COMMAND_TOPIC = "$CONTROL/dynamic-security/v1"
RESPONSE_TOPIC = "$CONTROL/dynamic-security/v1/response"
TOPIC_ID = re.compile(r"[0-9a-f]{32}")
LOGIN = re.compile(r"[A-Za-z0-9._-]{1,64}")
ROLE_PREFIX = "mecon-device-"
CLIENT_NOT_FOUND = "Client not found"  # the dynamic security plugin's one answer to getClient for a login it does not hold
ROLE_NOT_FOUND = "Role not found"  # and its one answer to deleteRole or getRole for a role it does not hold
REQUEST_TIMEOUT_S = 10.0

# contracts/broker/v1, roles.device: what a device publishes and subscribes. ``<device_id>`` is the id on the topics.
DEVICE_PUBLISH = ("mecon/<device_id>/resp", "mecon/<device_id>/status", "mecon/<device_id>/probe",
                  "mecon/<device_id>/ev/+")
DEVICE_SUBSCRIBE = ("mecon/<device_id>/req", "mecon/<device_id>/probe")


class BrokerAdminError(Exception):
    """A refusal or failure of broker administration. ``code`` names it; the message never carries a password."""

    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(f"{code}: {message}" if message else code)
        self.code = code


class AdminWriterRefused(BrokerAdminError):
    """This core does not hold the admin-writer setting: nothing was sent."""

    def __init__(self) -> None:
        super().__init__("not_admin_writer", "this core does not hold the broker admin-writer setting")


class Transport(Protocol):
    def request(self, payload: bytes, correlation: str) -> bytes:
        """Publish ``payload`` on the command topic and return the response message's payload that carries
        ``correlation``; raises ``BrokerAdminError`` (``transport``) when none came."""
        ...


class BrokerAdmin(Protocol):
    def create_device(self, topic_id: str, login: str, password: str) -> None: ...

    def delete_device(self, topic_id: str, login: str) -> None: ...

    def get_device(self, topic_id: str, login: str) -> dict | None: ...


def role_name(topic_id: str) -> str:
    return ROLE_PREFIX + topic_id


def device_acls(topic_id: str) -> list[dict]:
    """The role's ACLs for the device whose id on the topics is ``topic_id`` (32 lowercase hex): publishing is
    ``publishClientSend``; a subscribed topic needs ``subscribeLiteral`` and ``publishClientReceive``."""
    if not TOPIC_ID.fullmatch(topic_id):
        raise BrokerAdminError("bad_device_id", "the device id on the topics is not 32 lowercase hex characters")
    pub = [t.replace("<device_id>", topic_id) for t in DEVICE_PUBLISH]
    sub = [t.replace("<device_id>", topic_id) for t in DEVICE_SUBSCRIBE]
    acls = [{"acltype": "publishClientSend", "topic": t} for t in pub]
    for t in sub:
        acls.append({"acltype": "subscribeLiteral", "topic": t})
        acls.append({"acltype": "publishClientReceive", "topic": t})
    return [{**a, "priority": 0, "allow": True} for a in acls]


def redact(command: dict) -> dict:
    """A copy of a command that is safe to log: the password replaced."""
    return {k: ("<redacted>" if k == "password" else v) for k, v in command.items()}


def generate_password() -> str:
    """A password for a device's login: 256 bits from the operating system's CSPRNG."""
    return secrets.token_urlsafe(32)


def _check_login(login: str) -> None:
    if not LOGIN.fullmatch(login):
        raise BrokerAdminError("bad_login", "the login is not 1 to 64 letters, digits, '.', '_' or '-'")


class DynsecAdmin:
    """The port over Mosquitto's dynamic-security plugin. ``writer`` is whether this core holds the admin-writer
    setting."""

    def __init__(self, transport: Transport, *, writer: bool, log: logging.Logger = LOG) -> None:
        self.transport, self.writer, self.log = transport, writer, log

    # -- the wire ------------------------------------------------------------------------------------------------

    def _send(self, commands: list[dict]) -> list[dict]:
        """Send the commands in one document; the responses in order. A command that failed has an ``error``."""
        token = secrets.token_hex(8)
        sent = [{**c, "correlationData": token} for c in commands]
        for c in sent:
            self.log.debug("dynsec command %s", json.dumps(redact(c), sort_keys=True))
        raw = self.transport.request(json.dumps({"commands": sent}).encode("utf-8"), token)
        try:
            doc = json.loads(raw)
            out = doc["responses"]
            ok = isinstance(out, list) and len(out) == len(commands) and all(isinstance(r, dict) for r in out)
        except (ValueError, KeyError, TypeError):
            ok = False
        if not ok:
            raise BrokerAdminError("bad_response", "the broker's answer is not one response per command")
        for c, r in zip(commands, out):
            if r.get("command") != c["command"] or r.get("correlationData") != token:
                raise BrokerAdminError("bad_response", "a response does not match its command")
        return out

    @staticmethod
    def _failed(commands: list[dict], responses: list[dict]) -> str | None:
        for c, r in zip(commands, responses):
            if "error" in r:
                return f"{c['command']} refused: {r['error']}"
        return None

    def _require_writer(self) -> None:
        if not self.writer:
            raise AdminWriterRefused()

    # -- the port --------------------------------------------------------------------------------------------------

    def create_device(self, topic_id: str, login: str, password: str) -> None:
        """Create the device's role (its own topics only) and its client. Refused when either already exists
        (nothing is changed then); a failure part-way deletes what this call made."""
        self._require_writer()
        _check_login(login)
        if not isinstance(password, str) or not password:
            raise BrokerAdminError("bad_password", "a device password is required")
        role = role_name(topic_id)
        acls = device_acls(topic_id)
        probe = [{"command": "getClient", "username": login}, {"command": "getRole", "rolename": role}]
        found = self._send(probe)
        if any("error" not in r for r in found):
            raise BrokerAdminError("already_exists", "the device's client or role already exists")
        commands = [{"command": "createRole", "rolename": role,
                     "textdescription": "a MECON device: its own topics only"},
                    *({"command": "addRoleACL", "rolename": role, **a} for a in acls),
                    {"command": "createClient", "username": login, "password": password, "clientid": login,
                     "roles": [{"rolename": role, "priority": 0}]}]
        responses = self._send(commands)
        failure = self._failed(commands, responses)
        if failure is not None:
            self._undo(role, login)
            raise BrokerAdminError("create_failed", failure)
        self.log.info("broker client %s created with role %s", login, role, extra={"login": login, "role": role})

    def _undo(self, role: str, login: str) -> None:
        cleanup = [{"command": "deleteClient", "username": login}, {"command": "deleteRole", "rolename": role}]
        try:
            self._send(cleanup)
        except BrokerAdminError:
            self.log.error("broker client %s: the undo of a failed create did not complete", login,
                           extra={"login": login, "role": role})

    def delete_device(self, topic_id: str, login: str) -> None:
        """Delete the device's client and its role. Refused naming what is missing when neither exists."""
        self._require_writer()
        _check_login(login)
        commands = [{"command": "deleteClient", "username": login},
                    {"command": "deleteRole", "rolename": role_name(topic_id)}]
        responses = self._send(commands)
        # Only the plugin's own not-found answers mean "already gone"; any other error (an admin without the right,
        # a plugin fault) is a failed delete, so the caller keeps the login pending instead of recording it removed.
        gone = [r.get("error") == missing for r, missing in zip(responses, (CLIENT_NOT_FOUND, ROLE_NOT_FOUND))]
        if all(gone):
            raise BrokerAdminError("not_found", "neither the device's client nor its role exists")
        failure = self._failed([c for c, g in zip(commands, gone) if not g], [r for r, g in zip(responses, gone) if not g])
        if failure is not None:
            raise BrokerAdminError("delete_failed", failure)
        self.log.info("broker client %s deleted", login, extra={"login": login})

    def get_device(self, topic_id: str, login: str) -> dict | None:
        """The device's client and role as the broker holds them, or None when the client does not exist. Only an
        allowlist of fields is returned: never a password or its hash. Only the broker's "client not found" answer
        means None; any other error is raised, so a caller never takes a broker fault for a missing client."""
        _check_login(login)
        role = role_name(topic_id)
        commands = [{"command": "getClient", "username": login}, {"command": "getRole", "rolename": role}]
        got_client, got_role = self._send(commands)
        if "error" in got_client:
            if got_client["error"] == CLIENT_NOT_FOUND:
                return None
            raise BrokerAdminError("bad_response", f"getClient {login}: {got_client['error']}")
        client = (got_client.get("data") or {}).get("client") or {}
        roles = [r.get("rolename") for r in client.get("roles") or [] if isinstance(r, dict)]
        out = {"login": client.get("username"), "client_id": client.get("clientid"), "roles": roles, "role": None}
        if "error" not in got_role:
            r = (got_role.get("data") or {}).get("role") or {}
            out["role"] = {"rolename": r.get("rolename"),
                           "acls": sorted(({"acltype": a.get("acltype"), "topic": a.get("topic"),
                                            "allow": a.get("allow")} for a in r.get("acls") or []
                                           if isinstance(a, dict)),
                                          key=lambda a: (str(a["acltype"]), str(a["topic"])))}
        return out


def _tls_context(ca_file: str | None):
    import ssl

    ctx = ssl.create_default_context(cafile=ca_file)
    ctx.check_hostname = True
    ctx.verify_mode = ssl.CERT_REQUIRED
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    return ctx


class PahoTransport:
    """The wire over paho-mqtt (MQTT 3.1.1): one short session per request with the admin login, serialised by a
    lock. The password is read from ``credential_file`` at every request, never kept, never logged."""

    def __init__(self, url, login: str, credential_file: str, ca_file: str | None = None, *,
                 timeout_s: float = REQUEST_TIMEOUT_S, log: logging.Logger = LOG, client_id: str | None = None) -> None:
        self.url, self.login, self.credential_file, self.ca_file = url, login, credential_file, ca_file
        self.timeout_s, self.log = timeout_s, log
        # The MQTT client id: the login unless given. A second process beside the serving core (the operator
        # command) must use another one, or the broker would take the session over and cut the service's request.
        self.client_id = client_id or login
        self._lock = threading.Lock()

    def request(self, payload: bytes, correlation: str) -> bytes:
        import paho.mqtt.client as mqtt

        from ..config import ConfigError, read_secret_file

        try:
            password = read_secret_file(self.credential_file, what="broker_admin.credential_file").decode("utf-8")
        except (ConfigError, UnicodeDecodeError):
            raise BrokerAdminError("transport", "broker_admin.credential_file is unreadable") from None
        got: list[bytes] = []
        subscribed, answered, connected = threading.Event(), threading.Event(), threading.Event()
        refused: list[str] = []

        def on_connect(_c, _u, _f, rc, _p):  # type: ignore[no-untyped-def]
            if rc.is_failure:
                refused.append(str(rc))
            connected.set()

        def on_message(_c, _u, msg):  # type: ignore[no-untyped-def]
            try:
                rs = json.loads(bytes(msg.payload))["responses"]
                if any(isinstance(r, dict) and r.get("correlationData") == correlation for r in rs):
                    got.append(bytes(msg.payload))
                    answered.set()
            except (ValueError, KeyError, TypeError):
                pass  # another administrator's answer

        with self._lock:
            c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=self.client_id, protocol=mqtt.MQTTv311,
                            clean_session=True, transport="websockets" if self.url.websocket else "tcp")
            c.username_pw_set(self.login, password)
            del password
            if self.url.websocket:
                c.ws_set_options(path=self.url.path)
            if self.url.tls:
                c.tls_set_context(_tls_context(self.ca_file))
            c.on_connect, c.on_message = on_connect, on_message
            c.on_subscribe = lambda *_a: subscribed.set()
            try:
                c.connect(self.url.host, self.url.port, 30)
                c.loop_start()
                if not connected.wait(self.timeout_s) or refused:
                    raise BrokerAdminError("transport", "the broker refused or did not answer the admin session")
                c.subscribe(RESPONSE_TOPIC, 1)
                if not subscribed.wait(self.timeout_s):
                    raise BrokerAdminError("transport", "the response topic could not be subscribed")
                c.publish(COMMAND_TOPIC, payload, 1)
                if not answered.wait(self.timeout_s):
                    raise BrokerAdminError("transport", "no answer to the command")
            except OSError:
                raise BrokerAdminError("transport", "the broker could not be reached") from None
            finally:
                try:
                    c.disconnect()
                except Exception:  # noqa: BLE001
                    pass
                try:
                    c.loop_stop()
                except AttributeError:  # paho's thread ended between loop_stop's check and its join: it is stopped
                    pass
        return got[0]


class DeviceEnrolment:
    """The device lifecycle hook: a completed enrolment creates the device's broker login and role; a removed or
    revoked device has them deleted. ``password_for(device_uid, node_key)`` is the enrolment path's supplier of the
    login's password (``generate_password`` is its usual source); the core stores nothing of it."""

    def __init__(self, admin: BrokerAdmin, password_for: Callable[[str, str], str] | None, log: logging.Logger = LOG) -> None:
        self.admin, self.password_for, self.log = admin, password_for, log

    @staticmethod
    def login_of(node_key: str) -> str:
        """contracts/broker/v1, roles.device: ``mecon-<node8>``, the first 4 bytes of the node key as 8 hex digits."""
        return "mecon-" + node_key[:8]

    def ensure(self, device_uid: str, node_key: str) -> str:
        """Make sure the device's broker client exists with its own role: ``"present"`` when it does (nothing is
        written), ``"created"`` when it was made now (an orphan role left by a create that stopped half-way is
        deleted first). Raises ``BrokerAdminError``: ``client_id_collision`` when the login is held with other roles,
        ``no_password_source`` when the client must be created and there is no password source, or the port's own
        refusal. This is the one step both enrolment and ``broker ensure-client`` run."""
        login = self.login_of(node_key)
        held = self.admin.get_device(device_uid, login)
        if held is not None:
            if role_name(device_uid) in held["roles"]:
                return "present"
            names = ", ".join(str(r) for r in held["roles"]) or "no role"
            raise BrokerAdminError("client_id_collision", f"{login} is held with role(s) {names}")
        if self.password_for is None:
            raise BrokerAdminError("no_password_source", "there is no source for the login's password")
        password = self.password_for(device_uid, node_key)
        try:
            self.admin.create_device(device_uid, login, password)
        except BrokerAdminError as e:
            if e.code != "already_exists":
                raise
            # The create's probe found the client or the role. Read the client back once more before deleting
            # anything: a client created between the first read and the probe is live, and deleting it would lock
            # the device out of its own login.
            held = self.admin.get_device(device_uid, login)
            if held is not None:
                if role_name(device_uid) in held["roles"]:
                    return "present"
                names = ", ".join(str(r) for r in held["roles"]) or "no role"
                raise BrokerAdminError("client_id_collision", f"{login} is held with role(s) {names}")
            try:  # an orphan role of a create that stopped half-way: there is no client beside it to delete
                self.admin.delete_device(device_uid, login)
            except BrokerAdminError as d:
                if d.code not in ("delete_failed", "not_found"):
                    raise  # the create that follows says whether the role is gone
            self.admin.create_device(device_uid, login, password)
        return "created"

    def enrolled(self, device_uid: str, node_key: str) -> bool:
        """Ensure the device's broker client. Never raises: a refusal is logged by name and returns False (the
        enrolment is committed already and is not undone by the broker)."""
        try:
            self.ensure(device_uid, node_key)
            return True
        except BrokerAdminError as e:
            self.log.error("broker administration for a device: %s", e.code,
                           extra={"device_uid": device_uid, "login": self.login_of(node_key), "reason": e.code})
            return False

    def remove_login(self, device_uid: str, node_key: str) -> str:
        """Delete the device's broker client and role (for a removed or revoked device). ``"removed"`` when both are
        gone, also when the broker already had neither (``not_found``); otherwise the failure's code (``transport``,
        ``delete_failed``, ...), logged. Never raises."""
        try:
            self.admin.delete_device(device_uid, self.login_of(node_key))
        except BrokerAdminError as e:
            if e.code != "not_found":
                self.log.error("broker administration for a device: %s", e.code,
                               extra={"device_uid": device_uid, "login": self.login_of(node_key), "reason": e.code})
                return e.code
        return "removed"

    def removed(self, device_uid: str, node_key: str) -> bool:
        """``remove_login`` as a yes or no: True when the client and role are gone."""
        return self.remove_login(device_uid, node_key) == "removed"
