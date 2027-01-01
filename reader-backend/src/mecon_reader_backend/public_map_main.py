"""Run the anonymous public map feed: `python -m mecon_reader_backend.public_map --store <processing.sqlite>
--eligibility-file <eligibility.toml> [--fleet-receivers-url <url> --service-token-file <path>] [--enabled]`.

A process of its own, apart from the facade: it imports nothing of the facade and never reads a session, a cookie or
a token. It opens the processing store read-only. Who may publish is read from the eligibility file at every refresh
and fails closed (public_map_eligibility.py); with `--fleet-receivers-url`, fleet membership is asked of the core at
every refresh and fails closed too (public_map_fleet.py). The feed is **off unless `--enabled`** (or `MECON_PUBLIC_MAP_ENABLED`)
says otherwise: off, both operations answer 404 `not_found`. Every option also reads an environment variable (named
in `--help`). It listens on the loopback address unless `--host` says otherwise.
"""
from __future__ import annotations

import argparse
import ipaddress
import logging
import os
import sys

from .jsonlog import LEVELS, configure

log = logging.getLogger("mecon_reader_backend.public_map")

TRUE = frozenset({"1", "true", "yes", "on"})
FALSE = frozenset({"", "0", "false", "no", "off"})


def _env_flag(p: argparse.ArgumentParser, name: str) -> bool:
    value = os.environ.get(name, "").strip().lower()
    if value in TRUE:
        return True
    if value in FALSE:
        return False
    p.error(f"{name} must be one of {', '.join(sorted(TRUE | FALSE - {''}))}")
    return False  # not reached


def _env_port(p: argparse.ArgumentParser, name: str, default: int) -> int:
    value = os.environ.get(name)
    if value in (None, ""):
        return default
    try:
        return int(value)
    except ValueError:
        p.error(f"{name} must be a port number")
        return default  # not reached


def parse(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="python -m mecon_reader_backend.public_map")
    p.add_argument("--store", default=os.environ.get("MECON_PUBLIC_MAP_STORE") or None,
                   help="the processing store (processing/'s SQLite file), opened read-only (MECON_PUBLIC_MAP_STORE)")
    p.add_argument("--eligibility-file", default=os.environ.get("MECON_PUBLIC_MAP_ELIGIBILITY_FILE") or None,
                   help="the TOML file naming who may publish (MECON_PUBLIC_MAP_ELIGIBILITY_FILE); read again at "
                        "every refresh, and any problem with it publishes nothing")
    p.add_argument("--processing-config", default=os.environ.get("MECON_PUBLIC_MAP_PROCESSING_CONFIG") or None,
                   help="the processor's config.toml (MECON_PUBLIC_MAP_PROCESSING_CONFIG, optional): every source "
                        "name in the eligibility file must be one of its [sources.<name>], or nothing publishes")
    p.add_argument("--fleet-receivers-url", default=os.environ.get("MECON_PUBLIC_MAP_FLEET_RECEIVERS_URL") or None,
                   help="the core's fleet receivers operation (MECON_PUBLIC_MAP_FLEET_RECEIVERS_URL, optional): asked "
                        "at every refresh; a receiver in a fleet then counts only if the fleet is the owner's, and "
                        "any problem with the answer publishes nothing")
    p.add_argument("--service-token-file", default=os.environ.get("MECON_PUBLIC_MAP_SERVICE_TOKEN_FILE") or None,
                   help="the mode-600 file holding the feed's own credential for --fleet-receivers-url "
                        "(MECON_PUBLIC_MAP_SERVICE_TOKEN_FILE), read again at every call")
    p.add_argument("--host", default=os.environ.get("MECON_PUBLIC_MAP_HOST") or "127.0.0.1",
                   help="the address to listen on (MECON_PUBLIC_MAP_HOST, 127.0.0.1)")
    p.add_argument("--port", type=int, default=_env_port(p, "MECON_PUBLIC_MAP_PORT", 8788),
                   help="the port to listen on (MECON_PUBLIC_MAP_PORT, 8788)")
    env_proxies = [a.strip() for a in os.environ.get("MECON_PUBLIC_MAP_TRUSTED_PROXIES", "").split(",") if a.strip()]
    p.add_argument("--trusted-proxy", action="append", default=None,
                   help="an address or CIDR whose X-Forwarded-For is believed (repeatable; "
                        "MECON_PUBLIC_MAP_TRUSTED_PROXIES, comma-separated; none by default)")
    p.add_argument("--enabled", action=argparse.BooleanOptionalAction,
                   default=_env_flag(p, "MECON_PUBLIC_MAP_ENABLED"),
                   help="serve the feed (MECON_PUBLIC_MAP_ENABLED; off by default: both operations answer 404)")
    p.add_argument("--log-level", default=os.environ.get("MECON_PUBLIC_MAP_LOG_LEVEL") or "info",
                   help="debug, info, warn or error: the lowest level of the feed's own log lines, one JSON object each on "
                        "stderr (MECON_PUBLIC_MAP_LOG_LEVEL, info)")
    args = p.parse_args(argv)
    if args.log_level not in LEVELS:
        p.error("--log-level (or MECON_PUBLIC_MAP_LOG_LEVEL) must be debug, info, warn or error")
    if args.trusted_proxy is None:
        args.trusted_proxy = env_proxies
    if not args.store:
        p.error("--store (or MECON_PUBLIC_MAP_STORE) is required")
    if not args.eligibility_file:
        p.error("--eligibility-file (or MECON_PUBLIC_MAP_ELIGIBILITY_FILE) is required")
    if bool(args.fleet_receivers_url) != bool(args.service_token_file):
        p.error("--fleet-receivers-url and --service-token-file go together")
    if args.fleet_receivers_url and not args.fleet_receivers_url.startswith(("http://", "https://")):
        p.error("--fleet-receivers-url must be an http:// or https:// URL")
    if not 0 < args.port < 65536:
        p.error("--port must be from 1 to 65535")
    for proxy in args.trusted_proxy:
        try:
            ipaddress.ip_network(proxy, strict=False)
        except ValueError:
            p.error(f"--trusted-proxy {proxy!r} is not an address or CIDR")
    return args


def build(args: argparse.Namespace):
    """(app, feed) for the parsed options. Nothing is read until a request arrives."""
    from .public_map import PublicMapConfig, PublicMapFeed, create_public_map_app
    from .public_map_eligibility import EligibilityFile

    eligibility = EligibilityFile(args.eligibility_file, args.processing_config)
    if args.fleet_receivers_url:
        from .public_map_fleet import CoreFleetEligibility, CoreFleetReceivers

        eligibility = CoreFleetEligibility(eligibility,
                                           CoreFleetReceivers(args.fleet_receivers_url, args.service_token_file))
    config = PublicMapConfig(enabled=bool(args.enabled), trusted_proxies=tuple(args.trusted_proxy))
    feed = PublicMapFeed(args.store, config, eligibility=eligibility)
    return create_public_map_app(feed), feed


def main(argv: list[str] | None = None) -> int:
    args = parse(argv)
    import uvicorn

    # The feed's own lines (an eligibility file refused or read again): reason codes and counts, never contents.
    configure(args.log_level, "mecon_reader_backend")

    app, _ = build(args)
    state = "on" if args.enabled else "off (both operations answer 404; --enabled switches it on)"
    log.info("public map feed %s; store opened read-only", state)
    # The feed applies its own trusted-proxy rule (--trusted-proxy) to X-Forwarded-For; uvicorn's must not rewrite
    # the peer address first.
    uvicorn.run(app, host=args.host, port=args.port, log_config=None, log_level=None, proxy_headers=False)
    return 0
