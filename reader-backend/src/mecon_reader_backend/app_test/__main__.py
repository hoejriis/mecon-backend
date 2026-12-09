"""`python -m mecon_reader_backend.app_test [serve]` runs the app test endpoint;
`python -m mecon_reader_backend.app_test ctl <command> ...` sends one operator command over the control socket.

Every option also reads an environment variable (named in `--help`); an option wins over its variable.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import signal
import sys

from .control import COMMANDS, send_command
from .endpoint import ConfigError, Endpoint, load_world, run

DEFAULT_SOCKET = "/tmp/mecon-app-test/control.sock"


def _env_float(name: str, default: float) -> float:
    value = os.environ.get(name)
    return default if value in (None, "") else float(value)


def _env_int(name: str, default: int) -> int:
    value = os.environ.get(name)
    return default if value in (None, "") else int(value)


def parse_serve(argv: list[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="python -m mecon_reader_backend.app_test serve",
                                description="Serve the Reader API facade over a synthetic world (app test endpoint).")
    p.add_argument("--world", default=os.environ.get("MECON_APP_TEST_WORLD") or None,
                   help="the world file (MECON_APP_TEST_WORLD; default: the packaged app_test/world.json)")
    p.add_argument("--origin", default=os.environ.get("MECON_APP_TEST_ORIGIN") or None,
                   help="the https origin the app sends as Origin (MECON_APP_TEST_ORIGIN); required")
    p.add_argument("--host", default=os.environ.get("MECON_APP_TEST_HOST") or "127.0.0.1",
                   help="the address the facade listens on (MECON_APP_TEST_HOST, 127.0.0.1)")
    p.add_argument("--port", type=int, default=_env_int("MECON_APP_TEST_PORT", 8787),
                   help="the facade's port (MECON_APP_TEST_PORT, 8787)")
    p.add_argument("--trusted-proxy", action="append",
                   default=[x.strip() for x in os.environ.get("MECON_APP_TEST_TRUSTED_PROXIES", "").split(",")
                            if x.strip()],
                   help="an address or CIDR whose X-Forwarded-For is believed (repeatable; "
                        "MECON_APP_TEST_TRUSTED_PROXIES, comma-separated)")
    p.add_argument("--approve-after-s", type=float, default=_env_float("MECON_APP_TEST_APPROVE_AFTER_S", 3.0),
                   help="seconds before an auto-approve account's login is approved (MECON_APP_TEST_APPROVE_AFTER_S, 3)")
    p.add_argument("--expire-after-s", type=float, default=_env_float("MECON_APP_TEST_EXPIRE_AFTER_S", 30.0),
                   help="the lifetime of the reserved expiring address's request (MECON_APP_TEST_EXPIRE_AFTER_S, 30)")
    p.add_argument("--login-lifetime-s", type=float, default=_env_float("MECON_APP_TEST_LOGIN_LIFETIME_S", 900.0),
                   help="the lifetime of every other login request (MECON_APP_TEST_LOGIN_LIFETIME_S, 900)")
    p.add_argument("--control-socket", default=os.environ.get("MECON_APP_TEST_CONTROL_SOCKET") or DEFAULT_SOCKET,
                   help=f"the operator's unix socket (MECON_APP_TEST_CONTROL_SOCKET, {DEFAULT_SOCKET})")
    p.add_argument("--tls-cert", default=os.environ.get("MECON_APP_TEST_TLS_CERT") or None,
                   help="serve TLS with this certificate file (MECON_APP_TEST_TLS_CERT); for a local client with no "
                        "reverse proxy in front. Needs --tls-key")
    p.add_argument("--tls-key", default=os.environ.get("MECON_APP_TEST_TLS_KEY") or None,
                   help="the private key file for --tls-cert (MECON_APP_TEST_TLS_KEY)")
    args = p.parse_args(argv)
    if bool(args.tls_cert) != bool(args.tls_key):
        p.error("--tls-cert and --tls-key go together")
    if not args.origin:
        p.error("--origin (or MECON_APP_TEST_ORIGIN) is required")
    if not args.origin.startswith("https://") or args.origin.rstrip("/") != args.origin:
        p.error("--origin must be an https origin with no trailing slash, as a browser or the app sends it")
    return args


def serve_main(argv: list[str]) -> int:
    args = parse_serve(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)  # one line per adapter call (a stream polls every 0.25 s)
    try:
        endpoint = Endpoint.build(load_world(args.world), origin=args.origin, approve_after_s=args.approve_after_s,
                                  expire_after_s=args.expire_after_s, login_lifetime_s=args.login_lifetime_s,
                                  commit=os.environ.get("MECON_APP_TEST_COMMIT") or None)
    except (ConfigError, OSError, ValueError, KeyError) as e:
        print(f"app test endpoint: bad world or option: {type(e).__name__}: {e}", file=sys.stderr)
        return 2

    async def main() -> None:
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, stop.set)
        await run(endpoint, host=args.host, port=args.port, control_socket=args.control_socket,
                  trusted_proxies=args.trusted_proxy, stop=stop, tls_cert=args.tls_cert, tls_key=args.tls_key)

    asyncio.run(main())
    return 0


def ctl_main(argv: list[str]) -> int:
    usage = "\n".join("  " + u for _, u in COMMANDS.values())
    p = argparse.ArgumentParser(prog="python -m mecon_reader_backend.app_test ctl",
                                description="Send one operator command to the running app test endpoint.",
                                epilog="commands:\n" + usage, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--control-socket", default=os.environ.get("MECON_APP_TEST_CONTROL_SOCKET") or DEFAULT_SOCKET)
    p.add_argument("command", choices=sorted(COMMANDS))
    p.add_argument("args", nargs="*")
    args = p.parse_args(argv)
    try:
        answer = asyncio.run(send_command(args.control_socket, args.command, args.args))
    except (OSError, asyncio.TimeoutError, ValueError) as e:
        print(f"cannot reach the control socket: {type(e).__name__}", file=sys.stderr)
        return 2
    print(json.dumps(answer, indent=2))
    return 0 if answer.get("ok") else 1


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] == "ctl":
        return ctl_main(argv[1:])
    if argv and argv[0] == "serve":
        argv = argv[1:]
    return serve_main(argv)


if __name__ == "__main__":
    sys.exit(main())
