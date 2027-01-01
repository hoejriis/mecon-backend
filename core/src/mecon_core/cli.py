"""``mecon-core`` (or ``python -m mecon_core``): the service and its operator commands (core/README.md, "Commands").

    mecon-core [--config PATH] serve                       start the service (refuses and says why on a bad start)
    mecon-core [--config PATH] --check-config              0 when the config file is valid, 1 and the reason when not
    mecon-core [--config PATH] check                       full integrity_check and foreign_key_check, and the
                                                           migration guard, of every file; safe while serving
    mecon-core [--config PATH] status                      instance id, versions and migration state, read from the
                                                           data directory
    mecon-core [--config PATH] backup DIR                  online backup of every file into a new directory in DIR
    mecon-core restore-check FILE_OR_DIR                   check one backup copy (sha256, integrity, migration state),
                                                           or a whole backup against its SHA256SUMS
    mecon-core [--config PATH] migrate up [--module M [--to N]]
    mecon-core [--config PATH] migrate down --module M [--to N]
                                                           online backup first; the service must be stopped
    mecon-core [--config PATH] bootstrap-admin ADDRESS [--name NAME] [--print-link-to-file PATH]
                                                           the first Instance Admin, only while there is no account;
                                                           prints one bearer sign-in link (single use, 15 minutes)
    mecon-core [--config PATH] invite ADDRESS [--admin] [--name NAME] [--print-link-to-file PATH]
                                                           an invited account: its invitation mailed (7 days) with
                                                           SMTP configured, else a printed bearer link (15 minutes)
    mecon-core [--config PATH] import-backend FILE --expect-format NAME [--dry-run]
                                                           the Backend export's accounts, fleets, roles and devices,
                                                           all or nothing; prints the counts per record type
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
    mecon-core [--config PATH] token mint --account ACCOUNT --area AREA [--area AREA ...] [--access read|write]
                      [--fleet FLEET] [--label LABEL] [--expires-in-s N]
                                                           an agent token without a browser session, on a throwaway
                                                           test stack only: refused unless MECON_TEST_STACK=1
    mecon-core [--config PATH] signer keygen FILE [--avoid INSTANCE_ID ...]
                                                           a new manager key in the new file FILE (mode 600); prints
                                                           only the public key and the instance id derived from it,
                                                           whose first 6 bytes differ from --avoid's (16 tries)
    mecon-core [--config PATH] enrolment status           whether the config turns device enrolment on: prints
                                                           {"enrolment": "on"|"off"} (on: and the peer id), exit 0
                                                           when on, 1 when off; reads the config only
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
    mecon-core deployment new-root ROOT_KEY_FILE           a new root key in the new file ROOT_KEY_FILE (mode 600,
                                                           never replaced) for a handover; prints only its public
                                                           key (64 lowercase hex digits); needs no config or database
    mecon-core [--config PATH] deployment import-handover BUNDLE --expect-sha256 HEX [--member KEY ...]
                                                           takes over the Deployment the old peer's bundle (JSON, see
                                                           core/README.md) describes: verified as received, then the
                                                           chain, the handover and the next set signed by
                                                           [deployment]'s root key file (made by new-root) are
                                                           stored in one transaction once the bundle's SHA-256
                                                           is HEX (the old peer's digest, 64 lowercase hex
                                                           digits); prints the bundle's SHA-256 and public values.
                                                           Restart the serving process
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
    mecon-core [--config PATH] custody import-key-new      a one-off import key for the secrets of a Companion's
                                                           identities sealed by the current Backend: prints only its
                                                           public key (private half wrapped under the KEK)
    mecon-core [--config PATH] custody import FILE         import the identity secrets in FILE (JSON) sealed to that
                                                           key: all or nothing; the key is destroyed after a success;
                                                           a failing row is named by index and code; exit 1 on refusal
    mecon-core [--config PATH] custody import-key-destroy  destroy the active import key without importing
    mecon-core [--config PATH] custody status DEVICE       the status view of DEVICE's newest custody (JSON)
    mecon-core [--config PATH] custody audit               the custody audit log (JSON lines; ids and codes only)
    mecon-core [--config PATH] leases keygen FILE          a new lease signing key file (mode 600); prints only public
                                                           values. The next start signs with the configured file's key
    mecon-core [--config PATH] leases keys                 the keys on record: id, state and times (JSON lines)
    mecon-core [--config PATH] leases revoke-key KEY_ID    void every lease this key signed, for good; no lease is
                                                           issued until a new key file and a restart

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
import logging
import os
import re
import sqlite3
import sys

from . import backend_import
from . import backup as B
from . import jsonlog, logring
from .config import ConfigError, config_path, load
from .db import connect, transaction
from .custody import api as custody_api
from .leases import api as leases_api
from .devices import api as devices_api
from .errors import StartRefused
from .federation import api as federation_api
from .identity import api as identity_api
from .registry import MODULES
from .service import Core, secure_process
from .tokens import api as tokens_api

LOG = logging.getLogger("mecon_core.cli")

GRACEFUL_STOP_S = 5
IDENTITY_COMMANDS = ("bootstrap-admin", "invite", "recover", "disable")
DEVICES_COMMANDS = ("fleet", "device", "assign", "unassign", "access")
BROKER_COMMANDS = ("broker",)

MAX_EXPORT_FILE = 16384
MAX_IMPORT_FILE = 8 * 1024 * 1024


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
    r = sub.add_parser("restore-check", help="check a backup copy, or a whole backup directory")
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
    bk = sub.add_parser("broker", help="the broker administration of enrolled devices").add_subparsers(
        dest="action", required=True)
    bec = bk.add_parser("ensure-client", help="create an enrolled, active device's missing broker client; a no-op when "
                        "it exists. It has no source for a login password, so a client that must be created is "
                        "refused (no_password_source); a client that exists is recorded")
    bec.add_argument("device")
    bk.add_parser("retry-removals", help="remove the broker logins of revoked or removed devices that are still "
                  "pending, once, and print how many were removed and how many are still pending")
    brl = bk.add_parser("remove-login", help="remove a revoked or removed device's broker login now; one the broker "
                        "cannot delete stays pending for the retry. The operator path of what the revoke operation calls")
    brl.add_argument("device")
    bk.add_parser("sweep", help="count the active enrolled devices with no broker login on record; changes nothing")
    ib = sub.add_parser("import-backend", help="import the current Backend's export (accounts, fleets, roles, devices)")
    ib.add_argument("file")
    ib.add_argument("--expect-format", required=True, metavar="NAME",
                    help="the format name the file's header must carry")
    ib.add_argument("--dry-run", action="store_true", help="run everything, write nothing, print the same counts")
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
    cu.add_parser("import-key-new", help="a one-off import key; prints only its public key")
    ci = cu.add_parser("import", help="import identity secrets sealed to the import key, from a JSON file")
    ci.add_argument("file")
    cu.add_parser("import-key-destroy", help="destroy the active import key")
    cs = cu.add_parser("status", help="the status view of a device's custody")
    cs.add_argument("device")
    cu.add_parser("audit", help="the custody audit log")
    sg = sub.add_parser("signer", help="the manager key that signs device requests").add_subparsers(
        dest="action", required=True)
    kg = sg.add_parser("keygen", help="a new manager key file (mode 600) and instance id; prints only public values")
    kg.add_argument("file", help="the key file to create; an existing file is never replaced")
    kg.add_argument("--avoid", action="append", default=[], metavar="INSTANCE_ID",
                    help="another member's instance id whose first 6 bytes the new one must not share")
    ls = sub.add_parser("leases", help="the keys that sign offline leases").add_subparsers(dest="action", required=True)
    lk = ls.add_parser("keygen", help="a new signing key file (mode 600); prints only public values")
    lk.add_argument("file", help="the key file to create; an existing file is never replaced")
    ls.add_parser("keys", help="the signing keys on record")
    lr = ls.add_parser("revoke-key", help="revoke a signing key for good, which voids every lease it signed")
    lr.add_argument("key_id")
    en = sub.add_parser("enrolment", help="device enrolment").add_subparsers(dest="action", required=True)
    en.add_parser("status", help="whether the config turns device enrolment on (exit 0 on, 1 off)")
    tk = sub.add_parser("token", help="access tokens, on a throwaway test stack only").add_subparsers(
        dest="action", required=True)
    tm = tk.add_parser("mint", help="mint an agent token and print its secret; refused unless MECON_TEST_STACK=1")
    tm.add_argument("--account", required=True, help="the Instance Admin the token acts for: its id or its address")
    tm.add_argument("--area", action="append", required=True, choices=tokens_api.store.AREAS,
                    help="an area the token reaches; repeat for more")
    tm.add_argument("--access", choices=tokens_api.store.ACCESS, default="read")
    tm.add_argument("--fleet", help="bind the token to this fleet")
    tm.add_argument("--label", default="throwaway stack")
    tm.add_argument("--expires-in-s", type=int)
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
    dn = dp.add_parser("new-root", help="a new root key file for a handover; prints only its public key")
    dn.add_argument("root_key_file", help="the root key file to create (mode 600); an existing file is never replaced")
    di = dp.add_parser("import-handover", help="take over a running Deployment from the old peer's bundle")
    di.add_argument("bundle", help="the bundle's JSON file (core/README.md, The Deployment authority)")
    di.add_argument("--expect-sha256", default=None, metavar="HEX",
                    help="the bundle's SHA-256 (64 lowercase hex digits) as the old peer gives it; required, and "
                         "compared before the bundle is parsed")
    di.add_argument("--member", action="append", default=None, metavar="KEY",
                    help="a manager public key (64 hex digits) of the next set; without any, the old set's members")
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
    if args.command == "deployment" and args.action == "new-root":
        return _new_root(args)
    if args.command == "restore-check":
        try:
            check = B.restore_check_set if os.path.isdir(args.file) else B.restore_check
            report = check(args.file, MODULES)
        except B.CheckFailed as e:
            _say(f"restore-check failed: {e}")
            return 1
        print(json.dumps(report, sort_keys=True))
        return 0
    if args.command == "token" and not tokens_api.commands.test_stack(os.environ):
        _say(f"token mint refused: it works only on a throwaway test stack ({tokens_api.commands.TEST_STACK_ENV}=1); "
             f"mint a token in the Reader, signed in as an Instance Admin")
        return 1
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
    if args.command == "enrolment":
        return _enrolment(cfg)
    core = Core(cfg)
    if args.command == "deployment":
        return _deployment(core, args)
    if args.command == "serve":
        return _serve(core)
    if args.command == "import-backend":
        return _import_backend(core, args)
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
    if args.command in BROKER_COMMANDS:
        return _broker(core, args)
    if args.command == "custody":
        return _custody(core, args)
    if args.command == "token":
        return _token(core, args)
    if args.command == "leases":
        return _leases(core, args)
    return 2


def _leases(core: Core, args: argparse.Namespace) -> int:
    """``leases keygen|keys|revoke-key``, beside a serving process or without one. Nothing printed is secret."""
    name = f"leases {args.action}"
    if args.action == "keygen":
        try:
            key = leases_api.generate_key_file(args.file)
        except FileExistsError:
            _say(f"{name} refused: the key file exists; it is never replaced")
            return 1
        except OSError as e:
            _say(f"{name} failed: the key file cannot be created ({type(e).__name__})")
            return 1
        print(json.dumps({"key_id": key.key_id, "public_key": key.public_key}, sort_keys=True))
        return 0
    status = _prepare(core, name)
    if status is not None:
        return status
    conn = connect(core.path(leases_api.MODULE.file), busy_timeout_ms=core.cfg.busy_timeout_ms)
    try:
        if args.action == "keys":
            for key_id, public_key, state, not_before, not_after in leases_api.keys(conn):
                print(json.dumps({"key_id": key_id, "public_key": public_key, "state": state,
                                  "not_before": not_before, "not_after": not_after}, sort_keys=True))
            return 0
        with transaction(conn):
            known = leases_api.revoke(conn, args.key_id, int(core.clock()))
        if not known:
            _say(f"{name} refused: no such key on record")
            return 1
        print(json.dumps({"revoked": args.key_id}))
        return 0
    finally:
        conn.close()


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


def _enrolment(cfg) -> int:
    """``enrolment status``: whether the config serves the enrolment routes. Reads the config only (no database, no key
    file); prints public values only. Exit 0 when on, 1 when off."""
    if cfg.enrolment is None:
        print(json.dumps({"enrolment": "off"}, sort_keys=True))
        return 1
    print(json.dumps({"enrolment": "on", "peer_id": cfg.enrolment.peer_id, "deployment_id": cfg.deployment.deployment_id},
                     sort_keys=True))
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


def _new_root(args: argparse.Namespace) -> int:
    """``deployment new-root``: needs no config and no database; prints the new root's public key only."""
    try:
        public_key = federation_api.new_root_file(args.root_key_file)
    except FileExistsError:
        _say("deployment new-root refused: a file exists where the new one would go; an existing file is never "
             "replaced")
        return 1
    except OSError as e:
        _say(f"deployment new-root failed: the file cannot be created ({type(e).__name__})")
        return 1
    print(public_key, flush=True)
    return 0


