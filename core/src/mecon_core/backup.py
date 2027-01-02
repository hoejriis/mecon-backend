"""Online backup and restore check (core/README.md, "Backup").

``backup`` copies every database file with SQLite's online backup API, which reads one consistent snapshot while the
service keeps running. Each copy is turned into a single rollback-journal file, checked with ``integrity_check`` and
``foreign_key_check``, synced, and given a ``<name>.sha256`` file in ``sha256sum`` format. The set is written into a
``.partial`` directory that is renamed only when every copy has passed, so a directory without that suffix is whole.
``SHA256SUMS`` (``sha256sum -c`` reads it) is written last and names every copy and the sealed root: one digest over the
whole set (``jr-backup``). It finds a damaged, missing or exchanged file; it is not a signature.

With ``sealed_root`` (a core with ``[deployment]``), the set also carries ``root-seal.json``, with its own ``.sha256``:
the Deployment's root key sealed to the recovery key (the join-recovery contract's ``jr-backup-root-seal``). It is the
one secret a backup carries, and only the recovery key, unwrapped by its passphrase, opens it
(``mecon-core deployment open-sealed-root``). The backup holds no other key.

``restore_check`` checks a copy without touching it: the sha256 file (when present) must match; the copy, opened
read-only and immutable (no scratch copy, no temporary space), must pass the full integrity check; and its migration
state must be one this code accepts. ``restore_check_set`` checks a whole set: exactly the files ``SHA256SUMS`` names,
with those digests, and each database copy as above.
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import sqlite3
import time
import urllib.parse
from collections.abc import Callable, Iterable, Mapping

from . import migrations as M
from .db import connect
from .integrity import full_check


class BackupFailed(Exception):
    pass


class CheckFailed(Exception):
    pass


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _fsync(path: str) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def copy_file(src_path: str, dest_path: str, *, busy_timeout_ms: int) -> None:
    """One online copy, checked and synced. Raises ``BackupFailed`` (and leaves no copy) if the copy fails its check."""
    src = connect(src_path, busy_timeout_ms=busy_timeout_ms, read_only=True)
    try:
        dest = sqlite3.connect(dest_path, isolation_level=None)
        try:
            src.backup(dest)
            dest.execute("PRAGMA journal_mode=DELETE")  # a single file, with no -wal beside it
            problems = full_check(dest)
        finally:
            dest.close()
    finally:
        src.close()
    if problems:
        os.unlink(dest_path)
        raise BackupFailed(f"the copy of {os.path.basename(src_path)} failed its check: {'; '.join(problems[:5])}")
    _fsync(dest_path)


SEALED_ROOT_FILE = "root-seal.json"
SUMS_FILE = "SHA256SUMS"
SUM_LINE = re.compile(r"([0-9a-f]{64})  ([a-z0-9_-]+\.sqlite3|root-seal\.json)")


def _write_new(path: str, data: bytes) -> None:
    with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())


def backup(files: Mapping[str, str], out_dir: str, *, busy_timeout_ms: int,
           clock: Callable[[], float] = time.time, label: str = "mecon-core", sealed_root: bytes | None = None) -> str:
    """Copy every existing file of ``files`` (``name -> path``) into a new directory under ``out_dir``; return it.
    ``sealed_root`` (the JSON of the root sealed to the recovery key) is written beside them as ``root-seal.json``."""
    os.makedirs(out_dir, mode=0o700, exist_ok=True)
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(clock()))
    base = os.path.join(out_dir, f"{label}-{stamp}")
    final, n = base, 1
    while os.path.exists(final) or os.path.exists(final + ".partial"):
        n += 1
        final = f"{base}-{n}"
    partial = final + ".partial"
    os.mkdir(partial, 0o700)
    sums: list[str] = []
    try:
        for name, path in sorted(files.items()):
            if not os.path.exists(path):
                continue  # a module file that was never created has nothing to keep
            copy = os.path.join(partial, f"{name}.sqlite3")
            copy_file(path, copy, busy_timeout_ms=busy_timeout_ms)
            sidecar = copy + ".sha256"
            with open(os.open(sidecar, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as f:
                sums.append(f"{sha256_file(copy)}  {name}.sqlite3\n")
                f.write(sums[-1])
                f.flush()
                os.fsync(f.fileno())
        if sealed_root is not None:
            seal = os.path.join(partial, SEALED_ROOT_FILE)
            _write_new(seal, sealed_root)
            sums.append(f"{sha256_file(seal)}  {SEALED_ROOT_FILE}\n")
            _write_new(seal + ".sha256", sums[-1].encode("ascii"))
        _write_new(os.path.join(partial, SUMS_FILE), "".join(sums).encode("ascii"))
        _fsync(partial)
        os.rename(partial, final)
        _fsync(out_dir)
    except BaseException:
        shutil.rmtree(partial, ignore_errors=True)
        raise
    return final


def restore_check(path: str, specs: Iterable[M.ModuleSpec]) -> dict:
    """Check a backup copy. Returns a report; raises ``CheckFailed`` with the reason when it does not pass."""
    if not os.path.isfile(path):
        raise CheckFailed(f"{path}: no such file")
    name = os.path.basename(path)
    file = name[: -len(".sqlite3")] if name.endswith(".sqlite3") else name
    report: dict = {"file": name}
    sidecar = path + ".sha256"
    digest = sha256_file(path)
    if os.path.exists(sidecar):
        with open(sidecar, encoding="utf-8") as f:
            recorded = f.read().split()[:1]
        if recorded != [digest]:
            raise CheckFailed(f"{name}: sha256 does not match {os.path.basename(sidecar)}")
        report["sha256"] = "matches"
    else:
        report["sha256"] = "no sha256 file"
    # Opened read-only and immutable: a backup is one rollback-journal file that nothing writes, so the check needs no
    # scratch copy, no temporary space (a read-only container has none) and leaves the file exactly as it was.
    uri = "file:" + urllib.parse.quote(os.path.abspath(path)) + "?mode=ro&immutable=1"
    conn = sqlite3.connect(uri, uri=True, isolation_level=None)
    try:
        conn.execute("PRAGMA query_only=ON")
        conn.execute("SELECT count(*) FROM sqlite_master").fetchone()
    except sqlite3.DatabaseError as e:
        conn.close()
        raise CheckFailed(f"{name}: not a database this code can open: {e}") from None
    try:
        try:
            problems = full_check(conn)
        except sqlite3.DatabaseError as e:
            problems = [str(e)]
        if problems:
            raise CheckFailed(f"{name}: {'; '.join(problems[:5])}")
        file_specs = [s for s in specs if s.file == file]
        try:
            M.verify(conn, file_specs, file)
        except M.MigrationRefused as e:
            raise CheckFailed(str(e)) from None
        report["integrity"] = "ok"
        report["schema"] = {s.name: M.current(conn, s.name) for s in file_specs}
    finally:
        conn.close()
    return report


def restore_check_set(path: str, specs: Iterable[M.ModuleSpec]) -> dict:
    """Check a whole backup directory against its ``SHA256SUMS``. Raises ``CheckFailed`` with the reason."""
    specs = list(specs)
    try:
        with open(os.path.join(path, SUMS_FILE), encoding="ascii") as f:
            lines = f.read().splitlines()
    except (OSError, UnicodeDecodeError):
        raise CheckFailed(f"{path}: no readable {SUMS_FILE} (an older backup has none: check its files one by one)") \
            from None
    sums: dict[str, str] = {}
    for line in lines:
        m = SUM_LINE.fullmatch(line)
        if m is None or m.group(2) in sums:
            raise CheckFailed(f"{SUMS_FILE}: a line is not a digest and one file of a backup")
        sums[m.group(2)] = m.group(1)
    if not sums:
        raise CheckFailed(f"{SUMS_FILE} names no file")
    present = {n for n in os.listdir(path) if n != SUMS_FILE and not n.endswith(".sha256")}
    if present != set(sums):
        raise CheckFailed(f"the backup is not the set {SUMS_FILE} names: missing {sorted(set(sums) - present)}, "
                          f"not named {sorted(present - set(sums))}")
    for name, digest in sums.items():
        if sha256_file(os.path.join(path, name)) != digest:
            raise CheckFailed(f"{name}: sha256 does not match {SUMS_FILE}")
    return {"backup": os.path.basename(os.path.normpath(path)), "sha256": "matches",
            "sealed_root": SEALED_ROOT_FILE in sums,
            "files": [restore_check(os.path.join(path, n), specs) for n in sums if n.endswith(".sqlite3")]}
