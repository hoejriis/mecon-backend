"""Shared set-up for the Deployment authority tests (Issue #520): a data directory with a Deployment made by the real
``deployment create`` command, a manager key, and the config that names them. Every key is generated in the test's
temporary directory; nothing here is valid anywhere. The passphrase is a made-up test value."""
from __future__ import annotations

import json
from pathlib import Path

from helpers import write_toml
from mecon_core import cli
from mecon_core.config import load
from mecon_core.jobs import api as jobs_api

PASSPHRASE = "made-up test passphrase 1"
FAST_KDF = {"memory_cost_kib": 64, "iterations": 1, "lanes": 1}  # API-level tests only; the command uses the defaults


class World:
    """A data directory with a Deployment, its files and a config naming them."""

    def __init__(self, tmp_path: Path, monkeypatch, capsys, *, passphrase: str = PASSPHRASE) -> None:
        self.tmp = tmp_path
        self.keys = tmp_path / "keys"
        self.keys.mkdir(mode=0o700)
        self.root_file = self.keys / "root_key"
        self.recovery_file = tmp_path / "recovery.json"
        self.manager_file = self.keys / "manager_key"
        self.manager = jobs_api.generate_key_file(str(self.manager_file))
        self.data = tmp_path / "data"
        self.bare = write_toml(tmp_path / "bare.toml", str(self.data))
        asked = []
        monkeypatch.setattr("getpass.getpass", lambda prompt="": asked.append(prompt) or passphrase)
        capsys.readouterr()
        self.status = cli.main(["--config", self.bare, "deployment", "create", str(self.root_file),
                                str(self.recovery_file)])
        out = capsys.readouterr()
        self.out, self.err, self.asked = out.out, out.err, asked
        self.created = json.loads(self.out) if self.status == 0 else None

    @property
    def deployment_id(self) -> str:
        return self.created["deployment_id"]

    def config(self, *, revision: int = 1, manager_file: Path | None = None, root_file: Path | None = None,
               deployment_id: str | None = None) -> str:
        dep = deployment_id or self.deployment_id
        extra = (f'[signer]\nmanager_key_file = "{manager_file or self.manager_file}"\n'
                 f'deployment_id = "{dep[4:]}"\nauthority_revision = {revision}\n'
                 f'[deployment]\nroot_key_file = "{root_file or self.root_file}"\ndeployment_id = "{dep}"\n')
        return write_toml(self.tmp / "full.toml", str(self.data), extra=extra)

    def cfg(self, **kw):
        return load(self.config(**kw))

    def secret_files(self) -> list[Path]:
        """Every file of the data directory (the SQLite files, their WAL and shared memory) and of any backup."""
        return [p for p in self.tmp.rglob("*") if p.is_file() and p.parent != self.keys
                and p != self.recovery_file]