def _import_handover(core: Core, conn: sqlite3.Connection, args: argparse.Namespace, name: str) -> int:
    """``deployment import-handover``: the new root is ``[deployment]``'s key file (made by ``new-root``), the
    Deployment ``[deployment]`` names must be the bundle's; one transaction (``federation.handover``); public values
    only are printed."""
    dep_cfg = core.cfg.deployment
    if dep_cfg is None:
        _say(f"{name} refused: the config has no [deployment] section (its root_key_file is the new root)")
        return 1
    try:
        root = federation_api.load_root_key(dep_cfg.root_key_file)
        with open(args.bundle, "rb") as f:
            data = f.read(federation_api.MAX_BUNDLE_BYTES + 1)
    except (ConfigError, OSError) as e:
        _say(f"{name} refused: " + (str(e) if isinstance(e, ConfigError) else "the bundle cannot be read"))
        return 1
    _say(f"{name}: bundle sha256 {federation_api.bundle_sha256(data)}")
    try:
        held = federation_api.import_handover(conn, data, root, int(core.clock()), expect_sha256=args.expect_sha256,
                                              members=args.member, expected_deployment_id=dep_cfg.deployment_id)
    except federation_api.AuthorityRefused as e:
        _say(f"{name} refused: {e}; nothing was stored")
        return 1
    out = {"deployment_id": held.deployment_id, "dak": held.dak, "authority_epoch": held.authority_epoch,
           "authority_revision": held.authority_revision, "authority_set": held.authority_set,
           "authority_set_sig": held.authority_set_sig}
    _say(f"{name}: done; set [signer] authority_revision = {held.authority_revision}, make sure the held set lists "
         f"this peer's manager, and restart the serving process")
    print(json.dumps(out, sort_keys=True), flush=True)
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
            if dep["id_given"]:
                out["id_given"] = True  # imported: the id was given by the old peer, not derived from the genesis key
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
        if args.action == "import-handover":
            return _import_handover(core, conn, args, name)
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
                held_now = federation_api.held_set(conn)
                listed = {} if held_now is None else {m["public_key"]: m["instance_id"]
                                                      for m in json.loads(held_now.authority_set)["members"]}
                # the id the held set lists for this key (an admitting peer may have given a random one), else derived
                if listed.get(own.public_key, own.instance_id) == args.manager_id:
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
    if args.action == "rotate-root":
        out["root_chain_link"] = federation_api.root_links(conn)[-1]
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


