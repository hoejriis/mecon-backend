"""The operator's control channel of the app test endpoint: a unix socket inside the container.

The socket is created mode 600 in a directory only its user can enter, and no port is published for it, so only a
process inside the container (`docker compose exec app-test python -m mecon_reader_backend.app_test ctl ...`) can
use it. One request is one JSON line, `{"command": ..., "args": [...]}`; the answer is one JSON line, `{"ok": true,
...}` or `{"ok": false, "error": ...}`. No answer carries a request id, a session credential or the service token; `approve` and `code` answer
confirmation codes, which sign no one in without the request id only the asking app holds.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import stat
from typing import Any, AsyncIterator

log = logging.getLogger("mecon_reader_backend.app_test")

MAX_LINE = 4096
COMMANDS = {
    # name: (number of arguments, usage)
    "approve": (1, "approve <address|request-id>   approve a pending login request; answers its code"),
    "code": (1, "code <address|request-id>      the confirmation code of an approved, unconfirmed request"),
    "end-sessions": (1, "end-sessions <address>          end every live session of an account (the app sees it revoked)"),
    "capability": (2, "capability <name> available|unavailable   mark a capability unavailable or back"),
    "core": (1, "core up|down                    mark the core unavailable (503) or back"),
    "stale": (1, "stale on|off                  make the core stale (an exchanged session's writes and grants are refused 403 authorization_stale) or not"),
    "coverage": ((0, 2), "coverage [--last N]           the coverage uploads received, oldest first: source id, status, code, stored"),
    "status": (0, "status                          accounts, reserved addresses, counts and switches"),
}


def execute(endpoint, command: str, args: list[str]) -> dict[str, Any]:
    """One command against the endpoint; refusals come back as `{"ok": false, "error": ...}`."""
    if command not in COMMANDS:
        return {"ok": False, "error": "unknown command"}
    want = COMMANDS[command][0]
    if not isinstance(args, list) or not all(isinstance(a, str) for a in args) \
            or (len(args) not in want if isinstance(want, tuple) else len(args) != want):
        return {"ok": False, "error": "usage: " + COMMANDS[command][1]}
    try:
        if command == "approve":
            answer = endpoint.approve(args[0])
        elif command == "code":
            answer = endpoint.codes(args[0])
        elif command == "end-sessions":
            answer = endpoint.end_sessions(args[0])
        elif command == "capability":
            answer = endpoint.set_capability(args[0], args[1])
        elif command == "core":
            answer = endpoint.set_core(args[0])
        elif command == "stale":
            answer = endpoint.set_stale(args[0])
        elif command == "coverage":
            if args and (args[0] != "--last" or not args[1].isdecimal() or len(args[1]) > 6):
                raise ValueError("usage: " + COMMANDS[command][1])
            answer = endpoint.coverage_uploads(int(args[1]) if args else None)
        else:
            answer = endpoint.status()
    except ValueError as e:
        return {"ok": False, "error": str(e)}
    # Never a request id or a code in the log: the answer carries the codes, the log line only the command.
    log.warning("operator: %s %s", command,
                " ".join(args) if command not in ("approve", "code") or "@" in args[0] else "<request>")
    return {"ok": True, **answer}


async def _handle(endpoint, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        line = await asyncio.wait_for(reader.readline(), 5)
        if len(line) > MAX_LINE or not line.endswith(b"\n"):
            answer = {"ok": False, "error": "request too long or incomplete"}
        else:
            try:
                req = json.loads(line)
                answer = execute(endpoint, req["command"], req.get("args", []))
            except (ValueError, KeyError, TypeError):
                answer = {"ok": False, "error": "a request is one JSON line: {\"command\": ..., \"args\": [...]}"}
        writer.write(json.dumps(answer).encode() + b"\n")
        await writer.drain()
    except (asyncio.TimeoutError, asyncio.LimitOverrunError, ValueError, ConnectionError):
        pass
    finally:
        writer.close()


def _prepare(path: str) -> None:
    """The socket's directory exists and only this user may enter it; a stale socket is removed (any other file is
    refused)."""
    d = os.path.dirname(os.path.abspath(path))
    os.makedirs(d, mode=0o700, exist_ok=True)
    st = os.stat(d)
    if st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise PermissionError("the control socket's directory must belong to this user and be mode 700")
    with contextlib.suppress(FileNotFoundError):
        if not stat.S_ISSOCK(os.lstat(path).st_mode):
            raise FileExistsError("the control socket path is taken by a file that is not a socket")
        os.unlink(path)


@contextlib.asynccontextmanager
async def serve_control(endpoint, path: str) -> AsyncIterator[str]:
    _prepare(path)
    old = os.umask(0o177)
    try:
        server = await asyncio.start_unix_server(lambda r, w: _handle(endpoint, r, w), path=path, limit=MAX_LINE + 1)
    finally:
        os.umask(old)
    os.chmod(path, 0o600)
    try:
        yield path
    finally:
        server.close()
        await server.wait_closed()
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path)


async def send_command(path: str, command: str, args: list[str], timeout_s: float = 5.0) -> dict[str, Any]:
    reader, writer = await asyncio.wait_for(asyncio.open_unix_connection(path, limit=1 << 20), timeout_s)
    try:
        writer.write(json.dumps({"command": command, "args": args}).encode() + b"\n")
        await writer.drain()
        line = await asyncio.wait_for(reader.readline(), timeout_s)
    finally:
        writer.close()
    return json.loads(line)
