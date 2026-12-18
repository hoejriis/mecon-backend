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
    mecon-core [--config PATH] bootstrap-admin ADDRESS [--name NAME] [--print-link-to-file PATH]
                                                           the first Instance Admin, only while there is no account;
                                                           prints one bearer sign-in link (single use, 15 minutes)
    mecon-core [--config PATH] invite ADDRESS [--admin] [--name NAME] [--print-link-to-file PATH]
                                                           an invited account: its invitation mailed (7 days) with
                                                           SMTP configured, else a printed bearer link (15 minutes)
    mecon-core [--config PATH] recover ACCOUNT --address NEW [--confirm CURRENT] [--print-link-to-file PATH]
                                                           ends every session of ACCOUNT (an id or its address) and
                                                           moves its sign-in to NEW; an Instance Admin needs
                                                           --confirm with its current address
    mecon-core [--config PATH] disable ACCOUNT             disables ACCOUNT, ends every session it has and
                                                           ends every assignment it holds (by the system)
    mecon-core [--config PATH] fleet create NAME --owner ACCOUNT
    mecon-core [--config PATH] fleet grant FLEET ACCOUNT --role owner|member
    mecon-core [--config PATH] fleet remove FLEET ACCOUNT  refused for the last owner, and for an account that
                                                           holds a device of the fleet
    mecon-core [--config PATH] device add FLEET --role companion|repeater --label LABEL
                                                           a record only: no node key, not enrolled, not reachable
    mecon-core [--config PATH] assign DEVICE ACCOUNT
    mecon-core [--config PATH] unassign DEVICE
    mecon-core [--config PATH] access audit [--fleet FLEET | --device DEVICE]
                                                           the devices audit log, ids and times only (JSON lines)
    mecon-core [--config PATH] signer keygen FILE [--avoid INSTANCE_ID ...]
                                                           a new manager key in the new file FILE (mode 600); prints
                                                           only the public key and the instance id derived from it,
                                                           whose first 6 bytes differ from --avoid's (16 tries)
    mecon-core [--config PATH] deployment create ROOT_KEY_FILE RECOVERY_FILE
                                                           a new Deployment in this data directory: the root key
                                                           in the new file ROOT_KEY_FILE (mode 600) and the
                                                           genesis key wrapped by a passphrase (asked twice at the
                                                           terminal) in the new file RECOVERY_FILE; prints only
                                                           public values
    mecon-core [--config PATH] deployment show             the held authority set and its Deployment (public)
    mecon-core [--config PATH] deployment rotate-root      a new root key at the next epoch: the old root signs the
                                                           rotation statement, the new root signs the next set; the
                                                           new key replaces the root key file (mode 600, never shown);
                                                           prints only public values. Restart the serving process.
                                                           Refused when the root key file is a mount point or its
                                                           directory is not writable
    mecon-core [--config PATH] deployment finish-rotation  after a stop between a rotation's commit and the file
                                                           replace: moves the waiting .new root key file into place,
                                                           only when it is the stored current root
    mecon-core [--config PATH] deployment revoke-manager MANAGER_ID
                                                           revokes a member of the held set and issues the next set
                                                           without it; prints only public values
    mecon-core deployment open-sealed-root BACKUP RECOVERY_FILE
                                                           checks that a backup's sealed root opens with the
                                                           recovery key (passphrase asked at the terminal) and is
                                                           the root it names; prints the root's public key only

    mecon-core [--config PATH] custody kek-init            the first key-encryption key (generation kek-1) in
                                                           [custody] kek_dir (mode 600, never shown)
    mecon-core [--config PATH] custody kek-rotate          a new KEK generation; every copy that opens is re-wrapped
                                                           in one transaction; the old generation is kept (retired)
    mecon-core [--config PATH] custody kek-destroy N       destroy retired generation N (its file), once no retained
                                                           backup needs it; refused while a copy is wrapped under it
    mecon-core [--config PATH] custody kek-status          the generations (ids and states) and whether the current
                                                           one can be read
    mecon-core [--config PATH] custody job DEVICE [--receive-only]
                                                           the identity job of DEVICE's assignment: custody pending,
                                                           the job id, the recipient and the assignment's stamp
    mecon-core [--config PATH] custody accept FILE         accept the export in FILE (JSON): prints the answer, or the
                                                           refusal's code, which is also audited; exit 1 on a refusal
    mecon-core [--config PATH] custody status DEVICE       the status view of DEVICE's newest custody (JSON)
    mecon-core [--config PATH] custody audit               the custody audit log (JSON lines; ids and codes only)

