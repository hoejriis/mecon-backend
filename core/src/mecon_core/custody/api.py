"""The custody module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (custody records, wrapped copies, KEK generations, identity jobs, accepted exports and
  nonces, and the custody audit log).
- ``Custody``: this peer's custody (``service``): ``open_identity_job``, ``accept_export``, ``status``, ``record``,
  ``audit``, and the KEK's ``kek_init``, ``kek_state``, ``rotate_kek`` and ``destroy_kek``; ``Accepted``, ``Refused``,
  ``Status``, ``Rotation`` and ``CustodyRefused`` are what they answer or raise. ``KekDir`` is the KEK directory.
- ``routes``: the acceptance of an export and the status read, served when the app is given a ``Custody``.
- ``load``: a ``Custody`` from the config's ``[custody]``, ``[deployment]`` and ``[endpoints]`` (the instance key).
"""
from __future__ import annotations

from ..config import Config, ConfigError
from ..keyfile import read_seed_file
from ..migrations import ModuleSpec
from .export import CONTRACT, parse_export
from .http import routes
from . import identity_import, kek
from .kek import KekDir
from .migrations import STEPS
from .service import (EXPORT_REFUSALS, LIMITS, STATES, Accepted, Custody, CustodyRefused, Refused, Rotation, Status)

MODULE = ModuleSpec("custody", STEPS)


def load(cfg: Config) -> Custody | None:
    """This peer's custody when ``[custody]`` is configured, else None. ``ConfigError`` (naming the setting, never a
    key or a path) when the instance key file fails its custody checks."""
    if cfg.custody is None:
        return None
    assert cfg.endpoints is not None and cfg.deployment is not None  # config.parse requires both
    seed = read_seed_file(cfg.endpoints.instance_key_file, what="endpoints.instance_key_file")
    return Custody(deployment_id=cfg.deployment.deployment_id, instance_id=cfg.endpoints.instance_id,
                   instance_seed=seed, keks=KekDir(cfg.custody.kek_dir))


__all__ = ["MODULE", "Custody", "KekDir", "Accepted", "Refused", "Status", "Rotation", "CustodyRefused", "routes",
           "load", "kek", "identity_import", "CONTRACT", "parse_export", "EXPORT_REFUSALS", "LIMITS", "STATES", "ConfigError"]
