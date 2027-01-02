"""The leases module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema step (the public keys that verify leases; no lease and no private key is stored).
- ``routes``: reader-core ``createLease`` and ``listLeaseKeys``, served while ``identity.leases`` holds a ``Leases``.
- ``load``: the ``Leases`` that ``[leases]`` configures: reads the signing key and records its public half.
- ``Directory``, ``LeaseIdentity``: the port to what a lease names besides devices. ``NoDirectory``, the default, names
  nothing and says that sending is off.
- ``keys``, ``revoke``: the operator commands' view of the keys and the revocation of one.
- ``generate_key_file``: a new signing key file, for ``mecon-core leases keygen``.
"""
from __future__ import annotations

from ..migrations import ModuleSpec
from .http import routes
from .issue import Directory, LeaseIdentity, Leases, NoDirectory
from .keys import generate_key_file, load
from .migrations import STEPS
from .store import keys, revoke

MODULE = ModuleSpec("leases", STEPS)

__all__ = ["MODULE", "routes", "load", "Leases", "Directory", "LeaseIdentity", "NoDirectory", "keys", "revoke",
           "generate_key_file"]
