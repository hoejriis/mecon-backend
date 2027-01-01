"""``getBrokerStatus`` (contracts/admin-api/v1, rules ``ad-broker-status`` and ``ad-health``). Internal to the jobs module.

    POST /jobs/brokers/status   getBrokerStatus   {caller}

The Instance Admin's alone (capability ``brokers.read``, read on this call). What it answers is what this core's own
broker sessions say, and nothing is guessed:

- A broker is named by its place in ``[broker]`` (``broker-1`` is the primary, every later one secondary) and labelled
  with its ``host:port``. No login, credential or device id is in the answer.
- ``connected``: a session is up. ``unreachable``: the last attempt failed or the last session ended. ``unknown``: no
  attempt has ended yet.
- ``last_report_at`` is the time of the read while a session is up (its keepalive ends one the broker no longer
  answers), else when the last session ended, or null when there never was one. So a connected broker is ``ok``, an
  unreachable one ``down``; ``stale`` cannot occur here.
- A device is ``online`` on the one broker its last live status came on in the present session, ``unknown`` where only a
  recent retained copy says online or where the broker is not attached, and ``offline`` elsewhere: the rule a request
  is routed by (``BrokerTransport.route``).
- ``drops`` counts, since the core started and over all brokers, the messages dropped and why.
"""
from __future__ import annotations

import sqlite3

from starlette.routing import Route

from .. import access
from ..devices import api as devices_api
from .broker import SUB_KINDS, UNKNOWN_FOR_S

PATH = "/jobs/brokers/status"
# Every counter of the transport (``BrokerTransport.count``), each always in the answer.
DROPS = ("unknown_device", "bad_topic", "bad_status", "retained_envelope", "unverified", "duplicate", "uncertain",
         "bad_device_id")


def status(conn: sqlite3.Connection, broker, now: int) -> dict:
    """The answer for ``broker`` (a ``BrokerService``, or None for a core with no ``[broker]``)."""
    if broker is None:
        return {"brokers": [], "drops": dict.fromkeys(DROPS, 0)}
    t = broker.transport
    with t.lock:
        attached, unreachable, ended = dict(t.attached), set(t.unreachable), dict(t.last_attached)
        subscribed = {b: len(d) for b, d in t.subscribed.items()}
        retained, counts, devices = dict(t.retained), dict(t.counts), list(t.topic_of)
    held = {d: devices_api.presence(conn, d, now) for d in devices}
    out = []
    for i, url in enumerate(broker.cfg.brokers):
        since = attached.get(url.name)
        seen = {"online": 0, "unknown": 0, "offline": 0}
        for d in devices:
            row = held[d]
            if since is None:
                seen["unknown"] += 1
            elif row is not None and row["online"] and row["broker"] == url.name and row["live_at"] >= since:
                seen["online"] += 1
            elif now - retained.get((d, url.name), now - UNKNOWN_FOR_S - 1) <= UNKNOWN_FOR_S:
                seen["unknown"] += 1
            else:
                seen["offline"] += 1
        up = since is not None
        out.append({"id": f"broker-{i + 1}", "label": url.name, "role": "secondary" if i else "primary",
                    "connectivity": "connected" if up else "unreachable" if url.name in unreachable else "unknown",
                    "health": "ok" if up else "down" if url.name in unreachable else "unknown",
                    "last_report_at": now if up else ended.get(url.name), "devices": seen,
                    "connected_since": since, "subscriptions": subscribed.get(url.name, 0) * len(SUB_KINDS)})
    return {"brokers": out, "drops": {k: counts.get(k, 0) for k in DROPS}}


def _request(b: object) -> dict:
    if not isinstance(b, dict) or set(b) != {"caller"}:
        raise access.Malformed()
    return b


def _refused(r: access.Refused):
    """An account without the Instance Admin flag, and an agent token without the area, is 403 ``forbidden``."""
    if r.reason == "forbidden":
        return access.json_answer(403, {"code": "forbidden", "retryable": False})
    return access.refusal(r)


def broker_status_routes(identity, broker) -> list[Route]:
    async def answer(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        return 200, await identity.read(lambda c: status(c, broker, now))

    return [access.core_operation(identity, PATH, "getBrokerStatus", capability="brokers.read", request=_request,
                                  answer=answer, refuse=_refused)]
