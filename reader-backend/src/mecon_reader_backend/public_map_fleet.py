"""Fleet membership for the public map, asked of the core at every refresh (contracts/fleet-receivers/v1).

`GET <url>` with `Authorization: Bearer <service token>` answers `{"version", "own", "fleeted"}`: the observer keys
of the receivers in the instance's owner's own fleets, and of the receivers in any fleet. `CoreFleetEligibility`
puts them beside the eligibility file's `sources` (and its `other_fleet_receiver` list, still honoured): a receiver
in a fleet counts only if the fleet is the owner's; a receiver in no fleet counts.

**It fails closed.** A timeout, a connection error, a status other than 200 or 304, an answer over `MAX_BYTES`, one
that is not the documented JSON (an unknown or missing field, a key that is not 64 hex digits, a set over
`MAX_KEYS`, a key in `own` missing from `fleeted`), a 304 with no answer this provider has kept, an unreadable or
empty token file, a token file others can read, or a refused eligibility file: each gives `Eligibility()`, so the feed lists no node and revokes
every node it listed. Nothing older is used: an answer is kept only to serve the core's own 304 for it, and any
failure drops it. Only a reason code and counts are logged, never a key, the token or the answer.
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
from typing import Any, Callable

import httpx

from .public_map import Eligibility

log = logging.getLogger("mecon_reader_backend.public_map")

KEY_RE = re.compile(r"[0-9A-Fa-f]{64}")
ANSWER_KEYS = frozenset({"version", "own", "fleeted"})
MAX_KEYS = 10_000
MAX_BYTES = 2 << 20  # two full sets of keys are about 1.4 MB
TIMEOUT_S = 5.0


class FleetRefused(Exception):
    """The core's answer cannot be used. `reason` is a short code, safe to log."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def parse_answer(raw: Any) -> tuple[str, frozenset[str], frozenset[str]]:
    """(version, own, fleeted) from a decoded answer, or `FleetRefused`."""
    if not isinstance(raw, dict):
        raise FleetRefused("wrong_type")
    if set(raw) != ANSWER_KEYS:
        raise FleetRefused("unknown_key" if set(raw) - ANSWER_KEYS else "missing_key")
    version, own, fleeted = raw["version"], raw["own"], raw["fleeted"]
    if not isinstance(version, str) or not version:
        raise FleetRefused("wrong_type")
    sets = []
    for keys in (own, fleeted):
        if not isinstance(keys, list) or not all(isinstance(k, str) for k in keys):
            raise FleetRefused("wrong_type")
        if len(keys) > MAX_KEYS:
            raise FleetRefused("too_many")
        if not all(KEY_RE.fullmatch(k) for k in keys):
            raise FleetRefused("bad_key")
        sets.append(frozenset(k.upper() for k in keys))
    if not sets[0] <= sets[1]:
        raise FleetRefused("own_not_fleeted")  # the core's two sets disagree: trust neither
    return version, sets[0], sets[1]


def _read_token(path: str) -> str:
    """The service token, from a file only its owner may read: a file others can read is refused, since this
    process faces the internet and the token is a credential."""
    try:
        with open(path, encoding="utf-8") as f:
            if os.fstat(f.fileno()).st_mode & 0o077:
                raise FleetRefused("token_mode")
            token = f.read().strip()
    except (OSError, UnicodeDecodeError):
        raise FleetRefused("token_unreadable") from None
    if not token:
        raise FleetRefused("token_empty")
    return token


class CoreFleetReceivers:
    """A callable giving `(own, fleeted)` from the core, or raising `FleetRefused`. Each call asks the core."""

    def __init__(self, url: str, token_file: str, *, timeout_s: float = TIMEOUT_S,
                 client: httpx.Client | None = None) -> None:
        self.url = url
        self.token_file = token_file
        self.timeout_s = timeout_s
        self._client = client or httpx.Client(timeout=timeout_s, follow_redirects=False, trust_env=False)
        self._kept: tuple[str, frozenset[str], frozenset[str]] | None = None  # the last answer, for its 304 only

    def __call__(self) -> tuple[frozenset[str], frozenset[str]]:
        kept, self._kept = self._kept, None  # whatever happens below, nothing older survives a failure
        headers = {"Authorization": f"Bearer {_read_token(self.token_file)}", "Accept": "application/json"}
        if kept is not None:
            headers["If-None-Match"] = f'"{kept[0]}"'
        try:
            with self._client.stream("GET", self.url, headers=headers, timeout=self.timeout_s) as r:
                status = r.status_code
                body = bytearray()
                if status == 200:
                    for chunk in r.iter_bytes():
                        body += chunk
                        if len(body) > MAX_BYTES:
                            raise FleetRefused("too_large")
        except httpx.TimeoutException:
            raise FleetRefused("timeout") from None
        except httpx.HTTPError:
            raise FleetRefused("unreachable") from None
        if status == 304:
            if kept is None:
                raise FleetRefused("not_modified_without_answer")
            self._kept = kept
            return kept[1], kept[2]
        if status != 200:
            raise FleetRefused(f"status_{status}")
        try:
            raw = json.loads(bytes(body))
        except (ValueError, UnicodeDecodeError):
            raise FleetRefused("not_json") from None
        answer = parse_answer(raw)
        self._kept = answer
        return answer[1], answer[2]


class CoreFleetEligibility:
    """A callable for `PublicMapFeed(..., eligibility=)`: the eligibility file's sources and deny list with the
    core's fleet sets, or `Eligibility()` when either cannot be used. It never raises."""

    def __init__(self, file: Callable[[], Eligibility], fleet: Callable[[], tuple[frozenset[str], frozenset[str]]]):
        self.file = file
        self.fleet = fleet
        self._lock = threading.Lock()
        self._last_state: str | None = None

    def _note(self, state: str, message: str, *args: Any, error: bool = True) -> None:
        if self._last_state != state:
            (log.error if error else log.info)(message, *args)
            self._last_state = state

    def __call__(self) -> Eligibility:
        with self._lock:
            try:
                own, fleeted = self.fleet()
            except FleetRefused as e:
                self._note(e.reason, "public map fleet receivers refused, publishing nothing: %s", e.reason)
                return Eligibility()
            except Exception as e:  # anything unforeseen fails closed too
                self._note("error", "public map fleet receivers refused, publishing nothing: error (%s)",
                           type(e).__name__)
                return Eligibility()
            base = self.file()
            if not base.sources:
                return Eligibility()  # the file was refused (it logs why) or names no source
            self._note("ok", "public map fleet receivers read: %d own, %d in any fleet", len(own), len(fleeted),
                       error=False)
            return Eligibility(sources=base.sources, other_fleet_receivers=base.other_fleet_receivers,
                               own_fleet_receivers=own, fleeted_receivers=fleeted)
