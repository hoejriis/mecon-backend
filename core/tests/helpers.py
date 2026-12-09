"""Shared test helpers: made-up configs in temp directories, and a free local port."""
from __future__ import annotations

import os
import socket
import sqlite3

from mecon_core.config import Config


def make_cfg(tmp_path, **kw) -> Config:
    data = str(tmp_path / "data")
    return Config(data_dir=data, backup_dir=kw.pop("backup_dir", os.path.join(data, "backups")), **kw)


def write_toml(path, data_dir: str, *, port: int = 8080, extra: str = "") -> str:
    path.write_text(f'config_version = 1\n[storage]\ndata_dir = "{data_dir}"\n{extra}\n[http]\nport = {port}\n')
    return str(path)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def schema(path: str) -> list[tuple]:
    conn = sqlite3.connect(path)
    try:
        return conn.execute("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").fetchall()
    finally:
        conn.close()


def raw(path: str) -> sqlite3.Connection:
    """A plain connection that bypasses the core's settings, to set up a broken database."""
    return sqlite3.connect(path, isolation_level=None)
