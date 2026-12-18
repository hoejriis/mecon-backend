"""Identity custody (contracts/identity-custody/v1): the Backend's delegated copy of a Companion's identity key, sealed
at rest under a key-encryption key, and the acceptance of the Companion's export.

Its public interface is ``api``; its schema steps are in ``migrations``. Another module may import
``mecon_core.custody.api`` and nothing else here.
"""
