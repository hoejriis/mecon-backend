#!/usr/bin/env python3
"""Pushes an image tarball with crane, and never writes the registry credential to a file (Issue #299).

  push_image.py fetch DIR
      Downloads crane, pinned by version and SHA-256, to DIR/crane. Needs no credential, so pull requests run it too.
  push_image.py push --crane FILE --tar FILE --sha256 HEX --target REF --workspace DIR
      Pushes the tarball only if its SHA-256 is still HEX, the one taken when it was checked. Prints the pushed
      reference with its digest. Reads the token from TOKEN and the user from GITHUB_ACTOR.

crane gets the credential in its own environment (DOCKER_AUTH_CONFIG) and nowhere else. It reads that variable only when
a Docker config file exists, so it also gets an empty one, in a temporary directory outside the workspace. While crane
runs, every file in the workspace is searched for the credential; if one holds it, the command fails.
"""
import argparse
import base64
import hashlib
import io
import json
import os
import pathlib
import platform
import subprocess
import sys
import tarfile
import tempfile
import urllib.request

CRANE_VERSION = "v0.22.1"
CRANE_URL = ("https://github.com/google/go-containerregistry/releases/download/"
             f"{CRANE_VERSION}/go-containerregistry_Linux_x86_64.tar.gz")
CRANE_SHA256 = "0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0"  # of the .tar.gz, from its checksums.txt
CHUNK = 1 << 20


class Refused(Exception):
    """Nothing may be pushed, or what was pushed cannot be trusted."""


def sha256_of(path: pathlib.Path) -> str:
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def unpack_crane(archive: bytes, to: pathlib.Path) -> pathlib.Path:
    found = hashlib.sha256(archive).hexdigest()
    if found != CRANE_SHA256:
        raise Refused(f"the crane download has SHA-256 {found}, not the pinned {CRANE_SHA256}")
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        binary = tar.extractfile("crane").read()
    to.mkdir(parents=True, exist_ok=True)
    crane = to / "crane"
    crane.write_bytes(binary)
    crane.chmod(0o755)
    return crane


def fetch(to: pathlib.Path) -> pathlib.Path:
    if platform.machine() != "x86_64":
        raise Refused(f"crane is pinned for x86_64 only, this machine is {platform.machine()}")
    with urllib.request.urlopen(CRANE_URL, timeout=120) as response:
        return unpack_crane(response.read(), to)


def holds(path: pathlib.Path, secrets: list[bytes]) -> bool:
    keep = max(map(len, secrets)) - 1  # a secret can lie across two chunks
    tail = b""
    with open(path, "rb") as f:
        while chunk := f.read(CHUNK):
            window = tail + chunk
            if any(s in window for s in secrets):
                return True
            tail = window[-keep:]
    return False


def files_holding(workspace: pathlib.Path, secrets: list[bytes]) -> tuple[int, list[str]]:
    """How many files were read, and which of them hold a secret."""
    read, found = 0, []
    for folder, _, names in os.walk(workspace):
        for name in names:
            path = pathlib.Path(folder, name)
            if path.is_symlink() or not path.is_file():
                continue
            read += 1
            if holds(path, secrets):
                found.append(str(path.relative_to(workspace)))
    return read, found


def push(crane: pathlib.Path, tar: pathlib.Path, sha256: str, target: str, workspace: pathlib.Path,
         user: str, token: str) -> str:
    """Pushes the tarball and returns the reference with its digest."""
    if not token:
        raise Refused("PACKAGES_TOKEN is not set for this repository: nothing can be pushed")
    found = sha256_of(tar)
    if found != sha256:
        raise Refused(f"the tarball has SHA-256 {found}, but {sha256} was checked")
    auth = base64.b64encode(f"{user}:{token}".encode()).decode()
    with tempfile.TemporaryDirectory(prefix="push-image-") as tmp:
        if pathlib.Path(tmp).resolve().is_relative_to(workspace.resolve()):
            raise Refused(f"the temporary directory {tmp} is inside the workspace")
        pathlib.Path(tmp, "config.json").write_text("{}", encoding="utf-8")
        refs = pathlib.Path(tmp, "refs")
        env = {k: v for k, v in os.environ.items() if k != "TOKEN"}
        env["DOCKER_CONFIG"] = tmp
        env["DOCKER_AUTH_CONFIG"] = json.dumps({"auths": {target.split("/", 1)[0]: {"auth": auth}}})
        running = subprocess.Popen([str(crane), "push", str(tar), target, "--image-refs", str(refs)], env=env)
        try:
            read, holding = files_holding(workspace, [token.encode(), auth.encode()])
        finally:
            status = running.wait()
        if holding:
            raise Refused(f"the registry credential is in the workspace: {', '.join(holding)}")
        if status != 0:
            raise Refused(f"crane push ended with status {status}")
        ref = refs.read_text(encoding="utf-8").strip()
    if "@sha256:" not in ref:
        raise Refused(f"no digest in the pushed reference {ref!r}")
    print(f"searched during the push: {read} files in the workspace, none holds the registry credential", file=sys.stderr)
    return ref


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Push an image tarball without writing the credential to a file.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("fetch").add_argument("dir", type=pathlib.Path)
    p = commands.add_parser("push")
    for name in ("--crane", "--tar", "--workspace"):
        p.add_argument(name, type=pathlib.Path, required=True)
    for name in ("--sha256", "--target"):
        p.add_argument(name, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "fetch":
            print(fetch(args.dir))
        else:
            print(push(args.crane, args.tar, args.sha256, args.target, args.workspace,
                       os.environ.get("GITHUB_ACTOR", ""), os.environ.get("TOKEN", "")))
    except Refused as e:
        print(f"push_image: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
