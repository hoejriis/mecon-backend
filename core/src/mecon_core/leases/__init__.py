"""Leases: the Backend-signed offline lease of the Reader API (``POST /leases``, ``GET /leases/keys``) and the public
keys that verify it (core/README.md, "Offline leases").

Its public interface is ``api``; its schema steps are in ``migrations``. Another module, or the framework, may import
``mecon_core.leases.api`` and nothing else here.
"""
