"""The reader-core stub core for the tests: `mecon_reader_backend.fakes.stubs`, plus the contract the runner reads
and the world its cases describe.

The stub itself (`StubReaderCore`, `dispatch` and the wire helpers) lives in the package, where the app test endpoint
runs it too; this module adds `CORE` (the published contract and its cases, for the replay) and the World for a
reader-core world. Every user, origin and id is synthetic.
"""
from __future__ import annotations

from mecon_reader_backend.fakes import World
from mecon_reader_backend.fakes.stubs import (INVALID, KIND_STATUS, MALFORMED, SERVICE_UNAUTHORIZED,  # noqa: F401
                                              StubReaderCore, approval_wire, caller_from, dispatch, error_wire,
                                              page_wire, poll_wire)
from replay import Contract, REPO

CORE = Contract("mecon-reader-core", REPO / "contracts" / "reader-core" / "v1",
                ("events", "extensions", "leases", "reads", "send", "session", "transport", "writes", "push", "discovery", "reports", "offers", "shared"), "",
                ("issue-session", "user-id", "end-session", "expire-session", "approve-login", "login-link", "sign-in-link", "invite-link",
                 "unissued-request-id",
                 "exhaust-login-limit", "set-switch", "set-reachability", "read-inventory", "expire-device-writes", "expire-invites", "rotate-push-key",
                 "age-out-events", "core-degraded", "core-recovered", "reassign-device", "device-status"),
                lambda desc: (None, None, None, {}), unserved=frozenset(("offers",)))

# The device assignment offers (reader-core drafts 22 and 23) are published, but the facade has no port method for them until
# Issue #492. What is left out here is listed exactly: the tests fail when a listed operation, case group (`unserved` above)
# or action is replayed, and when anything else is not.
UNSERVED_OPS = frozenset(("listAssignmentOffers", "acceptAssignmentOffer", "declineAssignmentOffer"))
UNSERVED_ACTIONS = frozenset(("advance-clock", "expire-offers", "withdraw-offer", "lose-assign-right", "leave-fleet", "set-update"))
SERVED_OPS = frozenset(CORE.ops) - UNSERVED_OPS


def world_from_core_description(desc: dict) -> World:
    world = World.from_description(desc)
    world.reader_origins = tuple(desc["origin_allow_list"])
    return world
