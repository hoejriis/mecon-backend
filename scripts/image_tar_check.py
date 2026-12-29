#!/usr/bin/env python3
"""Check a built image without running it: read its config from an image tarball (docker save layout, as kaniko's
--tar-path writes it) and refuse it unless it runs unprivileged, carries the expected version and revision labels,
and has no secret-looking variable in its environment. With --build-env its environment must also hold what the
service's GET /version answers: MECON_BUILD_VERSION and MECON_BUILD_COMMIT equal to the labels, and MECON_BUILD_AT
as a UTC time.

    python3 scripts/image_tar_check.py IMAGE.tar --user 10001 --revision SHA [--version V] [--entrypoint JSON] [--build-env]

Exit status: 0 the image passes, 1 a check failed (each failure is printed), 2 the tarball cannot be read.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tarfile

BUILT_AT = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ")
SECRET_ENV = re.compile(r"MESHAT|PASSWORD|TOKEN|SECRET|PRIVATE_KEY", re.IGNORECASE)


class Unreadable(Exception):
    pass


def read_config(path: str) -> dict:
    """The image config (the `config` object of the config blob) of the only image in the tarball."""
    try:
        with tarfile.open(path) as tar:
            manifest = json.load(_member(tar, "manifest.json"))
            if not isinstance(manifest, list) or len(manifest) != 1:
                raise Unreadable(f"expected one image in {path}, found {len(manifest) if isinstance(manifest, list) else 'none'}")
            blob = json.load(_member(tar, manifest[0]["Config"]))
    except (OSError, tarfile.TarError, json.JSONDecodeError, KeyError, TypeError) as e:
        raise Unreadable(f"{path}: {e}") from e
    config = blob.get("config")
    if not isinstance(config, dict):
        raise Unreadable(f"{path}: the image has no config object")
    return config


def _member(tar: tarfile.TarFile, name: str):
    f = tar.extractfile(name)
    if f is None:
        raise Unreadable(f"{name} is not a file in the tarball")
    return f


def problems(config: dict, *, user: str, revision: str, version: str | None, entrypoint: list[str] | None,
             build_env: bool = False) -> list[str]:
    out = []
    got_user = config.get("User") or ""
    if got_user.split(":")[0] != user:
        out.append(f"user is {got_user!r}, expected {user!r}")
    labels = config.get("Labels") or {}
    if labels.get("org.opencontainers.image.revision") != revision:
        out.append(f"revision label is {labels.get('org.opencontainers.image.revision')!r}, expected {revision!r}")
    if version is not None and labels.get("org.opencontainers.image.version") != version:
        out.append(f"version label is {labels.get('org.opencontainers.image.version')!r}, expected {version!r}")
    for item in config.get("Env") or []:
        name = item.split("=", 1)[0]
        if SECRET_ENV.search(name):
            out.append(f"environment variable {name} looks like a secret (its value is not printed)")
    if build_env:
        env = dict(item.split("=", 1) for item in config.get("Env") or [] if "=" in item)
        for name, label in (("MECON_BUILD_COMMIT", "revision"), ("MECON_BUILD_VERSION", "version")):
            want = labels.get(f"org.opencontainers.image.{label}")
            if not want or env.get(name) != want:
                out.append(f"environment variable {name} is {env.get(name)!r}, expected the {label} label {want!r}")
        if not BUILT_AT.fullmatch(env.get("MECON_BUILD_AT", "")):
            out.append(f"environment variable MECON_BUILD_AT is {env.get('MECON_BUILD_AT')!r}, expected a UTC time")
    if entrypoint is not None and config.get("Entrypoint") != entrypoint:
        out.append(f"entrypoint is {config.get('Entrypoint')!r}, expected {entrypoint!r}")
    return out


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("tarball")
    p.add_argument("--user", required=True)
    p.add_argument("--revision", required=True)
    p.add_argument("--version")
    p.add_argument("--entrypoint", type=json.loads)
    p.add_argument("--build-env", action="store_true")
    a = p.parse_args(argv)
    try:
        config = read_config(a.tarball)
    except Unreadable as e:
        print(f"unreadable: {e}", file=sys.stderr)
        return 2
    found = problems(config, user=a.user, revision=a.revision, version=a.version, entrypoint=a.entrypoint,
                     build_env=a.build_env)
    for line in found:
        print(f"FAIL {line}")
    if not found:
        print(f"ok: user {config.get('User')}, revision {a.revision}, {len(config.get('Env') or [])} environment variables")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
