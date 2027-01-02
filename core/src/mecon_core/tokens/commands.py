"""The tokens module's one operator command, ``token mint``: an agent token with no browser session, for a throwaway
test stack only (``deploy/throwaway``).

The access-tokens contract lets a person mint a token at a browser session and nothing else. A production core keeps to
that: the command is refused unless the process runs with ``MECON_TEST_STACK=1``, checked before the config is read
or the data directory is touched. Only the throwaway stack's compose file sets it. Any other value is a refusal.

The mint itself is the route's (``store.mint``): the account must be an enabled Instance Admin, and the areas, the
access, the fleet and the lifetime are judged the same way, with the same audit entry.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Mapping

from ..db import transaction
from ..identity import api as identity_api
from . import store

TEST_STACK_ENV = "MECON_TEST_STACK"


def test_stack(env: Mapping[str, str]) -> bool:
    """Whether this process is part of a throwaway test stack: the variable is exactly ``1``."""
    return env.get(TEST_STACK_ENV) == "1"


def mint_agent(conn: sqlite3.Connection, account: str, areas: list[str], access: str, label: str,
               fleet_id: str | None, expires_in_s: int | None, now: int) -> tuple[store.Row, str]:
    """Mint an agent token as ``account`` (its id or address). Raises ``store.Refusal`` or ``IdentityRefused``."""
    body: dict = {"class": "agent", "label": label, "binding": {"areas": areas, "access": access}}
    if fleet_id is not None:
        body["fleet_id"] = fleet_id
    if expires_in_s is not None:
        body["expires_in_s"] = expires_in_s
    with transaction(conn):
        return store.mint(conn, identity_api.find_account(conn, account), body, now)