A passphrase is read only at the terminal (``getpass``), never from an argument or the environment.

A printed link goes to stdout only when stdout is a terminal; otherwise the command is refused before it changes
anything unless --print-link-to-file names a new file, which is created mode 600 and receives the link instead.

The config file is ``--config``, else ``$MECON_CORE_CONFIG``, else ``/etc/mecon-core/config.toml``.
Exit status: 0 done, 1 refused or failed (the reason is printed), 2 usage.
"""
from __future__ import annotations

import argparse
import getpass
import json
import os
import re
import sqlite3
import sys

from . import backup as B
from .config import ConfigError, config_path, load
from .db import connect, transaction
from .custody import api as custody_api
from .devices import api as devices_api
from .errors import StartRefused
from .federation import api as federation_api
from .identity import api as identity_api
from .registry import MODULES
from .service import Core, secure_process

GRACEFUL_STOP_S = 5
IDENTITY_COMMANDS = ("bootstrap-admin", "invite", "recover", "disable")
DEVICES_COMMANDS = ("fleet", "device", "assign", "unassign", "access")
MAX_EXPORT_FILE = 16384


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
    bs = sub.add_parser("bootstrap-admin", help="make the first Instance Admin and print its sign-in link")
    bs.add_argument("address")
    bs.add_argument("--name", help="display name (the address by default)")
    bs.add_argument("--print-link-to-file", metavar="PATH", help="write the link to this new file (mode 600)")
    inv = sub.add_parser("invite", help="invite an account; mail its link, or print it without SMTP")
    inv.add_argument("address")
    inv.add_argument("--admin", action="store_true", help="the account is an Instance Admin")
    inv.add_argument("--name", help="display name (the address by default)")
    inv.add_argument("--print-link-to-file", metavar="PATH", help="write a printed link to this new file (mode 600)")
    rc = sub.add_parser("recover", help="end an account's sessions and send a new sign-in link to a new address")
    rc.add_argument("account", help="the account's id or its current address")
    rc.add_argument("--address", required=True, help="the account's new sign-in address")
    rc.add_argument("--confirm", metavar="CURRENT", help="the account's current address (needed for an Instance Admin)")
    rc.add_argument("--print-link-to-file", metavar="PATH", help="write a printed link to this new file (mode 600)")
    ds = sub.add_parser("disable", help="disable an account and end every session it has")
    ds.add_argument("account", help="the account's id or its address")
    fl = sub.add_parser("fleet", help="create a fleet, grant or remove a fleet role").add_subparsers(
        dest="action", required=True)
    fc = fl.add_parser("create", help="a new fleet with its first owner")
    fc.add_argument("name")
    fc.add_argument("--owner", required=True, help="the owner's account id or address")
    fg = fl.add_parser("grant", help="grant an account a role in a fleet, or change its role")
    fg.add_argument("fleet")
    fg.add_argument("account")
    fg.add_argument("--role", required=True, choices=devices_api.FLEET_ROLES)
    fr = fl.add_parser("remove", help="remove an account's role in a fleet")
    fr.add_argument("fleet")
    fr.add_argument("account")
    dv = sub.add_parser("device", help="register a device record").add_subparsers(dest="action", required=True)
    da = dv.add_parser("add", help="a device record only: no node key, not enrolled, cannot be reached")
    da.add_argument("fleet")
    da.add_argument("--role", required=True, choices=devices_api.DEVICE_ROLES)
    da.add_argument("--label", required=True)
    asg = sub.add_parser("assign", help="assign a Companion to an account")
    asg.add_argument("device")
    asg.add_argument("account")
    un = sub.add_parser("unassign", help="end a device's assignment")
    un.add_argument("device")
    ac = sub.add_parser("access", help="the devices audit log").add_subparsers(dest="action", required=True)
    au = ac.add_parser("audit", help="audit entries, ids and times only, as JSON lines")
    which = au.add_mutually_exclusive_group()
    which.add_argument("--fleet")
    which.add_argument("--device")
    cu = sub.add_parser("custody", help="identity custody: the KEK, identity jobs and exports").add_subparsers(
        dest="action", required=True)
    cu.add_parser("kek-init", help="the first key-encryption key")
    cu.add_parser("kek-rotate", help="a new KEK generation; every copy re-wrapped in one transaction")
    kd = cu.add_parser("kek-destroy", help="destroy a retired KEK generation")
    kd.add_argument("generation", type=int)
    cu.add_parser("kek-status", help="the KEK generations and whether the current one is readable")
    cj = cu.add_parser("job", help="the identity job of a device's assignment")
    cj.add_argument("device")
    cj.add_argument("--receive-only", action="store_true", help="the identity may not send (may_send false)")
    ca = cu.add_parser("accept", help="accept a Companion's export from a JSON file")
    ca.add_argument("file")
    cs = cu.add_parser("status", help="the status view of a device's custody")
    cs.add_argument("device")
    cu.add_parser("audit", help="the custody audit log")
    sg = sub.add_parser("signer", help="the manager key that signs device requests").add_subparsers(
        dest="action", required=True)
    kg = sg.add_parser("keygen", help="a new manager key file (mode 600) and instance id; prints only public values")
    kg.add_argument("file", help="the key file to create; an existing file is never replaced")
    kg.add_argument("--avoid", action="append", default=[], metavar="INSTANCE_ID",
                    help="another member's instance id whose first 6 bytes the new one must not share")
    dp = sub.add_parser("deployment", help="this peer as its Deployment's authority").add_subparsers(
        dest="action", required=True)
    dc = dp.add_parser("create", help="a new Deployment: root key file, recovery file; prints only public values")
    dc.add_argument("root_key_file", help="the root key file to create (mode 600); an existing file is never replaced")
    dc.add_argument("recovery_file", help="the recovery file to create; an existing file is never replaced")
    dp.add_parser("show", help="the held authority set and its Deployment (public values only)")
    dp.add_parser("rotate-root", help="rotate the root key: a statement and the next set; prints public values only")
    dp.add_parser("finish-rotation", help="move a committed rotation's new root key file into place (after a stop "
                                         "between the commit and the replace); prints public values only")
    dr = dp.add_parser("revoke-manager", help="revoke a manager of the held set and issue the next set without it")
    dr.add_argument("manager_id", help="the manager's instance id, 32 lowercase hex digits")
    do = dp.add_parser("open-sealed-root", help="check that a backup's sealed root opens with the recovery key")
    do.add_argument("backup", help="a backup directory, or its root-seal.json")
    do.add_argument("recovery_file")
    return p


def stdout_is_terminal() -> bool:
    return sys.stdout.isatty()


def _say(msg: str) -> None:
    print(msg, file=sys.stderr)


def main(argv: list[str] | None = None) -> int:
    secure_process()
    args = _parser().parse_args(sys.argv[1:] if argv is None else argv)
    if args.command == "deployment" and args.action == "open-sealed-root":
        return _open_sealed_root(args)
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
    if args.command == "signer":
        return _signer(cfg, args)
    core = Core(cfg)
    if args.command == "deployment":
        return _deployment(core, args)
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
    if args.command in IDENTITY_COMMANDS:
        return _identity(core, args)
    if args.command in DEVICES_COMMANDS:
        return _devices(core, args)
    if args.command == "custody":
        return _custody(core, args)
    return 2


def _signer(cfg, args: argparse.Namespace) -> int:
    """``signer keygen``: the key file is created mode 600 and never replaces a file; stdout gets the public key and
    the instance id derived from it only. Needs no database."""
    from .jobs import api as jobs_api

    bad = [k for k in args.avoid if not re.fullmatch(r"[0-9a-fA-F]{32}", k)]
    if bad:
        _say("signer keygen refused: --avoid takes an instance id of 32 hex characters")
        return 2
    try:
        key = jobs_api.generate_key_file(args.file, args.avoid)
    except jobs_api.KeyGenerationFailed as e:
        _say(f"signer keygen failed: {e}")
        return 1
    except FileExistsError:
        _say("signer keygen refused: the key file exists; it is never replaced")
        return 1
    except OSError as e:
        _say(f"signer keygen failed: the key file cannot be created ({type(e).__name__})")
        return 1
    print(json.dumps({"instance_id": key.instance_id, "public_key": key.public_key}, sort_keys=True))
    return 0


def read_passphrase(prompt: str) -> str:
    """A passphrase from the terminal. Never an argument, never the environment."""
    return getpass.getpass(prompt)


def _open_sealed_root(args: argparse.Namespace) -> int:
    """``deployment open-sealed-root``: needs no config and no database; prints public values only."""
    passphrase = read_passphrase("recovery passphrase: ")
    try:
        out = federation_api.open_sealed_root(args.backup, args.recovery_file, passphrase)
    except federation_api.SealInvalid as e:
        _say(f"deployment open-sealed-root refused: {e.code} (the seal, the recovery file or the passphrase is "
             f"not the Deployment's)")
        return 1
    finally:
        del passphrase
    print(json.dumps(out, sort_keys=True))
    return 0


def _deployment(core: Core, args: argparse.Namespace) -> int:
    """``deployment create`` and ``deployment show`` on this host's data directory."""
    name = f"deployment {args.action}"
    status = _prepare(core, name)
    if status is not None:
        return status
    conn = connect(core.path(federation_api.MODULE.file), busy_timeout_ms=core.cfg.busy_timeout_ms)
    try:
        if args.action == "show":
            held = federation_api.held_set(conn)
            dep = federation_api.deployment_row(conn)
            if dep is None:
                _say(f"{name}: this data directory has no Deployment")
                return 1
            out = {"deployment_id": dep["deployment_id"], "genesis_public_key": dep["genesis_public_key"]}
            if held is None:
                _say(f"{name}: no authority set is held yet; the core signs the first at its first start with "
                     f"[deployment]")
            else:
                out.update(dak=held.dak, authority_epoch=held.authority_epoch,
                           authority_revision=held.authority_revision, authority_set=held.authority_set,
                           authority_set_sig=held.authority_set_sig)
            print(json.dumps(out, sort_keys=True))
            return 0
        if args.action in ("rotate-root", "revoke-manager"):
            return _authority_change(core, conn, args, name)
        if args.action == "finish-rotation":
            return _finish_rotation(core, conn, name)
        if federation_api.deployment_row(conn) is not None:
            _say(f"{name} refused: this data directory already has a Deployment (deployment_exists)")
            return 1
        for path in (args.root_key_file, args.recovery_file):
            if os.path.lexists(path):
                _say(f"{name} refused: a file exists where a new one would go; an existing file is never replaced")
                return 1
        passphrase = read_passphrase("recovery passphrase (at least 12 characters): ")
        again = read_passphrase("the same passphrase again: ")
        if passphrase != again:
            _say(f"{name} refused: the two passphrases differ; nothing was made")
            return 1
        del again
        now = int(core.clock())

        def record(dep: str, genesis: str, root: str) -> None:
            with transaction(conn):
                federation_api.record_deployment(conn, dep, genesis, root, now)

        try:
            out = federation_api.create_deployment(args.root_key_file, args.recovery_file, passphrase, record)
        except federation_api.RecoveryRefused as e:
            _say(f"{name} refused: {e.code}; nothing was made")
            return 1
        except federation_api.AuthorityRefused as e:
            _say(f"{name} refused: {e.code}; nothing was made")
            return 1
        except FileExistsError:
            _say(f"{name} refused: a file exists where a new one would go; an existing file is never replaced")
            return 1
        except OSError as e:
            _say(f"{name} failed: a file cannot be created ({type(e).__name__}); nothing was made")
            return 1
        finally:
            del passphrase
    finally:
        conn.close()
    _say(f"{name}: keep the recovery file and its passphrase apart, off this host; the core never holds them. Then "
         f"set [deployment] root_key_file and deployment_id, and [signer] deployment_id = the id without dep_")
    print(json.dumps(out, sort_keys=True), flush=True)
    return 0


