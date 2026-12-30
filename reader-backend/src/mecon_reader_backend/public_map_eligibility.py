"""Who may publish on the public map: a small TOML file the instance's owner maintains, read again at every refresh.

```toml
[eligibility]
sources = ["own-broker", "open-feed"]        # processing source names the owner operates or approved

[[eligibility.other_fleet_receiver]]          # a receiver in a fleet the owner does not own: never publishes
source = "open-feed"
observer_key = "<the receiver's 64 hex digit public key>"
```

**It fails closed.** A missing, unreadable or invalid file (not TOML, an unknown key, a value of the wrong type, an
observer key that is not 64 hex digits, a source name the processor would refuse), and, when a processing config is
given, a source name that config does not name (or a processing config that cannot be read), all give
`Eligibility()`: nothing is eligible, so the feed lists no node and revokes every node it listed. The fleet rule is
a deny list, so a partial or last-known answer is never used. Only a reason code and the error's class are logged,
never the file's contents or the exception's message.

The parsed answer is kept while the file's (and the processing config's) device, inode, size, mtime and ctime stay
the same, so a refresh costs a `stat`; any edit, replacement, permission change or removal is noticed at the next
refresh. A failure is never kept: the next refresh reads the file again.
"""
from __future__ import annotations

import logging
import os
import re
import threading
import tomllib
from typing import Any

from .public_map import Eligibility

log = logging.getLogger("mecon_reader_backend.public_map")

SOURCE_NAME_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")  # the processor's own rule for a source name
OBSERVER_KEY_RE = re.compile(r"[0-9A-Fa-f]{64}")
TOP_KEYS = frozenset({"eligibility"})
ELIGIBILITY_KEYS = frozenset({"sources", "other_fleet_receiver"})
RECEIVER_KEYS = frozenset({"source", "observer_key"})


class EligibilityRefused(Exception):
    """The file cannot be used. `reason` is a short code, safe to log; nothing of the file is in it."""

    def __init__(self, reason: str, cause: str = "") -> None:
        super().__init__(reason)
        self.reason = reason
        self.cause = cause or type(self).__name__


def _signature(path: str) -> tuple[int, ...]:
    st = os.stat(path)
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def _load_toml(path: str, prefix: str) -> dict[str, Any]:
    try:
        with open(path, "rb") as f:
            return tomllib.load(f)
    except FileNotFoundError as e:
        raise EligibilityRefused(f"{prefix}missing", type(e).__name__) from None
    except OSError as e:
        raise EligibilityRefused(f"{prefix}unreadable", type(e).__name__) from None
    except (tomllib.TOMLDecodeError, UnicodeDecodeError) as e:
        raise EligibilityRefused(f"{prefix}invalid_toml", type(e).__name__) from None


def processing_source_names(path: str) -> frozenset[str]:
    """The source names a processing config (processing/config.example.toml) declares, as `[sources.<name>]`."""
    raw = _load_toml(path, "processing_config_")
    sources = raw.get("sources")
    if not isinstance(sources, dict) or not sources:
        raise EligibilityRefused("processing_config_no_sources")
    return frozenset(sources)


def parse_eligibility(raw: Any, known_sources: frozenset[str] | None = None) -> Eligibility:
    """The `Eligibility` a parsed file describes, or `EligibilityRefused`. `known_sources`: when given, every source
    name must be one of them."""
    if not isinstance(raw, dict):
        raise EligibilityRefused("wrong_type")
    if set(raw) - TOP_KEYS:
        raise EligibilityRefused("unknown_key")
    sec = raw.get("eligibility")
    if not isinstance(sec, dict):
        raise EligibilityRefused("wrong_type" if "eligibility" in raw else "no_eligibility_table")
    if set(sec) - ELIGIBILITY_KEYS:
        raise EligibilityRefused("unknown_key")
    sources = sec.get("sources")
    if not isinstance(sources, list) or not all(isinstance(s, str) for s in sources):
        raise EligibilityRefused("wrong_type")
    receivers = sec.get("other_fleet_receiver", [])
    if not isinstance(receivers, list) or not all(isinstance(r, dict) for r in receivers):
        raise EligibilityRefused("wrong_type")
    pairs: set[tuple[str, str]] = set()
    for r in receivers:
        if set(r) != RECEIVER_KEYS:
            raise EligibilityRefused("unknown_key" if set(r) - RECEIVER_KEYS else "missing_key")
        source, key = r["source"], r["observer_key"]
        if not isinstance(source, str) or not isinstance(key, str):
            raise EligibilityRefused("wrong_type")
        if not OBSERVER_KEY_RE.fullmatch(key):
            raise EligibilityRefused("bad_observer_key")
        pairs.add((source, key.upper()))
    names = set(sources) | {s for s, _ in pairs}
    if not all(SOURCE_NAME_RE.fullmatch(s) for s in names):
        raise EligibilityRefused("bad_source_name")
    if known_sources is not None and not names <= known_sources:
        raise EligibilityRefused("unknown_source")
    return Eligibility(sources=frozenset(sources), other_fleet_receivers=frozenset(pairs))


class EligibilityFile:
    """A callable for `PublicMapFeed(..., eligibility=)`: the file's `Eligibility`, or `Eligibility()` when it
    cannot be used. It never raises."""

    def __init__(self, path: str, processing_config: str | None = None) -> None:
        self.path = path
        self.processing_config = processing_config
        self._lock = threading.Lock()
        self._cached: tuple[tuple, Eligibility] | None = None
        self._last_state: str | None = None  # the last outcome logged, so a steady state is logged once
        self._last_logged: Eligibility | None = None  # the valid content last logged

    def __call__(self) -> Eligibility:
        with self._lock:
            try:
                elig = self._read()
            except EligibilityRefused as e:
                self._cached = None
                if self._last_state != e.reason:
                    log.error("public map eligibility file refused, publishing nothing: %s (%s)", e.reason, e.cause,
                              extra={"reason": e.reason, "cause": e.cause})
                    self._last_state = e.reason
                return Eligibility()
            except Exception as e:  # anything unforeseen fails closed too
                self._cached = None
                if self._last_state != "error":
                    log.error("public map eligibility file refused, publishing nothing: error (%s)", type(e).__name__,
                              extra={"reason": "error", "cause": type(e).__name__})
                    self._last_state = "error"
                return Eligibility()
            # One line when the file becomes valid, and one each time its valid content changes (counts only).
            if self._last_state != "ok" or elig != self._last_logged:
                log.info("public map eligibility read: %d sources, %d other-fleet receivers",
                         len(elig.sources), len(elig.other_fleet_receivers),
                         extra={"sources": len(elig.sources), "receivers": len(elig.other_fleet_receivers)})
            self._last_logged = elig
            self._last_state = "ok"
            return elig

    def _read(self) -> Eligibility:
        try:
            sig: tuple = (_signature(self.path),)
        except FileNotFoundError as e:
            raise EligibilityRefused("missing", type(e).__name__) from None
        except OSError as e:
            raise EligibilityRefused("unreadable", type(e).__name__) from None
        if self.processing_config is not None:
            try:
                sig += (_signature(self.processing_config),)
            except FileNotFoundError as e:
                raise EligibilityRefused("processing_config_missing", type(e).__name__) from None
            except OSError as e:
                raise EligibilityRefused("processing_config_unreadable", type(e).__name__) from None
        if self._cached is not None and self._cached[0] == sig:
            return self._cached[1]
        known = None if self.processing_config is None else processing_source_names(self.processing_config)
        raw = _load_toml(self.path, "")
        elig = parse_eligibility(raw, known)
        self._cached = (sig, elig)
        return elig
