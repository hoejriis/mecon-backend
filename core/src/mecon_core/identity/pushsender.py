"""The native push sender: a content-free APNs push for a new message (Issue #198). Internal to the identity module.

**In.** ``queue`` is called in the write transaction that records a new inbound message, with the account that may read
its conversation. It adds one row per registration of that account whose session is live, keyed by the registration and
the conversation, so a burst in one conversation is one push. It never raises for a database error: a push that cannot
be queued does not stop the message. While the switch is off it adds nothing.

**Out.** ``PushSender`` runs beside the routes. Each round reads the rows that are due and sends them one at a time,
reading each registration again just before its push: one whose session has ended or expired, whose account is not active
or whose ``app_id`` is not on ``[native_push] app_ids`` is not pushed to. What APNs answers decides the row:

- **200**: the row goes, unless another message came while the push was on its way; then it is due again.
- **410**: the registration goes, unless it was made after the time APNs says the token stopped being valid.
- **no answer, 403, 429, 5xx**: tried again with backoff (5 s, doubled to at most 10 minutes, and never before the
  answer's ``Retry-After``). All but 429 concern the environment, not the one token, so the environment's other rows wait
  too instead of each failing in turn.
- **any other**: APNs refuses this push and would again (a token of the other environment, a topic the key may not
  use), so the row goes.

A row whose newest message is over an hour old is dropped. An account gets at most ``PER_ACCOUNT`` pushes per window; the
rest wait for the next one. The rows are kept across a restart. A push sent just before a crash may be sent twice.

A row goes with its registration (``ON DELETE CASCADE``), so a logout, a revocation or a disabled account cancels what
is still waiting. A log line names the environment, the status and APNs's reason: never a token, an account or a
conversation.
"""
from __future__ import annotations

import asyncio
import logging
import sqlite3

from .apns import CONVERSATION_ID_MAX, Outcome
from .limits import RateLimit

log = logging.getLogger("mecon_core.identity.push")

COALESCE_S = 5
RETRY_FIRST_S = 5
RETRY_MAX_S = 600
MAX_AGE_S = 3600
PER_ACCOUNT = (30, 600.0)  # pushes, seconds
ROUND_ROWS = 100
POLL_S = 1.0

# The registrations, and the condition of one that may be pushed to now; its parameter is the time.
_REGISTRATIONS = ("identity_native_push p JOIN identity_sessions s ON s.session_id = p.session_id "
                  "JOIN identity_accounts a ON a.account_id = p.account_id")
_LIVE = "s.ended_at IS NULL AND s.expires_at > ? AND a.state = 'active'"


def set_switch(conn: sqlite3.Connection, on: bool) -> None:
    """The switch ``queue`` obeys, set at each start from the config. Off, nothing stays queued for a later start."""
    conn.execute("INSERT INTO identity_push_switch (id, enabled) VALUES (1, ?) "
                 "ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled", (int(on),))
    if not on:
        conn.execute("DELETE FROM identity_push_pending")


def queue(conn: sqlite3.Connection, account_id: str, conversation_id: str, now: int) -> int:
    """Queue a push of ``conversation_id`` to each live registration of ``account_id``; the number of them."""
    if not isinstance(conversation_id, str) or not 1 <= len(conversation_id) <= CONVERSATION_ID_MAX:
        log.error("a native push was not queued: the conversation id is not 1 to %d characters", CONVERSATION_ID_MAX)
        return 0
    try:
        return conn.execute(
            "INSERT INTO identity_push_pending (registration_id, conversation_id, queued_at, due_at) "
            f"SELECT p.registration_id, ?, ?, ? FROM {_REGISTRATIONS} WHERE {_LIVE} AND p.account_id = ? "
            "AND EXISTS (SELECT 1 FROM identity_push_switch WHERE enabled = 1) "
            "ON CONFLICT (registration_id, conversation_id) DO UPDATE SET messages = messages + 1, "
            "queued_at = excluded.queued_at",
            (conversation_id, now, now + COALESCE_S, now, account_id)).rowcount
    except sqlite3.Error as e:  # the statement alone is undone; the message's transaction goes on
        log.error("a native push was not queued (%s)", type(e).__name__)
        return 0


def _marks(values) -> str:
    return ", ".join("?" * len(values))


def due(conn: sqlite3.Connection, now: int, app_ids: tuple[str, ...], down: tuple[str, ...]) -> list[tuple[int, str]]:
    """The rows due now, oldest first, but for the environments that are down."""
    return conn.execute(
        "SELECT q.registration_id, q.conversation_id FROM identity_push_pending q "
        "JOIN identity_native_push p ON p.registration_id = q.registration_id WHERE q.due_at <= ? "
        f"AND p.app_id IN ({_marks(app_ids)}) AND p.environment NOT IN ({_marks(down)}) "
        "ORDER BY q.due_at, q.registration_id, q.conversation_id LIMIT ?", (now, *app_ids, *down, ROUND_ROWS)).fetchall()


def target(conn: sqlite3.Connection, registration_id: int, conversation_id: str, now: int) -> tuple | None:
    """``(account_id, token, app_id, environment, messages, attempts)`` of a row that may be pushed now, else None."""
    return conn.execute(
        "SELECT p.account_id, p.token, p.app_id, p.environment, q.messages, q.attempts "
        f"FROM {_REGISTRATIONS} JOIN identity_push_pending q ON q.registration_id = p.registration_id "
        f"WHERE {_LIVE} AND q.registration_id = ? AND q.conversation_id = ?",
        (now, registration_id, conversation_id)).fetchone()


def stale(conn: sqlite3.Connection, now: int) -> bool:
    return conn.execute("SELECT 1 FROM identity_push_pending WHERE queued_at < ? LIMIT 1",
                        (now - MAX_AGE_S,)).fetchone() is not None