def _finish_rotation(core: Core, conn: sqlite3.Connection, name: str) -> int:
    """``deployment finish-rotation``: the waiting ``.new`` root key file replaces ``[deployment]``'s root key file,
    only when it holds the stored current root."""
    dep_cfg = core.cfg.deployment
    if dep_cfg is None:
        _say(f"{name} refused: the config has no [deployment] section")
        return 1
    try:
        dak = federation_api.finish_rotation(conn, dep_cfg.root_key_file)
    except federation_api.AuthorityRefused as e:
        _say(f"{name} refused: {e}")
        return 1
    _say(f"{name}: done; the root key file holds the current root; start the serving process")
    print(json.dumps({"dak": dak}, sort_keys=True), flush=True)
    return 0


def _authority_change(core: Core, conn: sqlite3.Connection, args: argparse.Namespace, name: str) -> int:
    """``deployment rotate-root`` and ``deployment revoke-manager``: the root is the one in ``[deployment]``'s key
    file; the change is one transaction (``federation.rotation``); public values only are printed."""
    dep_cfg = core.cfg.deployment
    if dep_cfg is None:
        _say(f"{name} refused: the config has no [deployment] section (its root_key_file is the root to use)")
        return 1
    try:
        root = federation_api.load_root_key(dep_cfg.root_key_file)
    except ConfigError as e:
        _say(f"{name} refused: {e}")
        return 1
    now = int(core.clock())
    try:
        if args.action == "rotate-root":
            held = federation_api.rotate_root(conn, root, dep_cfg.root_key_file, now)
        else:
            if not re.fullmatch(r"[0-9a-f]{32}", args.manager_id):
                _say(f"{name} refused: a manager id is 32 lowercase hex digits")
                return 1
            if core.cfg.signer is not None:
                from .jobs import api as jobs_api
                own = jobs_api.load_manager_key(core.cfg.signer.manager_key_file)
                if own.instance_id == args.manager_id:
                    _say(f"{name} refused: that is this peer's own manager (own_manager)")
                    return 1
            held = federation_api.revoke_manager(conn, root, args.manager_id, now)
    except federation_api.AuthorityRefused as e:
        _say(f"{name} refused: {e.code}; nothing was changed" if e.code != "root_file_not_replaced"
             else f"{name} failed: {e}")
        return 1
    except ConfigError as e:
        _say(f"{name} refused: {e}")
        return 1
    out = {"deployment_id": held.deployment_id, "dak": held.dak, "authority_epoch": held.authority_epoch,
           "authority_revision": held.authority_revision, "authority_set": held.authority_set,
           "authority_set_sig": held.authority_set_sig}
    _say(f"{name}: done; set [signer] authority_revision = {held.authority_revision} and restart the serving "
         f"process, which holds the earlier root")
    print(json.dumps(out, sort_keys=True), flush=True)
    return 0


