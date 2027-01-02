"""The parts of the device dispatch contract (contracts/device-dispatch/v1) the job lifecycle needs: typed commands
checked against the catalogue, correlation of a device result to a request, what an answer means for a command, and
the dispositions of one attempt. The job store and the dispatcher's routes (``routes``) both build on it.
"""
from __future__ import annotations

import re

from . import schema
from .catalogue import OPS, numbered

UPDATE_OP = "deployment.authority_update"  # the un-numbered, unsigned ops (device-dispatch/v1, section 1.1)
RECORD_OP = "deployment.get"
_DEPLOYMENT = re.compile(r"[0-9a-f]{32}")
_CODE = re.compile(r"[a-z][a-z0-9_-]{0,63}")  # an error code of the device
ANSWER_STATUSES = ("ok", "refused", "invalid", "unknown-op", "unsupported-version", "busy", "failed")
# Each error code and the one status it may come with.
ERROR_CODES = {"replay": "refused", "duplicate": "failed", "job-open": "busy", "unknown-job": "failed"}
_ERROR_KINDS = {"replay": "replay", "duplicate": "duplicate", "job-open": "job_open", "unknown-job": "unknown_job"}
JOB_STATES = {
    "open": ("accepted", "progress", "awaiting-confirm"),
    "final_success": ("applied", "confirmed"),
    "final_failure": ("reverted", "failed"),
    "cancelled": ("cancelled",),
    "unknown": ("unknown",),
}
MESSAGE_STATES = ("queued", "duty-held", "transmitted", "acked", "timed-out")
PACKET_OUTCOMES = ("transmitted", "expired", "failed", "unknown")


def validate_command(command: object, role: str | None, by: str = "caller") -> str | None:
    """None when the command is valid for a device of ``role``; else the reason (``unknown_op``, ``internal_op``,
    ``wrong_role``, ``invalid_args``), checked in that order. ``by`` is ``caller`` or ``backend``."""
    entry = OPS.get(command.get("op")) if isinstance(command, dict) and isinstance(command.get("op"), str) else None
    if entry is None:
        return "unknown_op"
    if entry["internal"] and by != "backend":
        return "internal_op"
    if role not in entry["roles"]:
        return "wrong_role"
    if sorted(command) != ["args", "op"] or not schema.valid(entry["args"], command["args"]):
        return "invalid_args"
    return None


def cancellable(op: str, state: object) -> bool:
    """A ``job.cancel`` still has something to cancel only in the states the op lists."""
    entry = OPS.get(op)
    return entry is not None and state in entry["cancellable_states"]


def status_read(op: str) -> str:
    return OPS[op]["status_read"]


def un_numbered(op: object) -> bool:
    """The op is delivered as one plain request with no job number (device-dispatch/v1, section 1.1)."""
    return isinstance(op, str) and op in OPS and not numbered(op)


def correlates(device: str, request_id: str, job_number: int | None, result: dict, op: str | None = None) -> bool:
    """A result belongs to a request only when signed by its device and naming its request id and its job number. A
    request of an un-numbered op (``op`` given) has no job number: its result belongs to it only when it also names
    that op and carries no job number (section 3)."""
    signed_by = result.get("signed_by")
    same = isinstance(signed_by, str) and signed_by == device and result.get("request_id") == request_id
    if op is not None:
        return same and result.get("op") == op and result.get("job_number") is None
    return same and _same_number(result.get("job_number"), job_number)


def _same_number(a: object, b: object) -> bool:
    return (a is None and b is None) or (isinstance(a, int) and not isinstance(a, bool) and a == b)


