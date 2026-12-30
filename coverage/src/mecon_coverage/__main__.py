"""``python -m mecon_coverage``: serves the coverage routes (``server.py``), off unless configured.

    python -m mecon_coverage                 # listens on MECON_COVERAGE_HOST:MECON_COVERAGE_PORT (0.0.0.0:8080)
    python -m mecon_coverage --check-config  # 0 when the config turns the service on, 1 (and the reason) when not
"""
from __future__ import annotations

import os
import sys

from . import jsonlog
from .server import CONFIG_ENV, ConfigError, read_config


def main(argv: list[str]) -> int:
    if argv[:1] == ["--check-config"]:
        try:
            read_config(os.environ.get(CONFIG_ENV))
        except ConfigError as e:
            print(f"off: {e}")
            return 1
        print("on")
        return 0
    if argv:
        print("usage: python -m mecon_coverage [--check-config]", file=sys.stderr)
        return 2
    import uvicorn

    try:
        level = read_config(os.environ.get(CONFIG_ENV)).get("log_level", "info")
    except ConfigError:  # the service starts off and says why, at the default level
        level = "info"
    jsonlog.configure(level, "mecon_coverage")
    uvicorn.run("mecon_coverage.server:app_from_env", factory=True,
                host=os.environ.get("MECON_COVERAGE_HOST", "0.0.0.0"),
                port=int(os.environ.get("MECON_COVERAGE_PORT", "8080")),
                server_header=False, date_header=False, access_log=False, log_config=None, log_level=None)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