def _prepare(core: Core, command: str) -> int | None:
    """Before an operator command: the start checks, and a schema behind its head brought up first when no process
    holds the data directory. None when the command may run, else its exit status (the reason is on stderr)."""
    os.makedirs(core.cfg.data_dir, mode=0o700, exist_ok=True)
    try:
        core.check_start()
        if core.at_head_missing():
            try:
                core.lock.acquire()
            except StartRefused:
                _say(f"{command} refused: the serving process is behind its schema head; stop it and run "
                     f"migrate up first")
                return 1
            try:
                core.migrate_up()
            finally:
                core.lock.release()
    except StartRefused as e:
        _say(f"{command} refused: {e}")
        return 1
    except B.BackupFailed as e:
        _say(f"{command} failed: {e}")
        return 1
    return None


def _devices(core: Core, args: argparse.Namespace) -> int:
    """A devices command (``fleet``, ``device``, ``assign``, ``unassign``, ``access audit``) on this host's data
    directory, beside a serving process or without one: one transaction with its audit entry."""
    name = " ".join(x for x in (args.command, getattr(args, "action", None)) if x)
    status = _prepare(core, name)
    if status is not None:
        return status
    now = int(core.clock())
    cmds = devices_api.commands
    conn = connect(core.path(devices_api.MODULE.file), busy_timeout_ms=core.cfg.busy_timeout_ms)
    try:
        if name == "access audit":
            for entry in cmds.access_audit(conn, fleet_id=args.fleet, device_id=args.device):
                print(json.dumps(entry, sort_keys=True))
            return 0
        if name == "fleet create":
            out = cmds.fleet_create(conn, args.name, args.owner, now)
        elif name == "fleet grant":
            out = cmds.fleet_grant(conn, args.fleet, args.account, args.role, now)
        elif name == "fleet remove":
            out = cmds.fleet_remove(conn, args.fleet, args.account, now)
        elif name == "device add":
            out = cmds.device_add(conn, args.fleet, args.role, args.label, now)
        elif name == "assign":
            out = cmds.assign(conn, args.device, args.account, now)
        else:
            out = cmds.unassign(conn, args.device, now)
    except devices_api.DevicesRefused as e:
        _say(f"{name} refused: {e} ({e.code})")
        return 1
    finally:
        conn.close()
    _say(out.message)
    if out.value:
        print(out.value, flush=True)
    return 0


