"""Test credentials for the authority file (``fileauthority.py``).

    python -m mecon_coverage.credentials new --file authority.json --kind adapter --source src_0123456789abcdef
    python -m mecon_coverage.credentials revoke --file authority.json --prefix <first hex digits of its hash>

``new`` prints the token once, on standard output, and stores only its SHA-256. ``list`` shows each credential's hash
prefix, kind, source and whether it is revoked, never a token.
"""
from __future__ import annotations

import argparse
import json
import os
import secrets
import sys
import tempfile

from .fileauthority import KINDS, load, token_hash

TOKEN_PREFIX = "mcv_"


def _write(path: str, data: dict) -> None:
    """Replaces the file atomically, mode 600, so a reader never sees half of it."""
    d = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".authority.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, sort_keys=True)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def _read(path: str) -> dict:
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    load(path)  # the same checks the service makes
    return data


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m mecon_coverage.credentials")
    sub = p.add_subparsers(dest="cmd", required=True)
    n = sub.add_parser("new")
    n.add_argument("--file", required=True)
    n.add_argument("--kind", required=True, choices=KINDS)
    n.add_argument("--source", help="the source_id (not for a peer)")
    r = sub.add_parser("revoke")
    r.add_argument("--file", required=True)
    r.add_argument("--prefix", required=True, help="at least 8 hex digits of the credential's hash")
    ls = sub.add_parser("list")
    ls.add_argument("--file", required=True)
    a = p.parse_args(argv)

    data = _read(a.file)
    creds = data.setdefault("credentials", [])
    if a.cmd == "new":
        if (a.kind == "peer") != (a.source is None):
            p.error("a peer credential names no source; every other kind names one")
        if a.source and a.source not in {s.get("source_id") for s in data.get("sources", [])}:
            p.error("no such source in the file")
        token = TOKEN_PREFIX + secrets.token_urlsafe(32)
        entry = {"sha256": token_hash(token), "kind": a.kind, "revoked": False}
        if a.source:
            entry["source_id"] = a.source
        creds.append(entry)
        _write(a.file, data)
        print(token)
        return 0
    if a.cmd == "revoke":
        if len(a.prefix) < 8:
            p.error("give at least 8 hex digits")
        hits = [c for c in creds if c["sha256"].startswith(a.prefix.lower())]
        if len(hits) != 1:
            p.error(f"{len(hits)} credentials match that prefix; it must be exactly one")
        hits[0]["revoked"] = True
        _write(a.file, data)
        return 0
    for c in creds:
        print(c["sha256"][:12], c["kind"], c.get("source_id", "-"), "revoked" if c.get("revoked") else "active")
    return 0


if __name__ == "__main__":
    sys.exit(main())
