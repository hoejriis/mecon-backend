"""Device dispatch routes: contracts/device-dispatch/v1, sections 2, 3 and 7, on SQLite. Internal to the jobs module.

A **request** is one signed device request (an attempt or a control of the job store, or a request the dispatcher
signs itself) with its own dispatch facts: its dispositions (section 2), how it ended (``nothing_ran`` or
``device_final``) and its **deliveries**, one per route used (section 7.8). The rules held here and in the schema
(migration step 2):

- **Route choice per delivery** (7.4): ``direct`` while the target's own link is up; else ``reader_bridge`` through a
  Reader session of the target's owner or assigned user whose link proved the target's node key; else, for a
  relayable op only, ``lora_relay`` through the named gateway or the first gateway of the ``Reach`` port's order that
  is eligible, out of its relay wait, within its hourly budget and has not refused this request. A named gateway is
  never replaced: when it is not eligible the delivery is refused ``ineligible``. With no route the delivery waits
  ``no_route`` and nothing is sent.
- **Eligibility per delivery** (7.2): the ``Reach`` port is asked at every delivery and every sweep, never cached.
  A gateway must be of the target's fleet, ``active``, online, of a relay role and not the target itself.
- **Relay answers are not device results** (7.5): ``relay_accepted`` sets ``transport_accepted``; ``relay_busy`` and
  ``relay_refused`` settle the delivery. None of them touches ``device_answered`` or how the request ended.
- **No second route while a delivery is open** (7.6): another delivery only once the current one is settled; a route
  change hands over the identical stored bytes, request id and job number. A delivery is settled
  ``deadline_passed`` at its deadline, ``ineligible`` when its route turned ineligible before a transport took it,
  and ``device_answered`` by the target's own correlated answer from any route.
- **Duty cycle** (7.7): a gateway is not asked again before its ``wait_s`` ends, and not beyond its hourly budget.
- **Send safety:** bytes are signed once and stored before the first delivery. A request is not delivered again once
  it ended or once any device answer other than a plain ``busy`` arrived (it may mean it ran).
"""
from __future__ import annotations

import json
import re
import sqlite3
from dataclasses import dataclass
from datetime import UTC, datetime

from . import dispatch, relay
from .catalogue import CATALOGUE, OPS
from .ports import Reach, Signer

ROUTE_KINDS = ("direct", "reader_bridge", "lora_relay")
RELAY_ANSWERS = ("relay_accepted", "relay_busy", "relay_refused")
RELAY_REFUSAL_CODES = ("too-large", "unknown-op", "not-eligible")
SETTLE_REASONS = ("device_answered", "relay_busy", "relay_refused", "ineligible", "deadline_passed")
PLAIN_READS = ("job.get", "message.get")
BUDGET_WINDOW_S = 3600
# Section 7.6: an answer that proves nothing ran, or one that ends the request with the device's word. Any other
# answer (an open state, a plain busy, duplicate, unknown-job) leaves the request standing.
ENDS = {"nothing_ran": "nothing_ran", "replay": "nothing_ran", "job_open": "nothing_ran",
        "final_success": "device_final", "final_failure": "device_final", "cancelled": "device_final",
        "unknown_state": "device_final", "failed": "device_final"}
_REQ_ID = re.compile(r"rq-([1-9][0-9]{0,17})")
_DLV_ID = re.compile(r"dlv_([1-9][0-9]{0,17})")
_NAME = re.compile(r"[a-z0-9_-]{1,64}")
_MSG = re.compile(r"msg_([1-9][0-9]{0,9})")


@dataclass(frozen=True)
class RouteSettings:
    """Section 7.6 and 7.7: the deadline per route kind and a gateway's hourly relay budget."""
    direct_deadline_s: int = 60
    bridge_deadline_s: int = 60
    relay_deadline_s: int = 120
    relay_budget_per_hour: int = 6

    def deadline(self, kind: str) -> int:
        return {"direct": self.direct_deadline_s, "reader_bridge": self.bridge_deadline_s,
                "lora_relay": self.relay_deadline_s}[kind]


ROUTE_DEFAULTS = RouteSettings()


