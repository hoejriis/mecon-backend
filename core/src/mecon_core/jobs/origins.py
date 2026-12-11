"""The origin rules for a multi-gateway send: contracts/device-dispatch/v1, section 6 (a profile). Internal to the
jobs module.

One send of a packet whose bytes are fixed before the first origin is chosen. Each origin is its own job with its own
single attempt, never sent again; choosing another origin sends the same public packet bytes from a different
gateway. The state is a JSON document the dispatcher keeps in ``jobs_origin_sends``; ``step`` applies one event to it
and answers the scheduling state after it (``schemas/origin-state.schema.json``).

- The first origin is the user's Companion when it is connected, capable, eligible, reachable and authorized; it gets
  ``companion_timeout_s`` to show a transmission before the next round picks a Repeater.
- After an origin's first ``transmitted`` the next round begins when the window (``window_s``) has run out; after an
  origin ends ``refused``, ``expired``, ``failed`` or ``unknown`` it begins at once.
- A round picks the first gateway of the seeded order that has not been an origin, has neither heard nor transmitted
  the packet, and is eligible and authorized at that moment. None left: the scheduling closes ``no_candidates``, or
  ``no_origin`` when there was no first origin.
- A native ACK of a direct message closes the scheduling ``native_ack`` and cancels the Repeater origins still
  dispatched, never the Companion; a refused cancel is retried for up to 300 s from the ACK and then given up. For a
  channel message the ACK is ignored and counted.
- The send's lifetime ends the scheduling ``lifetime``.
"""
from __future__ import annotations

import copy

from .routes import iso

FAILED = ("refused", "expired", "failed", "unknown")
PENDING = (None, "queued", "duty-held", "cancelled")  # a cancelled origin that later transmits counts as transmitted
CANCELLABLE = (None, "queued", "duty-held")
RESULTS = ("queued", "duty-held", "transmitted", "refused", "expired", "failed", "unknown")
CANCEL_RETRY_S = 300
SETUP_KEYS = ("start", "message_kind", "packet_fixed", "window_s", "companion_timeout_s", "lifetime_s", "order",
              "gateways")


def open_state(setup: dict, start: int) -> dict:
    """A new send. ``start`` is the setup's start in UNIX seconds; step times are seconds after it."""
    if not setup.get("packet_fixed"):
        raise ValueError("the origin profile applies only to a packet whose bytes are fixed")
    return {"setup": {k: copy.deepcopy(setup[k]) for k in SETUP_KEYS}, "start": start, "origins": [],
            "next_round": None, "closed": None, "ignored": 0, "begun": None, "acked_at": None}


def _eligible(g: dict) -> bool:
    return (g["eligible"] and g["reachable"] and g["authorized"]
            and (g["kind"] != "companion" or (g["connected"] and g["capable"])))


def step(state: dict, s: dict) -> dict:
    """Apply one event at ``s["t"]`` seconds after the start; answer the scheduling state after it."""
    setup, gws, origins = state["setup"], state["setup"]["gateways"], state["origins"]
    t = s["t"]
    scheduled: list[str] = []
    cancel_sent: list[str] = []
    given_up: list[str] = []

    def round_() -> None:
        pick = next((n for n in setup["order"] if not any(o["gateway"] == n for o in origins)
                     and not gws[n]["heard"] and _eligible(gws[n])), None)
        state["next_round"] = None
        if pick is None:
            state["closed"] = "no_candidates" if origins else "no_origin"
            return
        origins.append({"gateway": pick, "result": None, "transmitted_at": None})
        scheduled.append(pick)

    def live() -> bool:
        return state["closed"] is None and state["begun"] is not None

    kind = s["step"]
    if kind == "start":
        if state["begun"] is None:
            state["begun"] = t
            first = next((n for n in setup["order"] if gws[n]["kind"] == "companion" and _eligible(gws[n])), None)
            if first is not None:
                origins.append({"gateway": first, "result": None, "transmitted_at": None})
                scheduled.append(first)
                state["next_round"] = t + setup["companion_timeout_s"]
            else:
                round_()
    elif kind == "result":
        o = next((x for x in origins if x["gateway"] == s["gateway"]), None)
        if state["begun"] is None or o is None or o["result"] not in PENDING or s.get("status") not in RESULTS:
            state["ignored"] += 1
        else:
            o["result"] = s["status"]
            latest = o is origins[-1]
            if s["status"] == "transmitted":
                o["transmitted_at"] = iso(state["start"] + t)
                gws[o["gateway"]]["heard"] = True
                if latest and state["closed"] is None:
                    state["next_round"] = t + setup["window_s"]
            elif s["status"] in FAILED and latest and state["closed"] is None:
                round_()
    elif kind == "heard":
        gws[s["gateway"]]["heard"] = True
    elif kind == "authority":
        gws[s["gateway"]]["authorized"] = s["authorized"] is True
    elif kind == "native_ack":
        if setup["message_kind"] != "direct" or not live():
            state["ignored"] += 1
        else:
            state["closed"], state["next_round"], state["acked_at"] = "native_ack", None, t
            cancel_sent.extend(o["gateway"] for o in origins
                               if gws[o["gateway"]]["kind"] == "repeater" and o["result"] in CANCELLABLE)
    elif kind == "cancel_result":
        o = next((x for x in origins if x["gateway"] == s["gateway"]), None)
        if (state["acked_at"] is None or o is None or gws[o["gateway"]]["kind"] != "repeater"
                or o["result"] not in CANCELLABLE):
            state["ignored"] += 1
        elif s["accepted"] is True:
            o["result"] = "cancelled"
        elif t < state["acked_at"] + CANCEL_RETRY_S:
            cancel_sent.append(o["gateway"])
        else:
            given_up.append(o["gateway"])
    elif kind == "tick":
        if live():
            if t >= state["begun"] + setup["lifetime_s"]:
                state["closed"], state["next_round"] = "lifetime", None
            elif state["next_round"] is not None and t >= state["next_round"]:
                round_()
    else:
        raise ValueError(f"unknown origin step {kind!r}")
    nr = state["next_round"]
    return {"origins": copy.deepcopy(origins), "next_round_at": None if nr is None else iso(state["start"] + nr),
            "scheduled": scheduled, "cancel_sent": cancel_sent, "cancel_given_up": given_up,
            "closed": state["closed"], "ignored_results": state["ignored"]}
