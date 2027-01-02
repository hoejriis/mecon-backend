"""The job store's ``Authority`` and ``Reach`` ports filled in from the devices module. Internal to the jobs module.

Every answer is read on the store's own connection, inside the transaction of the operation that asks, so it is the
database's state at that moment: nothing is cached between calls, and a device moved to another fleet, revoked, or
unassigned between two deliveries is seen at the second.

**Authority** (contracts/job-lifecycle/v1, section 8): the three checks, folded into ``allowed``.
- *The caller's right on the device:* the caller is an account that is the device's fleet owner or its assigned user
  now (the devices module's principals view, so only an ``active`` account counts), or the Backend itself
  (``BACKEND``), for its own reads and cancels. A fleet member with no assignment, an Instance Admin who does not own
  the fleet, and any other account have no right.
- *The device's fleet membership:* the right is read through the device's fleet as the table holds it now, so a
  device that left the caller's fleet leaves the caller's reach at once.
- *The blocked flag:* a device whose lifecycle is not ``active`` (``revoked`` or ``lost``) is blocked, for every
  caller, the Backend included.
``role`` is the device's role from its record (any lifecycle), or None for a device the Backend does not know.

**Reach** (contracts/device-dispatch/v1, section 7.2):
- ``fleet``, ``role``: the device's record now.
- ``state``: ``active`` for an active record; ``revoked`` for a ``revoked`` or ``lost`` one. This core has no
  ``contested`` or ``removed`` record: a device that is not in the table is unknown (None).
- ``online``: the devices module's presence rule (its last live status said online, and a device's own status is at
  most ``PRESENCE_STALE_S`` old). Nothing in the core receives a status yet, so until the broker transport records
  one every device is offline.
- ``node_key``: the node key the device proved at its enrolment (``devices_identities``), or None for a device with
  no enrolment on record. No Reader session is linked to a device yet, so ``reader_bridge`` is still never eligible.
- ``owners`` (every active fleet owner), ``owner`` (the sole owner, or None when the fleet has several) and
  ``assigned`` (the active assigned user, or None).
- ``sessions``: none. The core has no Reader session linked to a device yet.
- ``gateways``: the other devices of the target's fleet now, in a random order (a given ``shuffle`` in the tests).
  Eligibility is the route rules', checked at each delivery.

**DeviceIds** (contracts/broker/v1, "Topics and ACLs"): every enrolled device whose credentials are live, the core's
device id to the device's own id on the topics, as its enrolment stored it (``devices.topic_ids``), read now.

**Verifier**: a ``resp`` envelope opened with the node key the device proved at its enrolment. The signature is the
firmware's result signature (contracts/device-management/v1: Ed25519 over ``MECON-UPLINK-v1``, 0x00, ``result``, 0x00
and the envelope's bytes without its trailing ``usig`` member, exactly as received); anything that does not verify
with that device's own key is None. The envelope's members are then read as the dispatch result
(contracts/device-dispatch/v1, ``result.schema.json``): ``id`` is the request id, ``job_id`` the job number, ``status``
the device's answer, ``error`` (beside ``status``) its error code, and ``state``, ``mark``, ``epoch``, ``outcome``,
``duty_held``, ``rf_count`` and ``data`` are read from ``result``; ``boot`` is the boot counter the device signed
(``usig_boot``). The answer to a ``device.reboot`` is an empty result (the firmware's ``device.reboot.result.json``): it
is read as the state ``accepted``, the device's acknowledgement. The answer to a ``hello`` names no job: it is opened as
``hello`` with its boot counter, which must be the one it was signed under (``epoch``), and nothing else of it. **That mapping is this core's reading, not a
contract's:** no contract in this repository says where a firmware answer carries its job state, its replay mark or
its epoch. An event (``ev``) is not opened: the signed bytes of an event are not specified here either. Both are
contract gaps to settle before the broker transport runs on real devices.
"""
from __future__ import annotations

import json
import random
import re
import sqlite3
from collections.abc import Callable

from ..devices import api as devices_api
from .dispatch import RECORD_OP, un_numbered
from .ports import BACKEND, Clock
from .returns import is_boot

RIGHTS = ("fleet_owner", "assigned_user")


class DeviceAuthority:
    def __init__(self, conn: sqlite3.Connection, clock: Clock) -> None:
        self.conn, self.clock = conn, clock

    def role(self, device: str) -> str | None:
        rec = devices_api.device_facts(self.conn, device, int(self.clock()))
        return None if rec is None else rec["role"]

    def allowed(self, caller: str, device: str) -> bool:
        rec = devices_api.device_facts(self.conn, device, int(self.clock()))
        if rec is None or rec["lifecycle"] != "active":
            return False
        if caller == BACKEND:
            return True
        return self.conn.execute(
            "SELECT 1 FROM devices_v_principals WHERE account_id = ? AND device_id = ? AND principal IN (?, ?) "
            "LIMIT 1", (caller, device, *RIGHTS)).fetchone() is not None


