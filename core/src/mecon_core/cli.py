"""``mecon-core`` (or ``python -m mecon_core``): the service and its operator commands (core/README.md, "Commands").

    mecon-core [--config PATH] serve                       start the service (refuses and says why on a bad start)
    mecon-core [--config PATH] --check-config              0 when the config file is valid, 1 and the reason when not
    mecon-core [--config PATH] check                       full integrity_check and foreign_key_check, and the
                                                           migration guard, of every file; safe while serving
    mecon-core [--config PATH] status                      instance id, versions and migration state, read from the
                                                           data directory
    mecon-core [--config PATH] backup DIR                  online backup of every file into a new directory in DIR
    mecon-core restore-check FILE                          check a backup copy (sha256, integrity, migration state)
    mecon-core [--config PATH] migrate up [--module M [--to N]]
    mecon-core [--config PATH] migrate down --module M [--to N]
                                                           online backup first; the service must be stopped

The config file is ``--config``, else ``$MECON_CORE_CONFIG``, else ``/etc/mecon-core/config.toml``.
Exit status: 0 done, 1 refused or failed (the reason is printed), 2 usage.
"""
from __future__ import annotations

import argparse
import json
import sqlite3
import sys

from . import backup as B
from .config import ConfigError, config_path, load
from .errors import StartRefused
from .registry import MODULES
from .service import Core, secure_process


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="mecon-core", description="MECON public Backend core")
    p.add_argument("--config", help="the TOML config file")
    p.add_argument("--check-config", action="store_true", help="check the config file and exit")
    sub = p.add_subparsers(dest="command")
    sub.add_parser("serve", help="start the service")
    sub.add_parser("check", help="full integrity check of every file")
    sub.add_parser("status", help="instance id, versions and migration state, read from the data directory")
    b = sub.add_parser("backup", help="online backup into a new directory under DIR")
    b.add_argument("dir")
    r = sub.add_parser("restore-check", help="check a backup copy")
    r.add_argument("file")
    m = sub.add_parser("migrate", help="apply or undo migration steps (backup first)")
    m.add_argument("direction", choices=["up", "down"])
    m.add_argument("--module", choices=[s.name for s in MODULES])
    m.add_argument("--to", type=int)
    return p


def _say(msg: str) -> None:
    print(msg, file=sys.stderr)


def main(argv: list[str] | None = None) -> int:
    secure_process()
    args = _parser().parse_args(sys.argv[1:] if argv is None else argv)
    if args.command == "restore-check":
        try:
            report = B.restore_check(args.file, MODULES)
        except B.CheckFailed as e:
            _say(f"restore-check failed: {e}")
            return 1
        print(json.dumps(report, sort_keys=True))
        return 0
    path = config_path(args.config)
    try:
        cfg = load(path)
    except ConfigError as e:
        _say(f"config refused: {e}")
        return 1
    if args.check_config:
        print(f"config ok: {path} (config_version {cfg.config_version})")
        return 0
    if args.command is None:
        _parser().print_usage(sys.stderr)
        return 2
    core = Core(cfg)
    if args.command == "serve":
        return _serve(core)
    if args.command == "check":
        results = core.full_check()
        bad = {f: p for f, p in results.items() if p}
        for f, problems in results.items():
            print(f"{f}: {'ok' if not problems else '; '.join(problems[:5])}")
        return 1 if bad else 0
    if args.command == "status":
        try:
            print(json.dumps(core.status(), sort_keys=True, indent=2))
        except (StartRefused, sqlite3.DatabaseError) as e:
            _say(f"status failed: {e}")
            return 1
        return 0
    if args.command == "backup":
        try:
            out = core.backup(args.dir)
        except (B.BackupFailed, OSError) as e:
            _say(f"backup failed: {e}")
            return 1
        print(out)
        return 0
    if args.command == "migrate":
        return _migrate(core, args)
    return 2


def _migrate(core: Core, args: argparse.Namespace) -> int:
    if args.direction == "down" and not args.module:
        _say("migrate down needs --module")
        return 2
    if args.to is not None and not args.module:
        _say("--to needs --module: each module has its own versions")
        return 2
    lock = core.lock
    try:
        core.secure_dirs()
        lock.acquire()
    except StartRefused as e:
        _say(f"migrate refused: {e} (stop the service first)")
        return 1
    try:
        core.check_start()
        if args.direction == "up":
            done = core.migrate_up(args.module, args.to)
        else:
            done = core.migrate_down(args.module, args.to)
    except StartRefused as e:
        _say(f"migrate refused: {e}")
        return 1
    except (ValueError, B.BackupFailed) as e:
        _say(f"migrate failed: {e}")
        return 1
    finally:
        lock.release()
    if core.last_backup:
        print(f"backup: {core.last_backup}")
    for module, versions in done.items():
        print(f"{module}: {args.direction} {' '.join(map(str, versions))}")
    if not done:
        print("nothing to do")
    return 0


def _serve(core: Core) -> int:
    try:
        core.open()
    except StartRefused as e:
        _say(f"start refused: {e}")
        return 1
    import uvicorn

    from .app import create_app

    print(f"mecon-core ready on {core.cfg.host}:{core.cfg.port}, instance "
          f"{(core.instance or {}).get('instance_id')}", file=sys.stderr, flush=True)
    uvicorn.run(create_app(core), host=core.cfg.host, port=core.cfg.port, server_header=False, date_header=False,
                access_log=False, log_level="warning")
    return 0
