"""The arguments of the device-management operations, each classified (contracts/device-management/v1).

A **plain** argument may be shown to the job's creator. A **write-only** argument is never shown again once it is given:
no job, no preview, no apply answer (a replay included), no list, no audit entry and no log line carries its value, and
the member is omitted, so not even its length is shown (the contract names no marker: for a console line it says "never
its text", and the Console's audit entry names the length only, in a member of its own). A value that a **keyed** argument
holds is write-only when its key is one the firmware keeps write-only (the broker credentials of a profile, the Wi-Fi
secret of a profile) and plain when it is a key of the settings catalogue.

The table is closed by default. An operation or argument that is not in it is refused where a job is asked for
(``check``), and is never shown by a read (``public_args`` leaves out every argument it cannot name, and every argument of
an operation it does not know), so a new operation or argument cannot reach a reader unclassified. The table is checked
against the contract's text by ``tests/test_jobs_dm_args.py``.

``ARGUMENTS`` is the table; ``check`` is the form a request must have; ``public_args`` is what a read may show.
"""
from __future__ import annotations

import re

PLAIN = "plain"
WRITE_ONLY = "write_only"
CHANGES = "changes"    # a list of {key, value}: the contract's ``changes`` of a change of settings
SETTINGS = "settings"  # an object of key: value: the dispatch catalogue's ``settings`` of ``config.apply``, whose keys it
#                        does not list: a key is shown unless it is one the firmware keeps write-only

# Each operation of the contract (``PreviewRequest``, ``ConsoleRequest``, ``StartReadRequest``, the enrolment's job) and
# each argument it takes. ``device.enrol`` is made by an enrolment, never asked for by a request.
ARGUMENTS: dict[str, dict[str, str]] = {
    "firmware.update": {"release_id": PLAIN, "method": PLAIN},
    "device.assign": {"user_id": PLAIN},
    "device.unassign": {},
    "config.apply": {"changes": CHANGES, "settings": SETTINGS},
    "region.set": {"changes": CHANGES},
    "power.saving": {"changes": CHANGES},
    "device.reboot": {},
    "device.move": {"fleet_id": PLAIN},
    "device.remove": {},
    "device.revoke": {},
    "device.report_lost": {},
    "device.offer": {"account_id": PLAIN, "address": PLAIN, "expires_in_s": PLAIN},
    "device.offer_withdraw": {"offer_id": PLAIN},
    "console.run": {"line": WRITE_ONLY},
    "health.read": {"lines": PLAIN},
    "diagnostics.read": {"lines": PLAIN},
    "logs.read": {"lines": PLAIN},
    "device.enrol": {"role": PLAIN, "enrolee_id": PLAIN},
}

# The keys of a settings object that the firmware keeps write-only (the contract: broker credentials ``user`` and ``pwd``
# of ``mqtt.profile.<n>.*``, the Wi-Fi secret ``pwd`` of ``wifi.profile.<n>.*``). A secret is never a key of the catalogue.
WRITE_ONLY_KEYS = (re.compile(r"mqtt\.profile\.[0-9]+\.(user|pwd)"), re.compile(r"wifi\.profile\.[0-9]+\.pwd"))
# The keys of the catalogue (the contract's ``ConfigKey``): the only keys a change may name.
CONFIG_KEYS = frozenset((
    "radio", "tx", "af", "agc.reset.interval", "txdelay", "direct.txdelay", "rxdelay", "path.hash.mode", "multi.acks",
    "loop.detect", "flood.max", "flood.max.advert", "flood.max.unscoped", "advert.interval", "flood.advert.interval",
    "name", "lat", "lon", "region.default", "region.flood", "region.put", "power.saving.set", "radio.fem.rxgain"))
MAX_CHANGES = 16


def write_only_key(key: object) -> bool:
    return isinstance(key, str) and any(p.fullmatch(key) for p in WRITE_ONLY_KEYS)


def key_class(key: object) -> str | None:
    """``write_only`` for a key the firmware keeps write-only, ``plain`` for a key of the catalogue, None for any
    other (closed by default)."""
    if write_only_key(key):
        return WRITE_ONLY
    return PLAIN if isinstance(key, str) and key in CONFIG_KEYS else None


def check(op: object, args: object) -> bool:
    """Whether a request's arguments are classified: the operation is in the table, every argument is one it names, and
    a change of settings names 1 to 16 distinct keys of the catalogue (a secret is none of them). The dispatch
    catalogue's own ``settings`` is not a member of a request. Nothing here looks at
    a value's type or range: the preview's own validity does."""
    table = ARGUMENTS.get(op) if isinstance(op, str) else None
    if table is None or not isinstance(args, dict) or not all(k in table for k in args):
        return False
    for name, value in args.items():
        kind = table[name]
        if kind == CHANGES:
            if not isinstance(value, list) or not 1 <= len(value) <= MAX_CHANGES:
                return False
            keys = [e.get("key") if isinstance(e, dict) else None for e in value]
            if (any(not isinstance(e, dict) or set(e) != {"key", "value"} for e in value)
                    or any(key_class(k) != PLAIN for k in keys) or len(set(keys)) != len(keys)):
                return False
        elif kind == SETTINGS:  # the dispatch catalogue's argument, never a member of a request of the contract
            return False
    return True


def public_args(op: object, args: object) -> dict:
    """The arguments a read may show: the plain ones as given; a write-only one omitted; of a keyed one, a write-only
    key's value omitted (its key stays); any argument the table does not name, and every argument of an operation it
    does not name, omitted."""
    table = ARGUMENTS.get(op) if isinstance(op, str) else None
    if table is None or not isinstance(args, dict):
        return {}
    out: dict = {}
    for name, value in args.items():
        kind = table.get(name)
        if kind == PLAIN:
            out[name] = value
        elif kind == CHANGES and isinstance(value, list):
            out[name] = [_entry(e) for e in value if isinstance(e, dict)]
        elif kind == SETTINGS and isinstance(value, dict):
            out[name] = {k: v for k, v in value.items() if not write_only_key(k)}
    return out


def _entry(entry: dict) -> dict:
    return dict(entry) if key_class(entry.get("key")) == PLAIN else {"key": entry.get("key")}


def public_command(command: object) -> object:
    """A job's command as a read shows it: its arguments through ``public_args`` when it names an operation of the table;
    any other command as it is (the store's other ops are not these)."""
    if not isinstance(command, dict) or command.get("op") not in ARGUMENTS:
        return command
    return {**command, "args": public_args(command["op"], command.get("args"))}


def holds_secret(command: object) -> bool:
    """A command whose arguments a read would not show whole: what it signed, a read must not show either."""
    return public_command(command) != command