def iso(t: int | None) -> str | None:
    return None if t is None else datetime.fromtimestamp(t, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def canon(v: object) -> str:
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _is_int(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def relayable(op: str) -> bool:
    """Section 7.3: only an op whose catalogue entry opts in may go over ``lora_relay``."""
    entry = OPS.get(op)
    return entry is not None and entry["relay"] is True


def well_formed(r: object) -> bool:
    """The parts of ``result.schema.json`` that ``dispatch.classify`` does not read: ids and counts in range."""
    if not isinstance(r, dict):
        return False
    n = r.get("job_number")
    if n is None:  # an un-numbered op's answer names its op instead of a job number (section 1.1)
        if not isinstance(r.get("op"), str):
            return False
    elif not (_is_int(n) and 1 <= n <= 4294967295):
        return False
    if "rf_count" in r and not (_is_int(r["rf_count"]) and r["rf_count"] >= 1):
        return False
    if "epoch" in r and not (_is_int(r["epoch"]) and r["epoch"] >= 0):
        return False
    if "data" in r and not (isinstance(r["data"], str) and len(r["data"]) <= 200):
        return False
    return True


# -- section 7.2: who may carry a request, asked of the port before each delivery ------------------------------------

def direct_up(reach: Reach, device: str) -> bool:
    d = reach.device(device)
    return d is not None and d.get("online") is True


def bridge_ok(reach: Reach, session: dict | None, device: str) -> bool:
    """The session is online, its account is the target's owner or assigned user, and the device on its link proved
    the target's node key."""
    d = reach.device(device)
    if session is None or d is None or session.get("online") is not True:
        return False
    account = session.get("account")
    owners = d.get("owners", [d.get("owner")])  # a fleet may have several owners; any of them qualifies
    if account is None or (account not in owners and not (d.get("assigned") is not None
                                                          and account == d.get("assigned"))):
        return False
    return d.get("node_key") is not None and session.get("link_node_key") == d.get("node_key")


def bridge_for(reach: Reach, device: str) -> dict | None:
    return next((s for s in reach.sessions() if bridge_ok(reach, s, device)), None)


def relay_eligible(reach: Reach, gateway: str, device: str) -> bool:
    """A gateway of the target's own fleet, enrolled and active, online on its own link, of a relay role, and not the
    target itself."""
    if gateway == device:
        return False
    gw, d = reach.device(gateway), reach.device(device)
    if gw is None or d is None:
        return False
    if gw.get("fleet") is None or gw.get("fleet") != d.get("fleet"):
        return False
    if gw.get("state") != "active":
        return False
    if gw.get("online") is not True:
        return False
    return gw.get("role") in CATALOGUE["relay_roles"]


# -- the requests and their deliveries, inside one transaction -------------------------------------------------------

_REQ_COLUMNS = ("request_seq, device, command, via, job_number, plain_read, owner, job_seq, bytes, signed_at, "
                "dispositions, ended")
_DLV_COLUMNS = ("seq, request_seq, kind, via, reader, at, deadline, relay_answer, relay_wait_s, relay_code, relay_at, "
                "transport_accepted, settled, settled_at")


def _bump(conn: sqlite3.Connection, name: str) -> int:
    conn.execute("UPDATE jobs_dispatch_counters SET value = value + 1 WHERE name = ?", (name,))
    return conn.execute("SELECT value FROM jobs_dispatch_counters WHERE name = ?", (name,)).fetchone()[0]


def delivery_view(d: dict) -> dict:
    """Section 7.8, ``schemas/delivery.schema.json``."""
    relay = None if d["relay_answer"] is None else {"answer": d["relay_answer"], "wait_s": d["relay_wait_s"],
                                                     "code": d["relay_code"]}
    return {"id": f"dlv_{d['seq']}", "route": {"kind": d["kind"], "via": d["via"]}, "at": iso(d["at"]),
            "relay": relay, "transport_accepted": iso(d["transport_accepted"]), "deadline": iso(d["deadline"]),
            "settled": d["settled"]}


class RouteTx:
    """The route rules over one connection at one clock reading, inside a transaction its caller holds (the
    dispatcher's own, or one operation of the job store)."""

    def __init__(self, conn: sqlite3.Connection, now: int, reach: Reach, signer: Signer,
                 settings: RouteSettings = ROUTE_DEFAULTS) -> None:
        """``links``, when a caller sets it, are the gateways whose own link it can reach now: only ``lora_relay`` through
        one of them is chosen then, and each delivery comes with the ``rf.request`` that carries it (``relay``)."""
        self.c, self.now, self.reach, self.signer, self.cfg = conn, now, reach, signer, settings
        self.out: list[dict] = []
        self.links: frozenset[str] | None = None

    # -- loading -------------------------------------------------------------------------------------------------------

    def request(self, seq: int) -> dict | None:
        row = self.c.execute(f"SELECT {_REQ_COLUMNS} FROM jobs_requests WHERE request_seq = ?", (seq,)).fetchone()
        if row is None:
            return None
        keys = [k.strip() for k in _REQ_COLUMNS.split(",")]
        u = dict(zip(keys, row))
        u["command"] = json.loads(u["command"])
        u["dispositions"] = json.loads(u["dispositions"])
        return u

    def find(self, request_id: object) -> dict | None:
        m = _REQ_ID.fullmatch(request_id) if isinstance(request_id, str) else None
        return None if m is None else self.request(int(m.group(1)))

    def save(self, u: dict) -> None:
        self.c.execute("UPDATE jobs_requests SET dispositions = ?, ended = ? WHERE request_seq = ?",
                       (canon(u["dispositions"]), u["ended"], u["request_seq"]))

    def deliveries(self, seq: int) -> list[dict]:
        keys = [k.strip() for k in _DLV_COLUMNS.split(",")]
        return [dict(zip(keys, r)) for r in self.c.execute(
            f"SELECT {_DLV_COLUMNS} FROM jobs_deliveries WHERE request_seq = ? ORDER BY seq", (seq,))]

    def delivery(self, delivery_id: object) -> dict | None:
        m = _DLV_ID.fullmatch(delivery_id) if isinstance(delivery_id, str) else None
        if m is None:
            return None
        keys = [k.strip() for k in _DLV_COLUMNS.split(",")]
        row = self.c.execute(f"SELECT {_DLV_COLUMNS} FROM jobs_deliveries WHERE seq = ?", (int(m.group(1)),)).fetchone()
        return None if row is None else dict(zip(keys, row))

    def open_delivery(self, seq: int) -> dict | None:
        return next((d for d in self.deliveries(seq) if d["settled"] is None), None)

    def settle(self, d: dict, reason: str) -> None:
        self.c.execute("UPDATE jobs_deliveries SET settled = ?, settled_at = ? WHERE seq = ? AND settled IS NULL",
                       (reason, self.now, d["seq"]))
        d["settled"], d["settled_at"] = reason, self.now

    def view(self, u: dict) -> dict:
        return {"device": u["device"], "op": u["command"]["op"], "via": u["via"],
                "request_id": f"rq-{u['request_seq']}", "job_number": u["job_number"], "bytes": u["bytes"],
                "dispositions": u["dispositions"],
                "ended": u["ended"], "deliveries": [delivery_view(d) for d in self.deliveries(u["request_seq"])]}

    # -- signing -------------------------------------------------------------------------------------------------------

    def next_number(self, device: str) -> int:
        """The device's next job number, shared with the job store's attempts and controls."""
        row = self.c.execute("SELECT last FROM jobs_device_numbers WHERE device = ?", (device,)).fetchone()
        n = (row[0] if row else 0) + 1
        self.c.execute("INSERT INTO jobs_device_numbers (device, last) VALUES (?, ?) "
                       "ON CONFLICT (device) DO UPDATE SET last = excluded.last", (device, n))
        return n

    def next_request(self) -> int:
        self.c.execute("UPDATE jobs_counters SET value = value + 1 WHERE name = 'req'")
        return self.c.execute("SELECT value FROM jobs_counters WHERE name = 'req'").fetchone()[0]

    def declare(self, seq: int, device: str, command: dict, job_number: int | None, *, via: str | None = None,
                owner: str = "dispatch", job_seq: int | None = None, bytes_: str | None = None) -> dict:
        """A request with its fixed facts; signed now when its bytes are given."""
        disp = dispatch.new_dispositions()
        if bytes_ is not None:
            disp["signed"] = iso(self.now)
        self.c.execute(
            "INSERT INTO jobs_requests (request_seq, device, command, via, job_number, plain_read, owner, job_seq, "
            "bytes, signed_at, dispositions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (seq, device, canon(command), via, job_number, int(command["op"] in PLAIN_READS), owner, job_seq,
             bytes_, None if bytes_ is None else self.now, canon(disp)))
        return self.request(seq)

    def sign(self, u: dict) -> bool:
        """Section 2: the bytes are signed once and stored; a second signing is refused."""
        if u["bytes"] is not None:
            return False
        number = None if u["command"]["op"] in PLAIN_READS else u["job_number"]
        u["bytes"] = self.signer.sign(u["device"], f"rq-{u['request_seq']}", number, u["command"])
        u["dispositions"]["signed"] = iso(self.now)
        self.c.execute("UPDATE jobs_requests SET bytes = ?, signed_at = ?, dispositions = ? WHERE request_seq = ?",
                       (u["bytes"], self.now, canon(u["dispositions"]), u["request_seq"]))
        return True

    def create(self, device: str, command: object, by: str = "caller", via: object = None) -> dict:
        """Section 1 and 7.3: a command checked against the target's role before anything is signed, and a named
        gateway refused for an op that is not relayable; then one request, numbered, signed and stored."""
        d = self.reach.device(device) if isinstance(device, str) else None
        reason = dispatch.validate_command(command, None if d is None else d.get("role"), by)
        if reason is not None:
            return {"outcome": "refused", "reason": reason}
        if via is not None and not (isinstance(via, str) and _NAME.fullmatch(via)):
            return {"outcome": "refused", "reason": "invalid_args"}
        if via is not None and not relayable(command["op"]):
            return {"outcome": "refused", "reason": "not_relayable"}
        if dispatch.un_numbered(command["op"]):  # no job number and no signature of ours: only ``create_backend_job``
            return {"outcome": "refused", "reason": "un_numbered_op"}
        op, args = command["op"], command["args"]
        if op == "job.get":
            number = args["target_job_number"]
        elif op == "message.get":
            m = _MSG.fullmatch(args["message"])
            if m is None:
                return {"outcome": "refused", "reason": "invalid_args"}
            number = int(m.group(1))
        else:
            number = self.next_number(device)
        seq = self.next_request()
        u = self.declare(seq, device, command, number, via=via)
        self.sign(u)
        return {"outcome": "created", "reason": None, "request_id": f"rq-{seq}"}

    # -- the sweep -----------------------------------------------------------------------------------------------------

    def still_eligible(self, d: dict, u: dict) -> bool:
        if d["kind"] == "direct":
            return direct_up(self.reach, u["device"])
        if d["kind"] == "reader_bridge":
            session = next((s for s in self.reach.sessions() if s.get("session") == d["reader"]), None)
            return bridge_ok(self.reach, session, u["device"])
        return relay_eligible(self.reach, d["via"], u["device"])

    def sweep(self) -> None:
        """Section 7.6: a delivery whose deadline passed with no device answer is settled; then an open delivery that
        no transport took yet is settled ``ineligible`` when its route is no longer eligible: nothing was sent. Not one
        whose ``rf.request`` was made: its gateway may have transmitted before it went away."""
        for (seq,) in self.c.execute("SELECT seq FROM jobs_deliveries WHERE settled IS NULL AND deadline <= ? "
                                     "ORDER BY seq", (self.now,)).fetchall():
            self.c.execute("UPDATE jobs_deliveries SET settled = 'deadline_passed', settled_at = ? WHERE seq = ?",
                           (self.now, seq))
        rows = self.c.execute("SELECT seq FROM jobs_deliveries WHERE settled IS NULL AND transport_accepted IS NULL "
                              "AND seq NOT IN (SELECT delivery_seq FROM jobs_relays) ORDER BY seq").fetchall()
        for (seq,) in rows:
            d = self.delivery(f"dlv_{seq}")
            if not self.still_eligible(d, self.request(d["request_seq"])):
                self.settle(d, "ineligible")

    # -- section 7.4: the route choice, per delivery -------------------------------------------------------------------

    def relay_free(self, gateway: str) -> bool:
        """Section 7.7: out of its relay wait and within its hourly budget."""
        until = self.c.execute("SELECT max(relay_at + relay_wait_s) FROM jobs_deliveries "
                               "WHERE via = ? AND relay_answer = 'relay_busy'", (gateway,)).fetchone()[0]
        if until is not None and self.now < until:
            return False
        if self.links is not None and gateway not in self.links:
            return False
        used = self.c.execute("SELECT count(*) FROM jobs_deliveries WHERE via = ? AND kind = 'lora_relay' AND at > ?",
                              (gateway, self.now - BUDGET_WINDOW_S)).fetchone()[0]
        return used < self.cfg.relay_budget_per_hour

    def relays_for(self, device: str, via: str | None) -> list[str]:
        """The gateways that may carry a request to the device now, before anyone asks whether their link is up."""
        return [g for g in ([via] if via is not None else self.reach.gateways(device))
                if relay_eligible(self.reach, g, device) and self.relay_free(g)]

    def refused_by(self, seq: int) -> set[str]:
        return {r[0] for r in self.c.execute("SELECT via FROM jobs_deliveries WHERE request_seq = ? "
                                             "AND relay_answer = 'relay_refused'", (seq,))}

    def choose(self, u: dict) -> tuple[dict | None, str | None, str | None]:
        """(route, reader session, refusal): the first eligible route; a refusal only for a named gateway that is
        not eligible. All three None: no route."""
        device = u["device"]
        if self.links is not None and (direct_up(self.reach, device) or bridge_for(self.reach, device) is not None):
            return None, None, None  # a nearer route is up again: the caller's next round takes it
        if direct_up(self.reach, device):
            return {"kind": "direct", "via": None}, None, None
        session = bridge_for(self.reach, device)
        if session is not None:
            return {"kind": "reader_bridge", "via": None}, session["session"], None
        if not relayable(u["command"]["op"]):
            return None, None, None
        refused = self.refused_by(u["request_seq"])
        if u["via"] is not None:
            if not relay_eligible(self.reach, u["via"], device):
                return None, None, "ineligible"
            if self.relay_free(u["via"]) and u["via"] not in refused:
                return {"kind": "lora_relay", "via": u["via"]}, None, None
            return None, None, None
        for g in self.reach.gateways(device):
            if relay_eligible(self.reach, g, device) and self.relay_free(g) and g not in refused:
                return {"kind": "lora_relay", "via": g}, None, None
        return None, None, None

    @staticmethod
    def closed(u: dict) -> bool:
        """Send safety: never delivered again once it ended, or once any device answer other than a plain ``busy``
        arrived (it may mean it ran). Any ``busy`` to an un-numbered request is plain: its code is only recorded."""
        if u["ended"] is not None:
            return True
        a = u["dispositions"]["device_answered"]
        return a is not None and not (a["status"] == "busy" and (a["error"] is None or u["job_number"] is None))

    def deliver(self, u: dict, job: str | None = None) -> dict:
        """One delivery of the stored bytes over the first eligible route, or the reason none was sent."""
        if u["bytes"] is None:
            return {"outcome": "refused", "reason": "unsigned"}
        if self.closed(u):
            return {"outcome": "closed", "reason": "answered"}
        if self.open_delivery(u["request_seq"]) is not None:
            return {"outcome": "waiting", "reason": "delivery_open"}
        route, reader, refusal = self.choose(u)
        if refusal is not None:
            return {"outcome": "refused", "reason": refusal}
        if route is None:
            return {"outcome": "waiting", "reason": "no_route"}
        seq = _bump(self.c, "dlv")
        self.c.execute("INSERT INTO jobs_deliveries (seq, request_seq, kind, via, reader, at, deadline) "
                       "VALUES (?, ?, ?, ?, ?, ?, ?)",
                       (seq, u["request_seq"], route["kind"], route["via"], reader, self.now,
                        self.now + self.cfg.deadline(route["kind"])))
        out = {"job": job, "delivery": f"dlv_{seq}", "route": route,
               "request_id": f"rq-{u['request_seq']}", "job_number": u["job_number"], "bytes": u["bytes"]}
        if self.links is not None:
            out["relay"] = relay.ask(self, seq, u, route["via"])
        self.out.append(out)
        return {"outcome": "sent", "reason": None}

    # -- what the transports and the gateways report -------------------------------------------------------------------

    def transport_accept(self, d: dict | None) -> dict:
        """The broker or the hold relay took a ``direct`` delivery, or the Reader took a ``reader_bridge`` one."""
        if d is None or d["settled"] is not None or d["kind"] == "lora_relay":
            return {"outcome": "unknown_delivery"}
        if d["transport_accepted"] is None:
            self.c.execute("UPDATE jobs_deliveries SET transport_accepted = ? WHERE seq = ?", (self.now, d["seq"]))
        u = self.request(d["request_seq"])
        self.accepted(u)
        return {"outcome": "recorded"}

    def accepted(self, u: dict) -> None:
        if u["dispositions"]["transport_accepted"] is None:
            u["dispositions"]["transport_accepted"] = iso(self.now)
            self.save(u)

    def relay_answer(self, d: dict | None, answer: object, wait_s: object = None, code: object = None) -> dict:
        """Section 7.5: the gateway's own answer, kept on the delivery; never a device result."""
        if d is None or d["settled"] is not None or d["kind"] != "lora_relay" or d["relay_answer"] is not None:
            return {"outcome": "unknown_delivery"}
        if answer == "relay_accepted":
            self.c.execute("UPDATE jobs_deliveries SET relay_answer = ?, relay_at = ?, transport_accepted = ? "
                           "WHERE seq = ?", (answer, self.now, self.now, d["seq"]))
            self.accepted(self.request(d["request_seq"]))
        elif answer == "relay_busy" and _is_int(wait_s) and wait_s >= 1:
            self.c.execute("UPDATE jobs_deliveries SET relay_answer = ?, relay_wait_s = ?, relay_at = ?, "
                           "settled = 'relay_busy', settled_at = ? WHERE seq = ?",
                           (answer, wait_s, self.now, self.now, d["seq"]))
        elif answer == "relay_refused" and code in RELAY_REFUSAL_CODES:
            self.c.execute("UPDATE jobs_deliveries SET relay_answer = ?, relay_code = ?, relay_at = ?, "
                           "settled = 'relay_refused', settled_at = ? WHERE seq = ?",
                           (answer, code, self.now, self.now, d["seq"]))
        else:
            return {"outcome": "invalid"}
        return {"outcome": "recorded"}

    def result(self, r: object, sent: int | None = None) -> dict:
        """Sections 3 and 7.5: only the target's own answer, signed by it and naming the request id and job number,
        is applied; it settles the open delivery from any route. Anything else is ignored and counted. ``sent`` is how
        many deliveries may have reached the device, all of the request's when not given."""
        u = self.find(r.get("request_id")) if isinstance(r, dict) else None
        if (u is None or u["bytes"] is None or not well_formed(r)
                or not dispatch.correlates(u["device"], f"rq-{u['request_seq']}", u["job_number"], r,
                                           None if u["job_number"] is not None else u["command"]["op"])):
            _bump(self.c, "ignored")
            return {"outcome": "ignored"}
        kind = dispatch.classify(r, u["command"], len(self.deliveries(u["request_seq"])) if sent is None else sent)
        # An un-numbered request has no job number for the device to refuse a repeat with (section 3): the same answer
        # twice is recorded once, so after any answer but a plain busy a later one is ignored and counted.
        if kind is None or (u["job_number"] is None and self.closed(u)):
            _bump(self.c, "ignored")
            return {"outcome": "ignored"}
        dispatch.apply_result(u["dispositions"], r, iso(self.now))
        for d in self.deliveries(u["request_seq"]):
            if d["settled"] is None:
                self.settle(d, "device_answered")
        if u["ended"] is None:
            u["ended"] = ENDS.get(kind)
        self.save(u)
        return {"outcome": "applied"}

    def ignored(self) -> int:
        return self.c.execute("SELECT value FROM jobs_dispatch_counters WHERE name = 'ignored'").fetchone()[0]
