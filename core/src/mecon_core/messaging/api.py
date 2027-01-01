"""The messaging module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (the event log ``messaging_events``, and the message history).
- ``routes``: reader-core ``readEvents``, served from the log and filtered by the caller's scope when it is read.
- ``append``: one event in the caller's write transaction (another module's producer, such as a device's status).
- ``history_routes``: reader-core ``listConversations``, ``getConversation``, ``markConversationRead`` and
  ``listMessages``, scoped to the devices the caller holds now.
- ``record_message``: one message into the history, in the caller's write transaction (the way messages get in).
- ``prune``: drop the rows older than the retention (7 days), never the newest one.
"""
from __future__ import annotations

from ..migrations import ModuleSpec
from .history import record_message
from .history_http import routes as history_routes
from .http import routes
from .migrations import STEPS
from .store import RETENTION_S, append, prune

MODULE = ModuleSpec("messaging", STEPS)

__all__ = ["MODULE", "routes", "history_routes", "append", "record_message", "prune", "RETENTION_S"]