def classify(r: dict, command: dict, deliveries: int = 1) -> str | None:
    """What a well-formed answer means for the command, or None for an answer the contract does not allow.
    ``deliveries`` is how many times the request may have reached the device."""
    status = r.get("status")
    if status not in ANSWER_STATUSES:
        return None
    if un_numbered(command["op"]):
        return _classify_un_numbered(r, command["op"], status, deliveries)
    error = r.get("error")
    extras = "outcome" in r or "duty_held" in r
    if error is not None:
        if (ERROR_CODES.get(error) != status or "state" in r or extras
                or (error == "replay") != ("mark" in r)):
            return None
        if error == "replay" and not (isinstance(r["mark"], int) and not isinstance(r["mark"], bool)
                                      and 0 <= r["mark"] < 2 ** 32 - 1):
            return None
        return _ERROR_KINDS[error]
    if "mark" in r:
        return None
    if status != "ok":
        if "state" in r or extras:
            return None
        return "busy" if status == "busy" else "failed" if status == "failed" else "nothing_ran"
    op, args = command["op"], command["args"]
    st = r.get("state")
    if op == "message.send":
        if extras:
            return None
        if st == "unknown":
            return "unknown_state"
        if st not in MESSAGE_STATES:
            return None
        if st == "acked" and args["kind"] != "direct":
            return None
        if st == "transmitted":
            return "open" if args["kind"] == "direct" else "final_success"  # a channel has no ACK to wait for
        if st == "acked":
            return "final_success"
        return "open"  # queued, duty-held and timed-out: a late ACK can still follow a time-out
    if "duty_held" in r and not (op == "packet.transmit" and st == "accepted"):
        return None
    if "outcome" in r and not (op == "packet.transmit" and st == "applied"):
        return None
    if op == "packet.transmit" and st == "applied":
        outcome = r.get("outcome")
        if outcome not in PACKET_OUTCOMES:
            return None
        return "final_success" if outcome == "transmitted" else "unknown_state" if outcome == "unknown" \
            else "final_failure"
    for kind, states in JOB_STATES.items():
        if st in states:
            return "unknown_state" if kind == "unknown" else kind
    return None


def well_formed_record(d: object) -> bool:
    """The device's Deployment record as an answer gives it (section 1.1): ``state`` alone, or, for a provisioned
    device, with the Deployment, the authority epoch and the authority revision it holds."""
    if not isinstance(d, dict):
        return False
    if d.get("state") != "provisioned":
        return d in ({"state": "none"}, {"state": "corrupt"})
    dep = d.get("deployment_id")
    return (set(d) == {"state", "deployment_id", "authority_epoch", "authority_revision"}
            and isinstance(dep, str) and _DEPLOYMENT.fullmatch(dep) is not None
            and all(isinstance(d[k], int) and not isinstance(d[k], bool) and 1 <= d[k] <= 0xFFFFFFFF
                    for k in ("authority_epoch", "authority_revision")))


def _classify_un_numbered(r: dict, op: str, status: str, deliveries: int) -> str | None:
    """The answer to an un-numbered op (device-dispatch/v1, section 1.1). The status decides, and the
    code is only recorded. ``ok`` is final. ``failed`` can follow the device's write, so it proves neither way. A
    refusal proves nothing ran only when the request was delivered once: a device that applied an earlier delivery
    refuses the same rotations. ``deployment.get`` changes nothing, so its refusal and its failure prove nothing ran
    however often it was delivered, and its ``ok`` must carry the device's record."""
    if any(k in r for k in ("state", "mark", "outcome", "duty_held")):
        return None
    error = r.get("error")
    if error is not None and not (status != "ok" and isinstance(error, str) and _CODE.fullmatch(error)):
        return None
    if "deployment" in r and not (status == "ok" and well_formed_record(r["deployment"])):
        return None
    if status == "ok":
        return "final_success" if op != RECORD_OP or "deployment" in r else None
    if status == "busy":
        return "busy"
    if op == RECORD_OP:
        return "nothing_ran"
    return "unknown_state" if status == "failed" or deliveries > 1 else "nothing_ran"


def new_dispositions() -> dict:
    return {"signed": None, "transport_accepted": None, "device_answered": None, "rf_transmitted": None,
            "acked": None}


def apply_result(dispositions: dict, r: dict, at: str) -> None:
    """Record a correlated, well-formed answer on an attempt's dispositions (in place)."""
    d = dispositions
    state = r.get("state")
    if state == "transmitted" or (state == "applied" and r.get("outcome") == "transmitted"):
        n = r.get("rf_count")
        n = n if isinstance(n, int) and not isinstance(n, bool) and n >= 1 else 1
        rf = d["rf_transmitted"]
        d["rf_transmitted"] = ({"count": rf["count"] + n, "first_at": rf["first_at"], "last_at": at} if rf
                               else {"count": n, "first_at": at, "last_at": at})
    if state == "acked" and d["acked"] is None:
        d["acked"] = at
    d["device_answered"] = {"status": r["status"], "error": r.get("error"), "state": state,
                            "outcome": r.get("outcome"), "duty_held": r.get("duty_held") is True, "at": at}
