"""The runnable service (README "Running it"). Off unless a config file names an authority.

The config file, a JSON object, is named by ``MECON_COVERAGE_CONFIG``:

    {"store_dir": "/data/store", "authority_file": "/etc/mecon-coverage/authority.json",
     "retention_days": 365, "maintenance": true}

- **Off by default.** With no config file, one that cannot be read or checked, or one that names no authority, no
  coverage route exists: every request is 404 and ``/healthz`` answers 503 with the reason. Nothing is stored.
- **On:** the store at ``store_dir`` (created if missing), the authority file (``fileauthority.py``), and the hourly
  maintenance pass unless ``"maintenance": false``. ``/healthz`` answers 200.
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
from .fileauthority import FileAuthority
from .maintenance import Maintenance
from .store import Store

log = logging.getLogger(__name__)

CONFIG_ENV = "MECON_COVERAGE_CONFIG"
KEYS = {"store_dir", "authority_file", "retention_days", "maintenance"}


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
    if not isinstance(cfg.get("authority_file"), str) or not cfg["authority_file"]:
        raise ConfigError("no authority_file: the service stays off")
    if not isinstance(cfg.get("store_dir"), str) or not cfg["store_dir"]:
        raise ConfigError("no store_dir")
    r = cfg.get("retention_days", 365)
    if not isinstance(r, int) or isinstance(r, bool) or r < 1:
        raise ConfigError("retention_days is not a positive integer")
    if not isinstance(cfg.get("maintenance", True), bool):
        raise ConfigError("maintenance is not true or false")
    return cfg


def off_app(reason: str) -> Starlette:
    async def healthz(request: Request) -> JSONResponse:
        return JSONResponse({"status": "off", "reason": reason}, status_code=503)

    app = Starlette(routes=[Route("/healthz", healthz, methods=["GET"])])
    app.state.off_reason = reason
    return app


def build(config_path: str | None, clock=lambda: int(time.time())) -> Starlette:
    try:
        cfg = read_config(config_path)
    except ConfigError as e:
        log.warning("coverage service off: %s", e)
        return off_app(str(e))
    store = Store(cfg["store_dir"], clock=clock, retention_days=cfg.get("retention_days", 365))
    authority = FileAuthority(cfg["authority_file"])
    maintenance = Maintenance(store) if cfg.get("maintenance", True) else None
    app = create_app(store, authority, maintenance=maintenance)

    async def healthz(request: Request) -> JSONResponse:
        return JSONResponse({"status": "ok"})

    app.add_route("/healthz", healthz, methods=["GET"])
    app.state.off_reason = None
    app.state.store = store
    return app


def app_from_env() -> Starlette:
    """The factory a server runs: ``uvicorn --factory mecon_coverage.server:app_from_env``."""
    return build(os.environ.get(CONFIG_ENV))