class DeviceReach:
    def __init__(self, conn: sqlite3.Connection, clock: Clock,
                 shuffle: Callable[[list], None] | None = None) -> None:
        self.conn, self.clock = conn, clock
        self.shuffle = shuffle if shuffle is not None else random.SystemRandom().shuffle

    def device(self, device: str) -> dict | None:
        rec = devices_api.device_facts(self.conn, device, int(self.clock()))
        if rec is None:
            return None
        owners = rec["owners"]
        ident = devices_api.device_identity(self.conn, device)
        return {"fleet": rec["fleet"], "role": rec["role"], "node_key": None if ident is None else ident["node_key"],
                "state": "active" if rec["lifecycle"] == "active" else "revoked", "online": rec["online"],
                "owners": list(owners), "owner": owners[0] if len(owners) == 1 else None,
                "assigned": rec["assigned"]}

    def sessions(self) -> list[dict]:
        return []

    def gateways(self, device: str) -> list[str]:
        rec = devices_api.device_record(self.conn, device)
        if rec is None:
            return []
        order = [d for d in devices_api.fleet_devices(self.conn, rec[0]) if d != device]
        self.shuffle(order)
        return order


Read = Callable[[Callable[[sqlite3.Connection], object]], object]


class DeviceTopicIds:
    """``DeviceIds`` from the devices module. ``read(fn)`` runs ``fn`` on a connection to the core file, now."""

    def __init__(self, read: Read) -> None:
        self.read = read

    def topic_ids(self) -> dict[str, str]:
        return dict(self.read(devices_api.topic_ids))  # type: ignore[call-overload]


REQUEST_ID = re.compile(r"rq-[1-9][0-9]{0,18}")
STATUSES = ("ok", "refused", "invalid", "unknown-op", "unsupported-version", "busy", "failed")
FROM_RESULT = ("state", "mark", "epoch", "outcome", "duty_held", "rf_count", "data")


def _live_identity(c: sqlite3.Connection, device: str) -> dict | None:
    """What a device proved at its enrolment, while its credentials are accepted: nothing a revoked, lost or removed
    device says is opened."""
    record = devices_api.device_record(c, device)
    return devices_api.device_identity(c, device) if record is not None and record[1] == "active" else None


class DeviceVerifier:
    """``Verifier`` from the devices module: a ``resp`` envelope opened with the device's own enrolled node key, while
    the device's credentials are accepted (nothing a revoked, lost or removed device says is opened)."""

    def __init__(self, read: Read) -> None:
        self.read = read

    def open(self, device: str, payload: bytes) -> dict | None:
        try:
            raw = payload.decode("utf-8")
        except (UnicodeDecodeError, AttributeError):
            return None
        ident = self.read(lambda c: _live_identity(c, device))
        if not isinstance(ident, dict):
            return None
        env = devices_api.open_signed_result(raw, ident["node_key"])
        if env is None or "ev" in env or env.get("v") != 1 or isinstance(env.get("v"), bool):
            return None
        rid, job, status = env.get("id"), env.get("job_id"), env.get("status")
        boot, inner = env.get("usig_boot"), env.get("result")
        if env.get("op") == "hello":
            if status != "ok" or "job_id" in env or not (isinstance(rid, str) and REQUEST_ID.fullmatch(rid)) \
                    or not isinstance(inner, dict) or not is_boot(boot) or inner.get("epoch") != boot:
                return None
            return {"signed_by": device, "request_id": rid, "job_number": None, "status": status, "hello": True,
                    "boot": boot}
        # An un-numbered op (device-dispatch/v1, section 1.1) is answered with the op it names and no job number.
        unnumbered = job is None and un_numbered(env.get("op"))
        if not (isinstance(rid, str) and REQUEST_ID.fullmatch(rid)) or status not in STATUSES \
                or not (unnumbered or (isinstance(job, int) and not isinstance(job, bool) and 1 <= job <= 0xFFFFFFFF)):
            return None
        out: dict = {"signed_by": device, "request_id": rid, "status": status}
        if unnumbered:
            out["op"] = env["op"]
        else:
            out["job_number"] = job
        if env.get("op") == "rf.request":  # a gateway's own answer: it names no job state (``jobs.relay``)
            inner = inner if isinstance(inner, dict) else {}
            out.update({k: inner[k] for k in ("wait_s", "mark") if k in inner})
            if "error" in env:
                out["error"] = env["error"]
            if status == "ok" and all(type(inner.get(k)) is int for k in ("xid", "frames")):
                out["relayed"] = True
            json.dumps(out)
            return out
        if is_boot(boot) and not unnumbered:
            out["boot"] = boot
        # An un-numbered op's result is the device's Deployment record: its ``state`` is the record's, not a job's.
        if unnumbered and status == "ok":
            record = devices_api.deployment_record(inner)
            if record is not None:
                out["deployment"] = record
            elif env["op"] == RECORD_OP:
                return None  # a read that gives no record answers nothing
        if isinstance(inner, dict) and not unnumbered:
            out.update({k: inner[k] for k in FROM_RESULT if k in inner})
        if env.get("op") == "device.reboot" and status == "ok" and inner == {}:
            out["state"] = "accepted"
        if "error" in env:
            out["error"] = env["error"]
        if not unnumbered and ((status == "ok") != ("state" in out) or (status == "ok" and "error" in out)):
            return None
        json.dumps(out)  # only plain values leave here
        return out
