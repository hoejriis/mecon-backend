"""The core's config file (core/README.md, "Config"): TOML, ``config_version = 1``, unknown keys refused.

    config_version = 1

    [storage]
    data_dir = "/data"            # required; the database files live here
    backup_dir = "/data/backups"  # optional; where a migration's backup goes (default <data_dir>/backups)
    writer_queue = 1000           # optional; jobs a file's writer holds before answering 503 core_unavailable
    busy_timeout_ms = 5000        # optional
    migrate_on_start = true       # optional; apply pending migrations (after a backup) when the service starts

    [http]
    host = "127.0.0.1"            # optional
    port = 8080                   # optional
    health_probe_interval_s = 5   # optional; /healthz commits its write probe at most once per interval

Secrets are named only by the path of a file that holds them, never by value: every key that names a secret ends in
``_file`` (``SECRET_WORDS``). The foundation reads no secret yet; the rule is checked against the schema by a test.
"""
from __future__ import annotations

import os
import tomllib
from dataclasses import dataclass

CONFIG_VERSION = 1
CONFIG_ENV = "MECON_CORE_CONFIG"
DEFAULT_PATH = "/etc/mecon-core/config.toml"
SECRET_WORDS = ("secret", "token", "password", "passphrase", "key", "credential")

# table -> key -> (type, required, (min, max) for ints or None)
SCHEMA: dict[str, dict[str, tuple[type, bool, tuple[int, int] | None]]] = {
    "storage": {
        "data_dir": (str, True, None),
        "backup_dir": (str, False, None),
        "writer_queue": (int, False, (1, 100_000)),
        "busy_timeout_ms": (int, False, (0, 600_000)),
        "migrate_on_start": (bool, False, None),
    },
    "http": {
        "host": (str, False, None),
        "port": (int, False, (1, 65535)),
        "health_probe_interval_s": (int, False, (1, 3600)),
    },
}


class ConfigError(Exception):
    pass


@dataclass(frozen=True)
class Config:
    data_dir: str
    backup_dir: str
    writer_queue: int = 1000
    busy_timeout_ms: int = 5000
    migrate_on_start: bool = True
    host: str = "127.0.0.1"
    port: int = 8080
    health_probe_interval_s: int = 5
    config_version: int = CONFIG_VERSION


def config_path(explicit: str | None = None) -> str:
    return explicit or os.environ.get(CONFIG_ENV) or DEFAULT_PATH


def _check_value(where: str, value: object, kind: type, bounds: tuple[int, int] | None) -> None:
    # bool is an int in Python; neither stands in for the other here
    if kind is int and (isinstance(value, bool) or not isinstance(value, int)):
        raise ConfigError(f"{where} is not an integer")
    if kind is not int and not isinstance(value, kind):
        raise ConfigError(f"{where} is not a {kind.__name__}")
    if kind is str and not value:
        raise ConfigError(f"{where} is empty")
    if bounds is not None and not bounds[0] <= value <= bounds[1]:  # type: ignore[operator]
        raise ConfigError(f"{where} is outside {bounds[0]}..{bounds[1]}")


def parse(data: dict) -> Config:
    if "config_version" not in data:
        raise ConfigError("config_version is missing")
    v = data["config_version"]
    if isinstance(v, bool) or v != CONFIG_VERSION:
        raise ConfigError(f"config_version {v!r} is not supported (this code reads {CONFIG_VERSION})")
    unknown = sorted(set(data) - set(SCHEMA) - {"config_version"})
    if unknown:
        raise ConfigError(f"unknown config keys: {unknown}")
    values: dict[str, object] = {}
    for table, keys in SCHEMA.items():
        section = data.get(table, {})
        if not isinstance(section, dict):
            raise ConfigError(f"[{table}] is not a table")
        unknown = sorted(set(section) - set(keys))
        if unknown:
            raise ConfigError(f"unknown config keys in [{table}]: {unknown}")
        for key, (kind, required, bounds) in keys.items():
            if key not in section:
                if required:
                    raise ConfigError(f"{table}.{key} is missing")
                continue
            _check_value(f"{table}.{key}", section[key], kind, bounds)
            values[key] = section[key]
    data_dir = os.path.abspath(str(values.pop("data_dir")))
    backup_dir = os.path.abspath(str(values.pop("backup_dir", os.path.join(data_dir, "backups"))))
    return Config(data_dir=data_dir, backup_dir=backup_dir, **values)  # type: ignore[arg-type]


def load(path: str) -> Config:
    try:
        with open(path, "rb") as f:
            data = tomllib.load(f)
    except FileNotFoundError:
        raise ConfigError(f"no config file at {path}") from None
    except tomllib.TOMLDecodeError as e:
        raise ConfigError(f"the config file is not valid TOML: {e}") from None
    except OSError as e:
        raise ConfigError(f"the config file cannot be read: {type(e).__name__}") from None
    return parse(data)


def secret_keys_by_value() -> list[str]:
    """Schema keys that look like secrets but do not end in ``_file``. Must be empty (a test checks)."""
    return [f"{t}.{k}" for t, keys in SCHEMA.items() for k in keys
            if any(w in k for w in SECRET_WORDS) and not k.endswith("_file")]
