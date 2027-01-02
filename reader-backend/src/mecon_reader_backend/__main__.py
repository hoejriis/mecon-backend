"""Run the facade: `python -m mecon_reader_backend --world <worlds.json>` or `--core-url <url> --token-file <path>`.

- `--world` serves a synthetic in-memory world behind the fake adapters. It is for poking at the API by hand,
  never for deployment.
- `--core-url` wires in the HTTP adapters: `HttpSessionLookup` (contracts/session-lookup/v1, at `--lookup-url`,
  default the core URL) and `HttpReaderCore` (contracts/reader-core/v1). The reader core gets the service token read
  from `--token-file`; the session lookup gets the one from `--lookup-token-file`, or the same token when that is not
  given. `HttpTokenCore` (contracts/access-tokens/v1, the core's mint, list and revoke), `HttpCoverageCore` (the core's
  native coverage credential operations), `HttpNativePushCore` (its native push token operations), `HttpEventCore` (its
  last log events), `HttpOperatorReads` (its job, enrolment and broker status reads) and `HttpDiagnosticsCore` (its store
  of app diagnostics) use the core URL and the reader core's token. Every option also reads an environment variable (named in `--help`).

Either way it listens on the loopback address unless `--host` says otherwise.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import sys

from . import jsonlog, logring

log = logging.getLogger("mecon_reader_backend")


# An open event stream never ends on its own, so a stop waits at most this long for open responses. It is above the default
# bounds of a session lookup and a core call together (2 s and 5 s), so a send in progress still gets its answer, and
# below the 10 s after which a container is killed.
GRACEFUL_STOP_S = 8


def _env_float(name: str, default: float) -> float:
    value = os.environ.get(name)
    return default if value in (None, "") else float(value)


def parse(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="mecon-reader-backend")
    src = p.add_mutually_exclusive_group()
    src.add_argument("--world", help="a worlds.json file (contracts/reader-api/v1/cases/worlds.json): fake adapters; "
                                     "--world wins over MECON_READER_CORE_URL when both are set")
    src.add_argument("--core-url", default=os.environ.get("MECON_READER_CORE_URL") or None,
                     help="the core's base URL on the private network, including any prefix in front of /reader/ "
                          "(MECON_READER_CORE_URL): HTTP adapters")
    p.add_argument("--name", default="two-fleets", help="which world of the file (with --world)")
    p.add_argument("--lookup-url", default=os.environ.get("MECON_READER_LOOKUP_URL") or None,
                   help="the session lookup's base URL (MECON_READER_LOOKUP_URL; default: --core-url)")
    p.add_argument("--token-file", default=os.environ.get("MECON_READER_SERVICE_TOKEN_FILE") or None,
                   help="the mode-600 service token file (MECON_READER_SERVICE_TOKEN_FILE); required with --core-url")
    p.add_argument("--lookup-token-file", default=os.environ.get("MECON_READER_LOOKUP_TOKEN_FILE") or None,
                   help="the session lookup's own service token file, for a core that gives the two routes separate "
                        "tokens (MECON_READER_LOOKUP_TOKEN_FILE; default: --token-file)")
    p.add_argument("--core-timeout-s", type=float, default=_env_float("MECON_READER_CORE_TIMEOUT_S", 5.0),
                   help="bound on one core call (MECON_READER_CORE_TIMEOUT_S, 5)")
    p.add_argument("--events-margin-s", type=float, default=_env_float("MECON_READER_EVENTS_MARGIN_S", 5.0),
                   help="added to a readEvents call's wait_s to bound it (MECON_READER_EVENTS_MARGIN_S, 5)")
    p.add_argument("--lookup-timeout-s", type=float, default=_env_float("MECON_READER_LOOKUP_TIMEOUT_S", 2.0),
                   help="bound on one session lookup (MECON_READER_LOOKUP_TIMEOUT_S, 2)")
    p.add_argument("--host", default=os.environ.get("MECON_READER_HOST") or "127.0.0.1",
                   help="the address to listen on (MECON_READER_HOST, 127.0.0.1)")
    p.add_argument("--port", type=int, default=int(os.environ.get("MECON_READER_PORT") or 8787),
                   help="the port to listen on (MECON_READER_PORT, 8787)")
    p.add_argument("--origin", default=os.environ.get("MECON_READER_ORIGIN") or "http://127.0.0.1:8787",
                   help="the Reader origin to allow (MECON_READER_ORIGIN)")
    p.add_argument("--trusted-proxy", action="append", default=None,
                   help="an address or CIDR whose X-Forwarded-For is believed (repeatable; MECON_READER_TRUSTED_PROXIES, "
                        "comma-separated, when the option is not given)")
    p.add_argument("--endpoint-discovery", action="store_true",
                   default=os.environ.get("MECON_READER_ENDPOINT_DISCOVERY") in ("1", "true", "yes"),
                   help="serve the endpoint-discovery routes under /.well-known/mecon/endpoints/v1/ "
                        "(MECON_READER_ENDPOINT_DISCOVERY=1); the core must serve the two reader-core operations")
    p.add_argument("--identity-rate-per-min", type=int,
                   default=int(os.environ.get("MECON_READER_IDENTITY_RATE_PER_MIN") or 600),
                   help="identity answers a minute per source address (MECON_READER_IDENTITY_RATE_PER_MIN, 600)")
    p.add_argument("--log-level", default=os.environ.get("MECON_READER_LOG_LEVEL") or "info",
                   help="debug, info, warn or error: the lowest level of the facade's own log lines, one JSON object each on "
                        "stderr (MECON_READER_LOG_LEVEL, info)")
    p.add_argument("--log-ring", type=int, default=int(os.environ.get("MECON_READER_LOG_RING") or logring.DEFAULT_SIZE),
                   help="how many of the facade's own last log events are kept in memory for an Instance Admin to read "
                        f"(MECON_READER_LOG_RING, {logring.DEFAULT_SIZE}; 1 to {logring.MAX_SIZE})")
    args = p.parse_args(argv)
    if args.log_level not in jsonlog.LEVELS:  # not `choices`: argparse does not check a default taken from the variable
        p.error("--log-level (or MECON_READER_LOG_LEVEL) must be debug, info, warn or error")
    if not 1 <= args.log_ring <= logring.MAX_SIZE:
        p.error(f"--log-ring (or MECON_READER_LOG_RING) must be 1 to {logring.MAX_SIZE}")
    if args.trusted_proxy is None:
        env = os.environ.get("MECON_READER_TRUSTED_PROXIES") or ""
        args.trusted_proxy = [x.strip() for x in env.split(",") if x.strip()]
    if not args.world and not args.core_url:
        p.error("one of --world or --core-url (or MECON_READER_CORE_URL) is required")
    if not args.world and not args.token_file:
        p.error("--core-url needs --token-file (or MECON_READER_SERVICE_TOKEN_FILE)")
    return args


def build(args: argparse.Namespace):
    """(app, lookup, core) for the parsed options. Nothing is contacted until a request arrives. Attaches the log ring."""
    from . import FacadeConfig, create_app

    ring = logring.attach("mecon_reader_backend", getattr(args, "log_ring", logring.DEFAULT_SIZE))

    if args.world:
        from .fakes import build as build_fake

        with open(args.world, encoding="utf-8") as f:
            desc = json.load(f)["worlds"][args.name]
        from .fakes import FakeCoverageCore, FakeDiagnosticsCore, FakeEventCore, FakeNativePushCore, FakeTokenCore

        world, lookup, core = build_fake(desc)
        world.reader_origins = (args.origin,)
        cfg = FacadeConfig(reader_origins=(args.origin,), trusted_proxies=tuple(args.trusted_proxy),
                           endpoint_discovery=getattr(args, "endpoint_discovery", False),
                           identity_rate_per_min=getattr(args, "identity_rate_per_min", 600))
        coverage = FakeCoverageCore(world) if world.coverage else None
        native_push = FakeNativePushCore(world) if world.native_push else None
        return create_app(lookup, core, cfg, token_core=FakeTokenCore(world), coverage_core=coverage,
                          native_push_core=native_push, event_core=FakeEventCore(world), log_ring=ring,
                          diagnostics_core=FakeDiagnosticsCore(world)), lookup, core

    from .http_core import HttpReaderCore
    from .http_lookup import HttpSessionLookup
    from .http_coverage import HttpCoverageCore
    from .http_diagnostics import HttpDiagnosticsCore
    from .http_events import HttpEventCore
    from .http_nativepush import HttpNativePushCore
    from .http_operator_reads import HttpOperatorReads
    from .http_tokens import HttpTokenCore

    lookup = HttpSessionLookup(args.lookup_url or args.core_url, args.lookup_token_file or args.token_file,
                               timeout_s=args.lookup_timeout_s)
    core = HttpReaderCore(args.core_url, args.token_file, timeout_s=args.core_timeout_s,
                          events_margin_s=args.events_margin_s)
    # The facade's own bounds sit just above the adapters', so an adapter's timeout answers first.
    cfg = FacadeConfig(reader_origins=(args.origin,), trusted_proxies=tuple(args.trusted_proxy),
                       lookup_timeout_s=args.lookup_timeout_s + 0.5,
                       core_timeout_s=args.core_timeout_s + args.events_margin_s + 1.0,
                       endpoint_discovery=getattr(args, "endpoint_discovery", False),
                       identity_rate_per_min=getattr(args, "identity_rate_per_min", 600))
    tokens = HttpTokenCore(args.core_url, args.token_file, timeout_s=args.core_timeout_s)
    coverage = HttpCoverageCore(args.core_url, args.token_file, timeout_s=args.core_timeout_s)
    events = HttpEventCore(args.core_url, args.token_file, timeout_s=args.core_timeout_s)
    native_push = HttpNativePushCore(args.core_url, args.token_file, timeout_s=args.core_timeout_s)
    operator_reads = HttpOperatorReads(args.core_url, args.token_file, timeout_s=args.core_timeout_s)
    diagnostics = HttpDiagnosticsCore(args.core_url, args.token_file, timeout_s=args.core_timeout_s)
    return create_app(lookup, core, cfg, token_core=tokens, coverage_core=coverage,
                      native_push_core=native_push, operator_reads_core=operator_reads, event_core=events,
                      log_ring=ring, diagnostics_core=diagnostics), lookup, core


def main(argv: list[str] | None = None) -> int:
    args = parse(argv)
    import uvicorn

    from .version import build_info

    jsonlog.configure(args.log_level, "mecon_reader_backend")
    app, _, _ = build(args)
    b = build_info()
    log.info("mecon-reader-facade %s, commit %s, built %s", b["version"] or "dev", b["commit"] or "unknown",
             b["built_at"] or "unknown")
    if args.world:
        log.info("fake world %r: synthetic data only; logins are approved out of band", args.name)
    else:
        log.info("core %s: HTTP session lookup, reader core and token adapters", args.core_url)
    # access_log: uvicorn's own lines hold the query string
    uvicorn.run(app, host=args.host, port=args.port, log_config=None, log_level=None, access_log=False,
                timeout_graceful_shutdown=GRACEFUL_STOP_S)
    return 0


if __name__ == "__main__":
    sys.exit(main())
