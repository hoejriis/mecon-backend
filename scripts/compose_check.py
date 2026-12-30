#!/usr/bin/env python3
"""Checks a Docker Compose file without Docker: no daemon, no compose CLI.

It parses the file, substitutes variables the way compose does, and fails on what `docker compose config` would refuse
for these files: a required variable that is unset, malformed substitution, an unknown top-level key, a service with
no image. It does not validate the whole compose schema. Optional checks assert the deploy properties CI relies on.

    compose_check.py FILE [--env-file F] [--env K=V ...]
                     [--no-ports] [--ports SERVICE=HOST_IP:PUBLISHED:TARGET,...]
                     [--read-only SERVICE] [--ro-mount SERVICE=TARGET]

Substitution, as in the compose specification: $$ is a literal $; $VAR and ${VAR}; ${VAR:-d} (unset or empty) and
${VAR-d} (unset) give a default; ${VAR:?msg} and ${VAR?msg} fail; ${VAR:+a} and ${VAR+a} give an alternative.
Values come from --env-file, then --env, never from this process's environment, so a check cannot pass by accident.
Exit 0 when every check passes, 1 when one fails (each failure printed), 2 on a usage error or an unreadable file.
"""
from __future__ import annotations

import argparse
import re
import sys

import yaml

TOP_LEVEL = {"name", "version", "services", "networks", "volumes", "configs", "secrets", "include"}
_VAR = re.compile(r"\$(?:(\$)|\{([^}]*)\}|([A-Za-z_][A-Za-z0-9_]*))")
_BRACED = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])(.*))?$", re.S)


class ComposeError(Exception):
    pass


def substitute(text: str, env: dict[str, str]) -> str:
    """One string, substituted as compose does; ComposeError on a required variable or a malformed expression."""

    def one(m: re.Match) -> str:
        if m.group(1):
            return "$"
        if m.group(3) is not None:
            return env.get(m.group(3), "")
        inner = m.group(2)
        b = _BRACED.match(inner)
        if not b:
            raise ComposeError(f"invalid substitution: ${{{inner}}}")
        name, op, arg = b.group(1), b.group(2), b.group(3) or ""
        value = env.get(name)
        empty = value is None or value == ""
        if op is None:
            return value or ""
        if op in (":-", "-"):
            return arg if (empty if op == ":-" else value is None) else value
        if op in (":?", "?"):
            if empty if op == ":?" else value is None:
                raise ComposeError(f"required variable {name} is missing a value: {arg}")
            return value
        # :+ and +: the alternative when set (and, for :+, not empty)
        return arg if not (empty if op == ":+" else value is None) else ""

    return _VAR.sub(one, text)


def resolve(node, env: dict[str, str]):
    """The parsed document with every string (keys too) substituted."""
    if isinstance(node, str):
        return substitute(node, env)
    if isinstance(node, list):
        return [resolve(x, env) for x in node]
    if isinstance(node, dict):
        return {resolve(k, env) if isinstance(k, str) else k: resolve(v, env) for k, v in node.items()}
    return node


def read_env_file(path: str) -> dict[str, str]:
    env: dict[str, str] = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            key, sep, value = line.partition("=")
            if not sep:
                raise ComposeError(f"{path}: not KEY=VALUE: {line}")
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
                value = value[1:-1]
            env[key.strip()] = value
    return env


def structure(doc) -> list[str]:
    """What `compose config` would refuse in the shape of these files."""
    if not isinstance(doc, dict):
        return ["the file is not a mapping"]
    bad = [f"unknown top-level key: {k}" for k in doc if k not in TOP_LEVEL and not str(k).startswith("x-")]
    services = doc.get("services")
    if not isinstance(services, dict) or not services:
        return bad + ["no services"]
    for name, svc in services.items():
        if not isinstance(svc, dict):
            bad.append(f"service {name} is not a mapping")
        elif not isinstance(svc.get("image"), str) or not svc["image"]:
            bad.append(f"service {name} has no image")
    return bad


