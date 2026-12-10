"""The session-lookup stub core for the tests: `mecon_reader_backend.fakes.stubs`, plus the world the
session-lookup cases describe.

The stub itself (`StubCore`, the wire helpers and `serve`) lives in the package, where the app test endpoint runs
it too; this module only builds a fake World from contracts/session-lookup/v1/cases/worlds.json. Every user, origin
and id is synthetic.
"""
from __future__ import annotations

from mecon_reader_backend.fakes import World
from mecon_reader_backend.fakes.stubs import (HEARTBEAT, StubCore, answer_wire, caller_wire, item_wire,  # noqa: F401
                                              read_body, respond, serve, sse, stream_until_disconnect)


def world_from_lookup_description(desc: dict) -> World:
    """The fake World for a session-lookup world (worlds.json): its users, the observations grant an Instance Admin
    has withheld from some of them, and its origin allow-list."""
    users = {name: {"email": f"{name}@example.test", "display_name": u["display_name"], "fleet": "fleet_basic",
                    "role": u.get("role", "user"),
                    **({"observations": "forbidden"} if u.get("observations_grant") == "withheld" else {})}
             for name, u in desc["users"].items()}
    world = World.from_description({"fleets": ["fleet_basic"], "users": users})
    world.reader_origins = tuple(desc["origin_allow_list"])
    return world
