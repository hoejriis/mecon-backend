"""The runnable service (README "Running it"). Off unless a config file names an authority.

The config file, a JSON object, is named by ``MECON_COVERAGE_CONFIG``:

    {"store_dir": "/data/store", "authority_file": "/etc/mecon-coverage/authority.json",
     "retention_days": 365, "maintenance": true}

or, to take the Backend's own credentials, sources and consent records (``coreauthority.py``):

    {"store_dir": "/data/store", "core_database": "/core-data/core.sqlite3", "deployment_id": "dep_...",
     "retention_days": 365, "maintenance": true}

- **Off by default.** With no config file, one that cannot be read or checked, or one that names no authority, no
  coverage route exists: every upload is 404 and ``/healthz`` answers 503 with the reason. Nothing is stored. Exactly
  one authority is named: ``authority_file`` (a test deployment) or ``core_database`` with ``deployment_id``.
- **On:** the store at ``store_dir`` (created if missing), the authority, and the hourly maintenance pass unless
  ``"maintenance": false``. With the core's database the pass also retires, in the store, the sources the core retired.
  ``/healthz`` answers 200.

On or off, ``GET /version`` names the running build (``version.py``).
"""
from __future__ import annotations

import json
import logging
import os
import time

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .app import create_app
from .coreauthority import CoreAuthority, apply_retirements
from .fileauthority import FileAuthority
from .jsonlog import LEVELS
from .maintenance import Maintenance
from .store import Store
from .version import build_info, version_route

log = logging.getLogger(__name__)

CONFIG_ENV = "MECON_COVERAGE_CONFIG"
KEYS = {"store_dir", "authority_file", "core_database", "deployment_id", "retention_days", "maintenance",
        "log_level"}


class ConfigError(Exception):
    pass


def read_config(path: str | None) -> dict:
    if not path:
        raise ConfigError(f"{CONFIG_ENV} is not set")
    try:
        with open(path, encoding="utf-8") as f:
            cfg = json.load(f)
    except FileNotFoundError:
        raise ConfigError("no config file") from None
    except (OSError, ValueError) as e:
        raise ConfigError(f"config file unreadable: {type(e).__name__}") from None
    if not isinstance(cfg, dict):
        raise ConfigError("config is not a JSON object")
    unknown = set(cfg) - KEYS
    if unknown:
        raise ConfigError(f"unknown config keys: {sorted(unknown)}")
    named = [k for k in ("authority_file", "core_database") if cfg.get(k) is not None]
    if not named:
        raise ConfigError("no authority_file or core_database: the service stays off")
    if len(named) > 1:
        raise ConfigError("authority_file and core_database are both named: name one authority")
    if not isinstance(cfg[named[0]], str) or not cfg[named[0]]:
        raise ConfigError(f"{named[0]} is not a path")
    if named[0] == "core_database" and (not isinstance(cfg.get("deployment_id"), str) or not cfg["deployment_id"]):
        raise ConfigError("core_database needs a deployment_id")
    if named[0] == "authority_file" and "deployment_id" in cfg:
        raise ConfigError("deployment_id belongs to core_database (the authority file names its own)")
    if not isinstance(cfg.get("store_dir"), str) or not cfg["store_dir"]:
        raise ConfigError("no store_dir")
    r = cfg.get("retention_days", 365)
    if not isinstance(r, int) or isinstance(r, bool) or r < 1:
        raise ConfigError("retention_days is not a positive integer")
    if not isinstance(cfg.get("maintenance", True), bool):
        raise ConfigError("maintenance is not true or false")
    level = cfg.get("log_level", "info")
    if not isinstance(level, str) or level not in LEVELS:
        raise ConfigError("log_level is not debug, info, warn or error")
    return cfg


def off_app(reason: str) -> Starlette:
    async def healthz(request: Request) -> JSONResponse:
        return JSONResponse({"status": "off", "reason": reason}, status_code=503)

    app = Starlette(routes=[Route("/healthz", healthz, methods=["GET"]), version_route(build_info())])
    app.state.off_reason = reason
    return app


def build(config_path: str | None, clock=lambda: int(time.time())) -> Starlette:
    try:
        cfg = read_config(config_path)
    except ConfigError as e:
        log.warning("coverage service off: %s", e)
        return off_app(str(e))
    store = Store(cfg["store_dir"], clock=clock, retention_days=cfg.get("retention_days", 365))
    retirements = None
    if "core_database" in cfg:
        authority = CoreAuthority(cfg["core_database"], cfg["deployment_id"], clock=clock)
        retirements = lambda s: apply_retirements(s, authority)  # noqa: E731
    else:
        authority = FileAuthority(cfg["authority_file"])
    maintenance = Maintenance(store, retirements=retirements) if cfg.get("maintenance", True) else None
    app = create_app(store, authority, maintenance=maintenance)

    async def healthz(request: Request) -> JSONResponse:
        return JSONResponse({"status": "ok"})

    app.add_route("/healthz", healthz, methods=["GET"])
    app.routes.append(version_route(build_info()))
    app.state.off_reason = None
    app.state.store = store
    return app


def app_from_env() -> Starlette:
    """The factory a server runs: ``uvicorn --factory mecon_coverage.server:app_from_env``."""
    return build(os.environ.get(CONFIG_ENV))