def drop_stale(conn: sqlite3.Connection, now: int) -> int:
    return conn.execute("DELETE FROM identity_push_pending WHERE queued_at < ?", (now - MAX_AGE_S,)).rowcount


def done(conn: sqlite3.Connection, registration_id: int, conversation_id: str, messages: int, now: int) -> None:
    """The push arrived. A message queued since it was read (``messages`` rose) makes the row due again."""
    key = (registration_id, conversation_id)
    conn.execute("DELETE FROM identity_push_pending WHERE registration_id = ? AND conversation_id = ? AND messages = ?",
                 (*key, messages))
    conn.execute("UPDATE identity_push_pending SET due_at = ?, attempts = 0 WHERE registration_id = ? "
                 "AND conversation_id = ?", (now + COALESCE_S, *key))


def drop(conn: sqlite3.Connection, registration_id: int, conversation_id: str) -> None:
    conn.execute("DELETE FROM identity_push_pending WHERE registration_id = ? AND conversation_id = ?",
                 (registration_id, conversation_id))


def again(conn: sqlite3.Connection, registration_id: int, conversation_id: str, due_at: int, *, failed: bool) -> None:
    conn.execute("UPDATE identity_push_pending SET due_at = ?, attempts = attempts + ? WHERE registration_id = ? "
                 "AND conversation_id = ?", (due_at, int(failed), registration_id, conversation_id))


def unregister(conn: sqlite3.Connection, registration_id: int, conversation_id: str, token: str,
               invalid_since: int | None) -> int:
    """Remove a registration APNs calls unregistered, and with it all its rows. One made after ``invalid_since`` is a
    new registration of a token that works again: it stays, and only this row goes."""
    n = conn.execute("DELETE FROM identity_native_push WHERE registration_id = ? AND token = ? "
                     "AND (? IS NULL OR registered_at <= ?)",
                     (registration_id, token, invalid_since, invalid_since)).rowcount
    drop(conn, registration_id, conversation_id)
    return n


def backoff(attempts: int, retry_after_s: int) -> int:
    return max(min(RETRY_FIRST_S * 2 ** min(attempts, 20), RETRY_MAX_S), min(retry_after_s, RETRY_MAX_S))


class PushSender:
    def __init__(self, identity, client, app_ids: tuple[str, ...], *, poll_s: float = POLL_S,
                 per_account: tuple[int, float] = PER_ACCOUNT) -> None:
        self.identity, self.client, self.app_ids, self.poll_s = identity, client, tuple(app_ids), poll_s
        self.rate = RateLimit(*per_account, clock=identity.clock)
        self._down: dict[str, tuple[int, int]] = {}  # environment -> (failures in a row, not before)

    async def step(self) -> int:
        """One round; the number of pushes APNs took."""
        now, sent = self.identity.now(), 0
        if await self.identity.read(lambda c: stale(c, now)):
            n = await self.identity.write(lambda c: drop_stale(c, now))
            log.warning("native push: %d waiting for over %d s dropped", n, MAX_AGE_S)
        for key in await self.identity.read(lambda c: due(c, now, self.app_ids, self._closed(now))):
            sent += await self._one(*key)
        return sent

    def _closed(self, now: int) -> tuple[str, ...]:
        return tuple(env for env, (_, until) in self._down.items() if until > now)

    async def _one(self, rid: int, cid: str) -> bool:
        now = self.identity.now()
        row = await self.identity.read(lambda c: target(c, rid, cid, now))
        if row is None:  # gone, or its session ended or expired since the row was queued
            await self.identity.write(lambda c: drop(c, rid, cid))
            return False
        account_id, token, app_id, environment, messages, attempts = row
        if environment in self._closed(now):  # it went down earlier in this round
            return False
        wait = self.rate.hit(account_id)
        if wait:
            await self.identity.write(lambda c: again(c, rid, cid, now + wait, failed=False))
            return False
        out = await self.client.push(token, app_id, environment, cid)
        now = self.identity.now()
        if out.status not in (0, 403) and out.status < 500:  # APNs answers there and takes our provider token
            self._down.pop(environment, None)
        if out.status == 200:
            await self.identity.write(lambda c: done(c, rid, cid, messages, now))
            return True
        if out.status == 410:
            n = await self.identity.write(lambda c: unregister(c, rid, cid, token, out.invalid_since))
            log.info("native push: APNs (%s) says unregistered; %d registration removed", environment, n)
        elif out.status in (0, 403, 429) or out.status >= 500:
            await self._failed(rid, cid, environment, attempts, out, now)
        else:
            await self.identity.write(lambda c: drop(c, rid, cid))
            log.warning("native push: APNs (%s) refused a push: %d %s", environment, out.status, out.reason)
        return False

    async def _failed(self, rid: int, cid: str, environment: str, attempts: int, out: Outcome, now: int) -> None:
        wait = backoff(attempts, out.retry_after_s)
        if out.status != 429:
            failures = self._down.get(environment, (0, 0))[0]
            wait = backoff(failures, out.retry_after_s)
            self._down[environment] = (failures + 1, now + wait)
        await self.identity.write(lambda c: again(c, rid, cid, now + wait, failed=True))
        log.warning("native push: APNs (%s) did not take a push: %d %s; again in %d s", environment, out.status,
                    out.reason, wait)

    async def run(self) -> None:
        """Rounds until cancelled. A failed round is logged by its error's type, and the next one runs."""
        try:
            while True:
                try:
                    await self.step()
                except Exception as e:  # noqa: BLE001 - never the text: it may carry a token
                    log.error("a native push round failed (%s)", type(e).__name__)
                await asyncio.sleep(self.poll_s)
        finally:
            await self.client.aclose()
