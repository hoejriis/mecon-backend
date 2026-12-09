"""The app test endpoint: the Reader API facade in front of the stub cores over a synthetic world, with automatic
sign-in and an operator control socket. Synthetic data only; never a real user, device or key.

Run it with `python -m mecon_reader_backend.app_test` (see `__main__.py` and reader-backend/README.md,
"App test endpoint").
"""
from .endpoint import ConfigError, Endpoint, SignInRules, WORLD_FILE, load_world, run

__all__ = ["ConfigError", "Endpoint", "SignInRules", "WORLD_FILE", "load_world", "run"]