def _custody(core: Core, args: argparse.Namespace) -> int:
    """A custody command (``custody kek-init|kek-rotate|kek-destroy|kek-status|job|accept|status|audit``) on this
    host's data directory, beside a serving process or without one. Nothing it prints carries a key."""
    name = f"custody {args.action}"
    if core.cfg.custody is None:
        _say(f"{name} refused: [custody] is not configured")
        return 1
    status = _prepare(core, name)
    if status is not None:
        return status
    try:
        custody = custody_api.load(core.cfg)
    except ConfigError as e:
        _say(f"{name} refused: {e}")
        return 1
    assert custody is not None
    now = int(core.clock())
    conn = connect(core.path(custody_api.MODULE.file), busy_timeout_ms=core.cfg.busy_timeout_ms)
    try:
        if args.action == "kek-init":
            print(json.dumps({"kek_generation": custody.kek_init(conn, now)}))
        elif args.action == "kek-rotate":
            r = custody.rotate_kek(conn, now, "system")
            print(json.dumps({"kek_generation": r.kek_generation, "retired_kek_generation": r.retired_kek_generation,
                              "rewrapped": r.rewrapped, "unreadable": r.unreadable}))
        elif args.action == "kek-destroy":
            custody.destroy_kek(conn, args.generation, now)
            print(json.dumps({"destroyed": custody_api.kek.generation_name(args.generation)}))
        elif args.action == "kek-status":
            print(json.dumps(custody.kek_state(conn), sort_keys=True))
        elif args.action == "job":
            with transaction(conn):
                out = custody.open_identity_job(conn, args.device, now, may_send=not args.receive_only)
            print(json.dumps(out, sort_keys=True))
        elif args.action == "accept":
            try:
                with open(args.file, "rb") as f:
                    raw = f.read(MAX_EXPORT_FILE + 1)
                doc = json.loads(raw) if len(raw) <= MAX_EXPORT_FILE else None
            except (OSError, ValueError, RecursionError):
                doc = None
            with transaction(conn):
                out = custody.accept_export(conn, doc, now)
            if isinstance(out, custody_api.Refused):
                print(json.dumps({"kind": "custody_refusal", "code": out.code}))
                return 1
            print(json.dumps({"accepted": True, "identity_id": out.identity_id, "state": out.state}))
        elif args.action == "status":
            st = custody.status(conn, args.device)
            if st is None:
                _say(f"{name}: no custody for this device")
                return 1
            if st.reason is not None:
                _say(f"{name}: {st.reason}")
            print(json.dumps(st.view, sort_keys=True))
        else:
            for entry in custody.audit(conn):
                print(json.dumps(entry, sort_keys=True))
    except custody_api.CustodyRefused as e:
        _say(f"{name} refused: {e.code}")
        return 1
    except sqlite3.DatabaseError as e:
        _say(f"{name} failed: {type(e).__name__}")
        return 1
    finally:
        conn.close()
    return 0


