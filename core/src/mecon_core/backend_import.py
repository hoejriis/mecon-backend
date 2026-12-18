"""``mecon-core import-backend``: the first export of the current Backend's accounts, fleets, roles and devices, read
into the core's own tables (core/README.md, "Importing the Backend export").

Two phases. **Validate**: the header, the per-type counts and sha256 over the lines, and every record against the
core's own constraints, all before anything is written; one failure refuses the whole file, and every failing line is
listed (its number, its record type and a fixed reason, never a value from the file: no address and no label ever
reaches the output). **Write**: one ``BEGIN IMMEDIATE`` transaction through the modules' own interfaces (identity,
devices, operations); a record the core's rules refuse at that point (the five-device limit, for one) also refuses the
file, and the transaction is rolled back. ``--dry-run`` runs both phases and rolls back.

A source key is an opaque string. It is mapped to the core's own id in ``operations_import_map``, so a second run
finds every record it imported and changes nothing. Nothing already in the core is modified; only missing records are
created.
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from dataclasses import dataclass, field

from .devices import api as devices
from .identity import api as identity
from .operations import api as operations

FORMAT_VERSION = 1
TYPES = ("user", "fleet", "fleet_member", "device_assignment", "device", "unassigned_device")
_TABLE = {"user": "users", "fleet": "fleets", "fleet_member": "fleet_member", "device_assignment": "device_assignments",
          "device": "gateways", "unassigned_device": "gateways"}
_KIND = {"user": "user", "fleet": "fleet", "fleet_member": "fleet_member", "device_assignment": "device_assignment",
         "device": "device"}
# The exporting side's device roles and the core's. A role not listed refuses the record (never guessed).
ROLE_MAP = {"companion_gateway": "companion", "companion": "companion", "repeater_observer": "repeater",
            "repeater": "repeater", "room_server": "room_server", "unknown": "unknown"}
ENROLMENT_STATES = ("pending", "active", "revoked")
TRANSPORTS = ("websocket", "mqtt")
USER_ROLES = ("administrator", "user")
MEMBER_ROLES = ("owner", "member")
_HEX64 = re.compile(r"[0-9a-f]{64}")
_KEY_PART = re.compile(r"[^\s:\x00-\x1f]{1,100}")
MAX_ASSIGNMENTS = 5


@dataclass(frozen=True)
class Failure:
    line: int
    kind: str      # a known record type, "header" or "file"; never a value from the file
    reason: str    # fixed text


@dataclass
class Parsed:
    header: dict | None = None
    file_sha256: str = ""
    records: dict[str, list[tuple[int, dict]]] = field(default_factory=lambda: {t: [] for t in TYPES})
    failures: list[Failure] = field(default_factory=list)


def _int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _time(v) -> bool:
    return _int(v) and v >= 0


def _no_constant(name):
    raise ValueError(name)


def _key_parts(v, table: str, n: int = 3) -> list[str] | None:
    if not isinstance(v, str):
        return None
    parts = v.split(":")
    if len(parts) != n or parts[1] != table or not all(_KEY_PART.fullmatch(p) for p in parts):
        return None
    return parts


# -- the header ---------------------------------------------------------------------------------------------------

def _check_header(h: dict, expect_format: str, out: list[str]) -> None:
    if h.get("type") != "header":
        out.append("the first line is not the header")
    if h.get("format") != expect_format:
        out.append("the format is not the expected one")
    if h.get("version") != FORMAT_VERSION or not _int(h.get("version")):
        out.append(f"the format version is not {FORMAT_VERSION}")
    if not _time(h.get("exported_at")):
        out.append("exported_at is not a time")
    counts = h.get("counts")
    if not isinstance(counts, dict) or not all(_int(n) and n >= 0 for n in counts.values()):
        out.append("counts is not a map of record counts")
    schema = h.get("schema")
    if (not isinstance(schema, dict) or not isinstance(schema.get("fingerprint"), str)
            or not _HEX64.fullmatch(schema["fingerprint"]) or not _int(schema.get("migrations"))
            or schema["migrations"] < 0 or not isinstance(schema.get("latest_migration"), str)
            or not schema["latest_migration"]):
        out.append("the schema block is missing or malformed (fingerprint, migrations, latest_migration)")
    recs = h.get("records")
    if not isinstance(recs, dict) or not all(
            isinstance(v, dict) and _int(v.get("count")) and isinstance(v.get("sha256"), str)
            and _HEX64.fullmatch(v["sha256"]) for v in recs.values()):
        out.append("records is not a map of count and sha256 per record type")


# -- one record, against the core's constraints -----------------------------------------------------------------------

def _opt_time(r: dict, f: str, out: list[str], required: bool = False) -> None:
    v = r.get(f)
    if v is None and not required and f in r:
        return
    if not _time(v):
        out.append(f"{f} is not a time" if required or f in r else f"{f} is missing")


UNNAMED = "Unnamed device"


def device_label(r: dict) -> str:
    """The core's label of an exported device. The core needs 1 to ``NAME_MAX`` characters; a device the Backend left
    without a label (null or blank) takes its logical device id when that fits, else ``Unnamed device``."""
    label = r.get("label")
    if isinstance(label, str) and devices.clean_name(label) is not None:
        return devices.clean_name(label)
    device_id = r.get("device_id")
    if isinstance(device_id, str) and devices.clean_name(device_id) is not None:
        return devices.clean_name(device_id)
    return UNNAMED


def _check_record(t: str, r: dict) -> tuple[list[str], list[str]]:
    """(reasons, references): a record's own failures, and the (type, source_key) pairs it refers to that the file
    must hold. Fields that mean nothing to the core are checked for their shape only."""
    out: list[str] = []
    refs: list[tuple[str, str]] = []
    if _key_parts(r.get("source_key"), _TABLE[t], 4 if t == "fleet_member" else 3) is None:
        out.append("source_key is not <prefix>:<table>:<id>")

    def ref(f: str, to: str, table: str, nullable: bool = False) -> None:
        v = r.get(f)
        if v is None and nullable and f in r:
            return
        if _key_parts(v, table) is None:
            out.append(f"{f} is not a {to} key")
        else:
            refs.append((to, v))

    def boolean(f: str) -> None:
        if not isinstance(r.get(f), bool):
            out.append(f"{f} is not true or false")

    if t == "user":
        if not isinstance(r.get("email"), str):
            out.append("email is missing")
        else:
            try:
                identity.normalize_address(r["email"])
            except identity.IdentityRefused:
                out.append("email is not an address")
        if r.get("role") not in USER_ROLES:
            out.append("role is not administrator or user")
        _opt_time(r, "created_at", out, True)
        ref("invited_by", "user", "users", True)
        boolean("is_test")
        boolean("observations_withheld")
        _opt_time(r, "test_expires_at", out)
    elif t == "fleet":
        if not isinstance(r.get("name"), str) or devices.clean_name(r["name"]) is None:
            out.append(f"name is not 1 to {devices.NAME_MAX} characters")
        ref("owner", "user", "users")
        _opt_time(r, "created_at", out, True)
        _opt_time(r, "deleted_at", out)
    elif t == "fleet_member":
        ref("fleet", "fleet", "fleets")
        ref("user", "user", "users")
        if r.get("role") not in MEMBER_ROLES:
            out.append("role is not owner or member")
        _opt_time(r, "since", out, True)
    elif t == "device_assignment":
        ref("device", "device", "gateways")
        ref("user", "user", "users", True)
        _opt_time(r, "assigned_at", out, True)
        _opt_time(r, "revoked_at", out)
        boolean("active")
        ref("assigned_by", "user", "users", True)
        ref("revoked_by", "user", "users", True)
        if isinstance(r.get("active"), bool) and r["active"] != (r.get("revoked_at") is None):
            out.append("active does not match revoked_at")
        if _time(r.get("assigned_at")) and _time(r.get("revoked_at")) and r["revoked_at"] < r["assigned_at"]:
            out.append("revoked_at is before assigned_at")
    else:  # device, unassigned_device
        if r.get("label") is not None and (not isinstance(r["label"], str) or len(r["label"].strip()) > devices.NAME_MAX):
            out.append(f"label is not text of at most {devices.NAME_MAX} characters, or null")
        if r.get("role") not in ROLE_MAP:
            out.append("role is not one the core maps")
        if r.get("enrolment_state") not in ENROLMENT_STATES:
            out.append("enrolment_state is not pending, active or revoked")
        if r.get("transport") not in TRANSPORTS:
            out.append("transport is not websocket or mqtt")
        if r.get("device_id") is not None and not isinstance(r.get("device_id"), str):
            out.append("device_id is not text or null")
        boolean("is_test_board")
        _opt_time(r, "enrolled_at", out, True)
        ref("owner_user", "user", "users", True)
        if t == "device":
            ref("fleet", "fleet", "fleets")
            _opt_time(r, "fleet_since", out)
    return out, refs


# -- the file --------------------------------------------------------------------------------------------------------

def parse(data: bytes, expect_format: str) -> Parsed:
    """Everything that can be checked without writing: the header, the counts and hashes, each record, and the
    references between them. ``Parsed.failures`` is empty when the file may be imported."""
    p = Parsed(file_sha256=hashlib.sha256(data).hexdigest())
    fails = p.failures
    if not data:
        fails.append(Failure(1, "file", "the file is empty"))
        return p
    lines = data.split(b"\n")
    if lines[-1] != b"":
        fails.append(Failure(len(lines), "file", "the last line has no newline (a truncated file)"))
    else:
        lines.pop()
    actual: dict[str, int] = {}
    digests: dict[str, "hashlib._Hash"] = {}
    parsed: list[tuple[int, str, dict, list[tuple[str, str]]]] = []
    prefix: str | None = None
    for n, raw in enumerate(lines, 1):
        try:
            obj = json.loads(raw.decode("utf-8"), parse_constant=_no_constant)
        except (UnicodeDecodeError, ValueError, RecursionError):
            fails.append(Failure(n, "file", "the line is not valid UTF-8 JSON"))
            continue
        if not isinstance(obj, dict):
            fails.append(Failure(n, "header" if n == 1 else "file", "the line is not a JSON object"))
            continue
        if n == 1:
            p.header = obj
            reasons: list[str] = []
            _check_header(obj, expect_format, reasons)
            fails.extend(Failure(1, "header", x) for x in reasons)
            continue
        t = obj.get("type")
        if not isinstance(t, str) or t not in TYPES:
            fails.append(Failure(n, "file", "the record type is not one the importer knows"))
            continue
        actual[t] = actual.get(t, 0) + 1
        digests.setdefault(t, hashlib.sha256()).update(raw + b"\n")
        reasons, refs = _check_record(t, obj)
        key = obj.get("source_key")
        if isinstance(key, str) and key.count(":") >= 2:
            pre = key.split(":", 1)[0]
            if prefix is None:
                prefix = pre
            elif pre != prefix:
                reasons.append("source_key has another prefix than the file's first record")
        fails.extend(Failure(n, t, x) for x in reasons)
        parsed.append((n, t, obj, refs))
        p.records[t].append((n, obj))
    if p.header is None and not any(f.line == 1 for f in fails):
        fails.append(Failure(1, "header", "the file has no header"))
    _check_integrity(p, actual, digests)
    _check_references(p, parsed)
    return p


def _check_integrity(p: Parsed, actual: dict[str, int], digests: dict) -> None:
    h = p.header
    if h is None or not isinstance(h.get("counts"), dict) or not isinstance(h.get("records"), dict):
        return
    if h["counts"] != actual:
        p.failures.append(Failure(1, "header", "counts differ from the records in the file"))
    for t in sorted(set(h["records"]) | set(actual)):
        meta = h["records"].get(t)
        if t not in TYPES:
            p.failures.append(Failure(1, "header", "records names a record type the importer does not know"))
        elif meta is None:
            p.failures.append(Failure(1, "header", f"records has no entry for {t}"))
        elif meta.get("count") != actual.get(t, 0):
            p.failures.append(Failure(1, "header", f"the count of {t} in records differs from the file"))
        elif t in actual and meta.get("sha256") != digests[t].hexdigest():
            p.failures.append(Failure(1, "header", f"the sha256 of {t} differs from the file's lines"))
        elif t not in actual and meta.get("sha256") != hashlib.sha256(b"").hexdigest():
            p.failures.append(Failure(1, "header", f"the sha256 of {t} differs from the file's lines"))


def _check_references(p: Parsed, parsed: list) -> None:
    # The kinds a record refers to (a fleet member and an assignment are never referred to).
    keys: dict[str, set[str]] = {"user": set(), "fleet": set(), "device": set()}
    seen: set[str] = set()
    for n, t, r, _ in parsed:
        k = r.get("source_key")
        if not isinstance(k, str):
            continue
        if k in seen:
            p.failures.append(Failure(n, t, "source_key appears twice in the file"))
        seen.add(k)
        group = "device" if t in ("device", "unassigned_device") else t
        if group in keys:
            keys[group].add(k)
    addresses: set[str] = set()
    pairs: set[tuple[str, str]] = set()
    live: set[str] = set()
    fleet_owner: dict[str, str] = {}
    for n, t, r, _ in parsed:
        if t == "fleet" and isinstance(r.get("owner"), str) and isinstance(r.get("source_key"), str):
            fleet_owner[r["source_key"]] = r["owner"]
    for n, t, r, refs in parsed:
        for to, k in refs:
            if k not in keys.get(to, ()):
                p.failures.append(Failure(n, t, f"a reference to a {to} that is not in the file"))
        if t == "user" and isinstance(r.get("email"), str):
            try:
                a = identity.normalize_address(r["email"])
            except identity.IdentityRefused:
                continue
            if a in addresses:
                p.failures.append(Failure(n, t, "email repeats another user's address"))
            addresses.add(a)
        elif t == "fleet_member" and isinstance(r.get("fleet"), str) and isinstance(r.get("user"), str):
            if (r["fleet"], r["user"]) in pairs:
                p.failures.append(Failure(n, t, "the user holds two roles in the fleet"))
            pairs.add((r["fleet"], r["user"]))
            owner = fleet_owner.get(r["fleet"])
            if owner is not None and r.get("role") in MEMBER_ROLES and (r["user"] == owner) != (r["role"] == "owner"):
                p.failures.append(Failure(n, t, "role does not match the fleet's owner"))
        elif t == "device_assignment" and r.get("active") is True and isinstance(r.get("device"), str):
            if r["device"] in live:
                p.failures.append(Failure(n, t, "the device has two active assignments"))
            live.add(r["device"])


# -- the write ------------------------------------------------------------------------------------------------------

class Tally:
    def __init__(self) -> None:
        self.t = {t: {"in_file": 0, "imported": 0, "unchanged": 0, "skipped": {}} for t in TYPES}
        self.t["user"]["linked_existing"] = 0

    def seen(self, t: str) -> None:
        self.t[t]["in_file"] += 1

    def imported(self, t: str) -> None:
        self.t[t]["imported"] += 1

    def unchanged(self, t: str) -> None:
        self.t[t]["unchanged"] += 1

    def skipped(self, t: str, reason: str) -> None:
        s = self.t[t]["skipped"]
        s[reason] = s.get(reason, 0) + 1

    def report(self) -> dict:
        return self.t


def _mapped(conn: sqlite3.Connection, key: str, kind: str) -> str | None:
    hit = operations.import_lookup(conn, key)
    if hit is None:
        return None
    if hit[0] != kind:
        raise _Refused("the source key was imported as another kind of record")
    return hit[1]


class _Refused(Exception):
    pass


def apply(conn: sqlite3.Connection, p: Parsed, now: int) -> tuple[dict, list[Failure]]:
    """Write every record in the caller's open transaction. Returns the report and the failures of records the core's
    rules refused; with any failure the caller rolls back."""
    tally = Tally()
    fails: list[Failure] = []
    new_fleets: set[str] = set()
    to_revoke: list[str] = []

    def guarded(line: int, t: str, fn) -> None:
        conn.execute("SAVEPOINT rec")
        try:
            fn()
        except (devices.DevicesRefused, identity.IdentityRefused, _Refused, sqlite3.IntegrityError) as e:
            conn.execute("ROLLBACK TO rec")
            code = e.code if isinstance(e, devices.DevicesRefused) else None
            why = f"the core refuses it ({code})" if code else "the core refuses it"
            fails.append(Failure(line, t, why))
        conn.execute("RELEASE rec")

    def run(t: str, line: int, r: dict, make) -> None:
        """Count one record whose handling is ``make() -> 'imported' | 'unchanged' | ('skipped', reason)``."""
        tally.seen(t)

        def one() -> None:
            res = make()
            if res == "imported":
                tally.imported(t)
            elif res == "unchanged":
                tally.unchanged(t)
            else:
                tally.skipped(t, res[1])

        guarded(line, t, one)

    users = p.records["user"]
    for line, r in users:
        def make_user(r=r):
            key = r["source_key"]
            if _mapped(conn, key, "user") is not None:
                return "unchanged"
            if r["is_test"]:
                return ("skipped", "test_account")
            acct, created = identity.import_account(conn, r["email"], r["role"] == "administrator", r["created_at"],
                                                    now, key)
            operations.import_record(conn, key, "user", acct, now)
            if not created:
                tally.t["user"]["linked_existing"] += 1
                return "unchanged"
            return "imported"
        run("user", line, r, make_user)

    for line, r in p.records["fleet"]:
        def make_fleet(r=r):
            key = r["source_key"]
            if _mapped(conn, key, "fleet") is not None:
                return "unchanged"
            if r["deleted_at"] is not None:
                return ("skipped", "deleted_fleet")
            owner = _mapped(conn, r["owner"], "user")
            if owner is None:
                return ("skipped", "owner_not_imported")
            fleet_id = devices.import_fleet(conn, r["name"].strip(), owner, r["created_at"], now)
            operations.import_record(conn, key, "fleet", fleet_id, now)
            new_fleets.add(fleet_id)
            return "imported"
        run("fleet", line, r, make_fleet)

    for line, r in p.records["fleet_member"]:
        def make_member(r=r):
            key = r["source_key"]
            if _mapped(conn, key, "fleet_member") is not None:
                return "unchanged"
            fleet_id = _mapped(conn, r["fleet"], "fleet")
            if fleet_id is None:
                return ("skipped", "fleet_not_imported")
            account = _mapped(conn, r["user"], "user")
            if account is None:
                return ("skipped", "user_not_imported")
            if r["role"] == "owner":
                if devices.fleet_role(conn, fleet_id, account) != "owner":
                    raise _Refused("the owner is not the fleet's owner")
                created = fleet_id in new_fleets
            else:
                created = devices.import_role(conn, fleet_id, account, "member", r["since"], now)
            operations.import_record(conn, key, "fleet_member", f"{fleet_id}:{account}", now)
            return "imported" if created else "unchanged"
        run("fleet_member", line, r, make_member)

    both = [(n, "device", r) for n, r in p.records["device"]] + [
        (n, "unassigned_device", r) for n, r in p.records["unassigned_device"]]
    for line, t, r in sorted(both, key=lambda x: x[0]):
        if t == "unassigned_device":
            tally.seen(t)
            tally.skipped(t, "no_fleet")
            continue

        def make_device(r=r):
            key = r["source_key"]
            if _mapped(conn, key, "device") is not None:
                return "unchanged"
            fleet_id = _mapped(conn, r["fleet"], "fleet")
            if fleet_id is None:
                return ("skipped", "fleet_not_imported")
            device_id = devices.import_device(conn, fleet_id, ROLE_MAP[r["role"]], device_label(r), r["enrolled_at"],
                                              now)
            operations.import_record(conn, key, "device", device_id, now)
            if r["enrolment_state"] == "revoked":
                to_revoke.append(device_id)
            return "imported"
        run("device", line, r, make_device)

    for line, r in p.records["device_assignment"]:
        def make_assignment(r=r):
            key = r["source_key"]
            if _mapped(conn, key, "device_assignment") is not None:
                return "unchanged"
            if r["user"] is None:
                return ("skipped", "no_user")
            device_id = _mapped(conn, r["device"], "device")
            if device_id is None:
                return ("skipped", "device_not_imported")
            account = _mapped(conn, r["user"], "user")
            if account is None:
                return ("skipped", "user_not_imported")
            why = devices.assignment_skip(conn, device_id, account)
            if why is not None:
                return ("skipped", {"unsupported": "device_not_companion"}.get(why, why))
            by = _mapped(conn, r["assigned_by"], "user") if r["assigned_by"] else None
            end_by = _mapped(conn, r["revoked_by"], "user") if r["revoked_by"] else None
            asg = devices.import_assignment(conn, device_id, account, r["assigned_at"], by or "backend import",
                                            r["revoked_at"], end_by)
            operations.import_record(conn, key, "device_assignment", asg, now)
            return "imported"
        run("device_assignment", line, r, make_assignment)

    for device_id in to_revoke:
        devices.import_revoke(conn, device_id)
    return tally.report(), fails


def summary(p: Parsed, report: dict) -> str:
    h = p.header or {}
    return json.dumps({"format": h.get("format"), "version": h.get("version"), "exported_at": h.get("exported_at"),
                       "file_sha256": p.file_sha256, "schema": h.get("schema"),
                       "imported": {t: report[t]["imported"] for t in TYPES}}, sort_keys=True)


def run_import(conn: sqlite3.Connection, data: bytes, expect_format: str, now: int, dry_run: bool
               ) -> tuple[dict | None, list[Failure]]:
    """Validate, then write in one transaction (rolled back for a dry run or on any failure). Returns the report, or
    None with every failure when the file is refused; in that case nothing was written."""
    p = parse(data, expect_format)
    if p.failures:
        return None, p.failures
    conn.execute("BEGIN IMMEDIATE")
    try:
        report, fails = apply(conn, p, now)
        if fails:
            conn.execute("ROLLBACK")
            return None, fails
        if any(report[t]["imported"] for t in TYPES):
            identity.audit_note(conn, now, "backend_import", "import", summary(p, report))
        conn.execute("ROLLBACK" if dry_run else "COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    return report, []