def _ports(svc: dict) -> list[tuple[str, str, str]]:
    """(host_ip, published, target) of each port, short or long syntax; host_ip '' means every address, published ''
    a port the engine picks."""
    out = []
    for p in svc.get("ports") or []:
        if isinstance(p, dict):
            out.append((str(p.get("host_ip", "")), str(p.get("published", "")), str(p.get("target", ""))))
            continue
        parts = str(p).split("/")[0].split(":")
        parts = [""] * (3 - len(parts)) + parts if len(parts) < 3 else parts
        out.append((parts[0], parts[1], parts[2]))
    return out


def _mounts(svc: dict) -> list[tuple[str, bool]]:
    """(target, read_only) of each volume, short or long syntax."""
    out = []
    for v in svc.get("volumes") or []:
        if isinstance(v, dict):
            out.append((str(v.get("target", "")), bool(v.get("read_only", False))))
            continue
        parts = str(v).split(":")
        if len(parts) == 1:
            out.append((parts[0], False))
        else:
            mode = parts[2].split(",") if len(parts) > 2 else []
            out.append((parts[1], "ro" in mode))
    return out


def check(doc: dict, *, no_ports=False, ports=None, read_only=(), ro_mounts=()) -> list[str]:
    bad = structure(doc)
    if bad:
        return bad
    services = doc["services"]
    if no_ports:
        bad += [f"service {n} publishes a port: {_ports(s)}" for n, s in services.items() if _ports(s)]
    for name, want in (ports or {}).items():
        if name not in services:
            bad.append(f"no service {name}")
        elif sorted(_ports(services[name])) != sorted(want):
            bad.append(f"service {name} publishes {_ports(services[name])}, not {want}")
    for name in read_only:
        if name not in services:
            bad.append(f"no service {name}")
        elif services[name].get("read_only") is not True:
            bad.append(f"service {name} is not read_only: true")
    for name, target in ro_mounts:
        if name not in services:
            bad.append(f"no service {name}")
            continue
        mounts = [ro for t, ro in _mounts(services[name]) if t == target]
        if not mounts:
            bad.append(f"service {name} mounts nothing at {target}")
        elif not all(mounts):
            bad.append(f"service {name} mounts {target} writable")
    return bad


def _pair(text: str, what: str) -> tuple[str, str]:
    key, sep, value = text.partition("=")
    if not sep or not key:
        raise argparse.ArgumentTypeError(f"{what}: expected NAME=VALUE, got {text!r}")
    return key, value


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("file")
    ap.add_argument("--env-file", action="append", default=[])
    ap.add_argument("--env", action="append", default=[], type=lambda s: _pair(s, "--env"))
    ap.add_argument("--no-ports", action="store_true", help="no service publishes a port")
    ap.add_argument("--ports", action="append", default=[], type=lambda s: _pair(s, "--ports"),
                    help="SERVICE=HOST_IP:PUBLISHED:TARGET[,...]: exactly these published ports")
    ap.add_argument("--read-only", action="append", default=[], metavar="SERVICE")
    ap.add_argument("--ro-mount", action="append", default=[], type=lambda s: _pair(s, "--ro-mount"),
                    metavar="SERVICE=TARGET", help="every mount at TARGET is read-only, and there is one")
    try:
        a = ap.parse_args(argv)
    except SystemExit as e:
        return 2 if e.code else 0
    ports = {}
    for name, spec in a.ports:
        want = [tuple(p.rsplit(":", 2)) for p in spec.split(",") if p]
        if any(len(w) != 3 for w in want):
            print(f"--ports {name}: expected HOST_IP:PUBLISHED:TARGET, got {spec!r}", file=sys.stderr)
            return 2
        ports[name] = want
    try:
        env: dict[str, str] = {}
        for f in a.env_file:
            env.update(read_env_file(f))
        env.update(dict(a.env))
        with open(a.file, encoding="utf-8") as f:
            raw = yaml.safe_load(f)
        doc = resolve(raw, env)
    except (OSError, yaml.YAMLError) as e:
        print(f"{a.file}: {e}", file=sys.stderr)
        return 2
    except ComposeError as e:
        print(f"{a.file}: {e}")
        return 1
    bad = check(doc if isinstance(doc, dict) else {}, no_ports=a.no_ports, ports=ports, read_only=a.read_only,
                ro_mounts=a.ro_mount) if isinstance(doc, dict) else structure(doc)
    for b in bad:
        print(f"{a.file}: {b}")
    if not bad:
        print(f"{a.file}: ok, {len(doc['services'])} service(s)")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