def _broker(core: Core, args: argparse.Namespace) -> int:
    """``broker ensure-client DEVICE``, ``broker sweep``, ``broker retry-removals`` and ``broker remove-login DEVICE``:
    the broker administration of enrolled devices on this host's data directory. ``ensure-client`` has no source for a login password, so it creates nothing; it records a
    client that exists and refuses (``no_password_source``) one that must be created."""
    from . import app  # not at module level: app imports the modules the CLI is imported beside

    name = f"broker {args.action}"
    status = _prepare(core, name)
    if status is not None:
        return status
    now = int(core.clock())
    conn = connect(core.path(devices_api.MODULE.file), busy_timeout_ms=core.cfg.busy_timeout_ms)

    def read(fn):
        return fn(conn)

    def write(fn):
        with transaction(conn):
            return fn(conn)

    try:
        if args.action == "sweep":
            print(f"{devices_api.broker_sweep(read)} enrolled device(s) without a broker login")
            return 0
        # Its own MQTT client id: the serving core connects as the login, and a second session under the same id
        # would cut the service's request (a broker that pins the admin's client id refuses this one: stop the service
        # first, then).
        admin = app.build_broker_admin(core, client_id=f"{core.cfg.broker_admin.login}-cli" if core.cfg.broker_admin else None)
        if admin is None:
            _say(f"{name} refused: no [broker_admin] configured (no_broker_admin)")
            return 1
        hook = devices_api.DeviceEnrolment(admin, None)
        if args.action == "retry-removals":
            try:
                out = devices_api.broker_remove_pending_logins(read, write, hook, now, "local operator")
            except devices_api.DevicesRefused as e:
                _say(f"{name} refused: {e} ({e.code})")
                return 1
            print(f"{out['removed']} removed, {out['pending']} pending")
            return 0
        if args.action == "remove-login":
            try:
                state = devices_api.broker_retire_login(read, write, hook, args.device, now, "local operator")
            except devices_api.DevicesRefused as e:
                _say(f"{name} refused: {e} ({e.code})")
                return 1
            login = read(lambda c: devices_api.broker_login_of(c, args.device))
            _say(f"broker login {login or '-'} "
                 f"{'removal pending' if state == 'removal_pending' else state} for {args.device}")
            return 0
        try:
            out = devices_api.broker_ensure_client(read, write, hook, args.device, now, "local operator")
        except devices_api.DevicesRefused as e:
            _say(f"{name} refused: {e} ({e.code})")
            return 1
    finally:
        conn.close()
    _say(f"broker client {out['login']} {out['result']} for {out['device_id']}")
    return 0


