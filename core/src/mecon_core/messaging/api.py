"""The messaging module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (the event log ``messaging_events``, the message history, the identities, the contacts and
  the channels).
- ``routes``: reader-core ``readEvents``, served from the log and filtered by the caller's scope when it is read.
- ``append``: one event in the caller's write transaction (another module's producer, such as a device's status).
- ``history_routes``: reader-core ``listConversations``, ``getConversation``, ``markConversationRead`` and
  ``listMessages``, scoped to the devices the caller holds now.
- ``record_message``: one message into the history, in the caller's write transaction (the way messages get in).
- ``record_observed``: one hearing of a decrypted message by one observer, merged by packet hash, with its events (what the
  observation intake calls).
- ``directory_routes``: reader-core ``listIdentities``, the caller's own identities, and ``listContacts``, the contacts
  of the caller's fleets, ``updateContact``, the caller's own label and favourite of one, and ``listChannels``, the channels the caller's devices carry.
- ``record_identity``: one identity of an account, in the caller's write transaction (the way identities get in).
- ``record_held_contacts`` and ``record_heard_contact``: the contacts a device holds, and one node a fleet's observers
  heard, in the caller's write transaction (the ways contacts get in).
- ``record_carried_channels``: the channels a device carries, in the caller's write transaction (never with a key).
- ``prune``: drop the rows older than the retention (7 days), never the newest one.
"""
from __future__ import annotations

from ..migrations import ModuleSpec
from .directory import record_carried_channels, record_heard_contact, record_held_contacts, record_identity
from .directory_http import routes as directory_routes
from .history import record_message, record_observed
from .history_http import routes as history_routes
from .http import routes
from .migrations import STEPS
from .store import RETENTION_S, append, prune

MODULE = ModuleSpec("messaging", STEPS)

__all__ = ["MODULE", "routes", "history_routes", "directory_routes", "append", "record_message", "record_observed", "record_identity",
           "record_held_contacts", "record_heard_contact", "record_carried_channels", "prune", "RETENTION_S"]
