"""One ``lora_relay`` delivery through its gateway: the ``rf.request`` that carries it and the gateway's own answer
(contracts/device-dispatch/v1, sections 7.4 to 7.7). Internal to the jobs module.

**What goes out.** The target's stored signed bytes, unchanged, as the ``message`` of an ``rf.request`` to the target's
node key. The gateway verifies requests as any device does, so the ``rf.request`` is a request of its own: signed for
the gateway, with a new request id and the gateway's next job number, both stored with the delivery (``jobs_relays``)
in the transaction that creates it. A delivery has one ``rf.request`` for good; another try is another delivery.

**What comes back** (``answer``) is a relay answer, never a device result: it is read only when the gateway signed it and
it names that request id and job number, and it moves the delivery alone. An answer that does not say whether anything
was transmitted (``failed``, or an ``ok`` without its result) is dropped: the delivery stays open to its deadline.
"""
from __future__ import annotations

import sqlite3
from typing import TYPE_CHECKING

from . import dispatch
from .signer import JOB_ID_MAX, SignerRefused

if TYPE_CHECKING:
    from .routes import RouteTx

RELAY = "relay"  # the transport name of a delivery handed to a gateway (``jobs_handovers``)
OP = "rf.request"
BUSY_S = 30  # the wait when a busy gateway names none
WAIT_MAX_S = 3600  # the duty window is an hour: no gateway is waited for longer
REPLAY_S = 1  # the gateway's mark was above our number: the next number is, so the next try may go at once


def ask(rt: RouteTx, delivery: int, u: dict, gateway: str) -> dict:
    """Number, sign and store the ``rf.request`` of a new delivery: what the caller hands to the gateway's link."""
    target = rt.reach.device(u["device"])
    if target is None or not target.get("node_key"):
        raise SignerRefused("unknown_device", u["device"])
    seq, number = rt.next_request(), rt.next_number(gateway)
    wire = rt.signer.sign(gateway, f"rq-{seq}", number,
                          {"op": OP, "args": {"to": target["node_key"], "message": u["bytes"]}})
    rt.c.execute("INSERT INTO jobs_relays (delivery_seq, gateway, request_seq, job_number) VALUES (?, ?, ?, ?)",
                 (delivery, gateway, seq, number))
    return {"gateway": gateway, "request_id": f"rq-{seq}", "bytes": wire}


def asked(conn: sqlite3.Connection, request_seq: int) -> tuple[int, str, int] | None:
    """(delivery, gateway, job number) of the ``rf.request`` with this request id, or None when it is another's."""
    return conn.execute("SELECT delivery_seq, gateway, job_number FROM jobs_relays WHERE request_seq = ?",
                        (request_seq,)).fetchone()


def _positive(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and 1 <= v < JOB_ID_MAX


def answer(r: dict) -> tuple[str, int | None, str | None] | None:
    """The gateway's answer as (relay answer, wait_s, code), or None when it does not say what became of the bytes."""
    status, error = r["status"], r.get("error")
    if status == "ok":
        return ("relay_accepted", None, None) if r.get("relayed") is True else None
    if status == "busy":
        wait = r.get("wait_s")
        return "relay_busy", min(wait, WAIT_MAX_S) if _positive(wait) else BUSY_S, None
    if status == "refused" and error == "replay" and _positive(r.get("mark")):
        return "relay_busy", REPLAY_S, None
    if status == "invalid" and error == "too-large":
        return "relay_refused", None, "too-large"
    if status == "unknown-op":
        return "relay_refused", None, "unknown-op"
    if status in ("refused", "invalid", "unsupported-version"):
        return "relay_refused", None, "not-eligible"
    return None


def correlates(gateway: str, request_seq: int, number: int, r: dict) -> bool:
    return dispatch.correlates(gateway, f"rq-{request_seq}", number, r)
