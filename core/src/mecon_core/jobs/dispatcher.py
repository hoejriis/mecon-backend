"""The device dispatcher: contracts/device-dispatch/v1 on SQLite. Internal to the jobs module; ``api`` exports it.

Every operation is one ``BEGIN IMMEDIATE`` transaction at one clock reading: the route sweep runs first (deadlines,
then routes that turned ineligible before a transport took them), then the operation; its answer and handovers are
returned only after the commit. The route rules are in ``routes``, the origin profile in ``origins``.

The job store (``store.JobStore``) uses the same rules inside its own transactions when it is given a ``Reach`` port:
its attempts and controls are requests here, with the same request id, job number and bytes.
"""
from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass, field
from datetime import UTC, datetime

from ..db import transaction
from . import origins
from .ports import Clock, Reach, Signer
from .routes import ROUTE_DEFAULTS, RouteSettings, RouteTx


@dataclass
class Sent:
    """What one dispatcher operation answered, and the handovers to transports it committed."""
    response: dict
    deliveries: list[dict] = field(default_factory=list)


class Dispatcher:
    def __init__(self, conn: sqlite3.Connection, *, clock: Clock, reach: Reach, signer: Signer,
                 settings: RouteSettings = ROUTE_DEFAULTS) -> None:
        self.conn, self.clock, self.reach, self.signer, self.settings = conn, clock, reach, signer, settings

    def _run(self, op) -> Sent:
        with transaction(self.conn):
            tx = RouteTx(self.conn, int(self.clock()), self.reach, self.signer, self.settings)
            tx.sweep()
            response = op(tx)
        return Sent(response, tx.out)

    # -- requests -----------------------------------------------------------------------------------------------------

    def create(self, device: str, command: object, *, by: str = "caller", via: object = None) -> Sent:
        """A request the dispatcher numbers and signs itself: the Backend's own reads, and requests outside a job."""
        return self._run(lambda tx: tx.create(device, command, by, via))

    def declare(self, request_id: str, device: str, job_number: int, command: dict) -> Sent:
        """A request whose id and job number are already fixed, not yet signed (fixture I's attempts)."""
        seq = int(request_id.removeprefix("rq_"))
        return self._run(lambda tx: (tx.declare(seq, device, command, job_number), {"outcome": "declared"})[1])

    def sign(self, request_id: str) -> Sent:
        def op(tx: RouteTx) -> dict:
            u = tx.find(request_id)
            return {"outcome": "unknown_request"} if u is None else \
                {"outcome": "signed" if tx.sign(u) else "already_signed"}
        return self._run(op)

    def deliver(self, request_id: str) -> Sent:
        def op(tx: RouteTx) -> dict:
            u = tx.find(request_id)
            return {"outcome": "unknown_request"} if u is None else tx.deliver(u)
        return self._run(op)

    # -- what transports, gateways and devices report -----------------------------------------------------------

    def transport_accept(self, delivery_id: str) -> Sent:
        return self._run(lambda tx: tx.transport_accept(tx.delivery(delivery_id)))

    def transport_accept_request(self, request_id: str) -> Sent:
        """A transport took the request outside any route (fixture I): never before it was signed."""
        def op(tx: RouteTx) -> dict:
            u = tx.find(request_id)
            if u is None or u["bytes"] is None:
                return {"outcome": "not_signed"}
            tx.accepted(u)
            return {"outcome": "recorded"}
        return self._run(op)

    def relay_answer(self, delivery_id: str, answer: object, *, wait_s: object = None, code: object = None) -> Sent:
        return self._run(lambda tx: tx.relay_answer(tx.delivery(delivery_id), answer, wait_s, code))

    def result(self, result: object) -> Sent:
        return self._run(lambda tx: tx.result(result))

    def tick(self) -> Sent:
        """The sweep at the clock's time (deadlines and routes that turned ineligible), with nothing else."""
        return self._run(lambda tx: {"outcome": "idle"})

    # -- the origin profile (section 6) ------------------------------------------------------------------------------

    def origin_open(self, setup: dict) -> int:
        start = int(datetime.fromisoformat(setup["start"].replace("Z", "+00:00")).astimezone(UTC).timestamp())
        state = origins.open_state(setup, start)
        with transaction(self.conn):
            self.conn.execute("UPDATE jobs_dispatch_counters SET value = value + 1 WHERE name = 'origin'")
            seq = self.conn.execute("SELECT value FROM jobs_dispatch_counters WHERE name = 'origin'").fetchone()[0]
            self.conn.execute("INSERT INTO jobs_origin_sends (seq, state) VALUES (?, ?)", (seq, json.dumps(state)))
        return seq

    def origin_step(self, send: int, s: dict) -> dict:
        with transaction(self.conn):
            row = self.conn.execute("SELECT state FROM jobs_origin_sends WHERE seq = ?", (send,)).fetchone()
            if row is None:
                raise KeyError(send)
            state = json.loads(row[0])
            out = origins.step(state, s)
            self.conn.execute("UPDATE jobs_origin_sends SET state = ? WHERE seq = ?", (json.dumps(state), send))
        return out

    # -- reads for operators and tests -----------------------------------------------------------------------------

    def views(self) -> dict[str, dict]:
        """Every request's dispatch facts and deliveries, in request order."""
        tx = RouteTx(self.conn, int(self.clock()), self.reach, self.signer, self.settings)
        seqs = [r[0] for r in self.conn.execute("SELECT request_seq FROM jobs_requests ORDER BY request_seq")]
        return {f"rq_{s}": tx.view(tx.request(s)) for s in seqs}

    def ignored_results(self) -> int:
        return self.conn.execute("SELECT value FROM jobs_dispatch_counters WHERE name = 'ignored'").fetchone()[0]