def _import_backend(core: Core, args: argparse.Namespace) -> int:
    """``import-backend``: validate the whole file, then write it in one transaction (core/README.md, "Importing the
    Backend export"). A refusal lists each failing line by number, record type and reason, never a value from the
    file; the counts are the only thing on stdout."""
    name = "import-backend"
    try:
        with open(args.file, "rb") as f:
            data = f.read()
    except OSError as e:
        _say(f"{name} refused: the file cannot be read ({type(e).__name__})")
        return 1
    status = _prepare(core, name)
    if status is not None:
        return status
    conn = connect(core.path(identity_api.MODULE.file), busy_timeout_ms=core.cfg.busy_timeout_ms)
    try:
        report, failures = backend_import.run_import(conn, data, args.expect_format, int(core.clock()), args.dry_run)
    finally:
        conn.close()
    if report is None:
        for f in failures:
            _say(f"line {f.line}: {f.kind}: {f.reason}")
        _say(f"{name} refused: {len(failures)} failure(s); nothing was written")
        return 1
    print(json.dumps({"dry_run": args.dry_run, "types": report}, sort_keys=True, indent=2), flush=True)
    _say(f"{name}: {'dry run, nothing written' if args.dry_run else 'done'}")
    return 0


def _custody(core: Core, args: argparse.Namespace) -> int:
    """A custody command (``custody kek-init|kek-rotate|kek-destroy|kek-status|job|accept|import-key-new|import|import-key-destroy|status|audit``) on this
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
        elif args.action == "import-key-new":
            with transaction(conn):
                public = custody.new_import_key(conn, now)
            print(json.dumps({"import_public_key": public}))
        elif args.action == "import-key-destroy":
            with transaction(conn):
                public = custody.destroy_import_key(conn, now)
            print(json.dumps({"destroyed_import_public_key": public}))
        elif args.action == "import":
            try:
                with open(args.file, "rb") as f:
                    raw = f.read(MAX_IMPORT_FILE + 1)
                doc = json.loads(raw) if len(raw) <= MAX_IMPORT_FILE else None
            except (OSError, ValueError, RecursionError):
                doc = None
            with transaction(conn):
                done = custody.import_identities(conn, doc, now)
            if isinstance(done, custody_api.identity_import.RowsRefused):
                print(json.dumps({"kind": "import_refusal", "code": "rows_refused",
                                  "rows": [{"index": r.index, "code": r.code} for r in done.rows]}))
                return 1
            print(json.dumps({"imported": len(done.identity_ids), "identity_ids": list(done.identity_ids),
                              "destroyed_import_public_key": done.import_public_key}))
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


def _token(core: Core, args: argparse.Namespace) -> int:
    """``token mint`` on this host's data directory, on a throwaway test stack (``main`` has checked). The secret alone
    goes to stdout, once; the token's id to stderr."""
    status = _prepare(core, "token mint")
    if status is not None:
        return status
    conn = connect(core.path(tokens_api.MODULE.file), busy_timeout_ms=core.cfg.busy_timeout_ms)
    try:
        row, secret = tokens_api.commands.mint_agent(conn, args.account, args.area, args.access, args.label, args.fleet,
                                                     args.expires_in_s, int(core.clock()))
    except (tokens_api.store.Refusal, identity_api.IdentityRefused) as e:
        _say(f"token mint refused: {e}")
        return 1
    finally:
        conn.close()
    _say(f"minted {row.id} ({args.access}: {', '.join(args.area)})")
    print(secret, flush=True)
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
    # uvicorn from warn up: its info lines for a WebSocket hold the whole request line, query string included.
    jsonlog.configure(core.cfg.log_level, "mecon_core", server_level="warn")
    ring = logring.attach("mecon_core", core.cfg.ring_events)
    try:
        core.open()
    except StartRefused as e:
        _say(f"start refused: {e}")
        return 1
    import uvicorn

    from .app import create_app

    try:
        app = create_app(core, ring=ring)
    except StartRefused as e:
        core.close()
        _say(f"start refused: {e}")
        return 1
    instance = (core.instance or {}).get("instance_id")
    LOG.info("mecon-core ready on %s:%d, instance %s", core.cfg.host, core.cfg.port, instance,
             extra={"host": core.cfg.host, "port": core.cfg.port, "instance": instance})
    # An open revocation feed never ends on its own: a stop waits at most this long for open responses.
    uvicorn.run(app, host=core.cfg.host, port=core.cfg.port, server_header=False, date_header=False,
                timeout_graceful_shutdown=GRACEFUL_STOP_S,
                access_log=False, log_config=None, log_level=None)
    return 0