def _identity(core: Core, args: argparse.Namespace) -> int:
    """An identity command on this host's data directory, beside a serving process or without one. A schema behind
    its head is brought up first when no process holds the directory."""
    icfg = core.cfg.identity
    if icfg is None and args.command != "disable":
        _say(f"{args.command} refused: the config has no [identity] section (its public_base_url makes the link)")
        return 1
    status = _prepare(core, args.command)
    if status is not None:
        return status
    link_file = getattr(args, "print_link_to_file", None)
    to_tty = stdout_is_terminal()
    prints = args.command == "bootstrap-admin" or (args.command in ("invite", "recover") and icfg.smtp is None)
    if prints and not to_tty and not link_file:
        _say(f"{args.command} refused: it prints a bearer link, and stdout is not a terminal (a log or a pipe would "
             f"keep it); run it at a terminal, or give --print-link-to-file with a new file")
        return 1
    fd = None
    if link_file:
        try:
            fd = os.open(link_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except OSError as e:
            _say(f"{args.command} refused: the --print-link-to-file file cannot be created as a new file "
                 f"({type(e).__name__})")
            return 1
    now = int(core.clock())
    conn = connect(core.path(identity_api.MODULE.file), busy_timeout_ms=core.cfg.busy_timeout_ms)
    out = None
    try:
        if args.command == "bootstrap-admin":
            out = identity_api.commands.bootstrap_admin(conn, icfg, args.address, args.name, now)
        elif args.command == "invite":
            out = identity_api.commands.invite(conn, icfg, args.address, args.name, args.admin, now)
        elif args.command == "recover":
            out = identity_api.commands.recover(conn, icfg, args.account, args.address, now, confirm=args.confirm)
        else:
            out = identity_api.commands.disable(conn, args.account, now)
    except identity_api.IdentityRefused as e:
        _say(f"{args.command} refused: {e}")
        return 1
    finally:
        conn.close()
        if fd is not None and (out is None or not out.link):
            os.close(fd)
            os.unlink(link_file)
            fd = None
    _say(out.message)
    if out.link:
        # Printed only now, after the transaction that made the link has committed.
        if fd is not None:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(out.link + "\n")
            _say("the link was written to the --print-link-to-file file (mode 600)")
        elif to_tty:
            print(out.link, flush=True)  # the one link asked for, on stdout alone
        else:
            _say("the link was not printed: stdout is not a terminal; run invite again (or recover) with "
                 "--print-link-to-file")
            return 1
    return 0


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

    try:
        app = create_app(core)
    except StartRefused as e:
        core.close()
        _say(f"start refused: {e}")
        return 1
    print(f"mecon-core ready on {core.cfg.host}:{core.cfg.port}, instance "
          f"{(core.instance or {}).get('instance_id')}", file=sys.stderr, flush=True)
    # An open revocation feed never ends on its own: a stop waits at most this long for open responses.
    uvicorn.run(app, host=core.cfg.host, port=core.cfg.port, server_header=False, date_header=False,
                timeout_graceful_shutdown=GRACEFUL_STOP_S,
                access_log=False, log_level="warning")
    return 0
