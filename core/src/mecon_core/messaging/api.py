"""The messaging module's public interface: the only part of it another module, or the framework, may import.

- ``MODULE``: its schema steps (the event log ``messaging_events``, the message history and the identities).
- ``routes``: reader-core ``readEvents``, served from the log and filtered by the caller's scope when it is read.
- ``append``: one event in the caller's write transaction (another module's producer, such as a device's status).
- ``history_routes``: reader-core ``listConversations``, ``getConversation``, ``markConversationRead`` and
  ``listMessages``, scoped to the devices the caller holds now.
- ``record_message``: one message into the history, in the caller's write transaction (the way messages get in).
- ``directory_routes``: reader-core ``listIdentities``, the caller's own identities.
- ``record_identity``: one identity of an account, in the caller's write transaction (the way identities get in).
- ``send_routes``: reader-core ``createSendAttempt`` and ``getSendAttempt``, served with the two ports of
  ``SendPorts`` (``SendDirectory``, ``SendPacketPort``).
- ``record_send_status``: move a send attempt along its state machine, in the caller's write transaction.
- ``prune``: drop the rows older than the retention (7 days), never the newest one.
"""
from __future__ import annotations

from ..migrations import ModuleSpec
from .directory import record_identity
from .directory_http import routes as directory_routes
from .history import record_message
from .history_http import routes as history_routes
from .http import routes
from .migrations import STEPS
from .send_http import routes as send_routes
from .send_ports import (OutgoingSend, RadioBudget, SenderIdentity, SendDirectory, SendPacketPort, SendPorts,
                         SendTarget)
from .sends import record_status as record_send_status
from .store import RETENTION_S, append, prune

MODULE = ModuleSpec("messaging", STEPS)

__all__ = ["MODULE", "routes", "history_routes", "directory_routes", "append", "record_message", "record_identity", "prune",
           "RETENTION_S", "send_routes", "record_send_status", "SendPorts", "SendDirectory", "SendPacketPort",
           "SenderIdentity", "SendTarget", "RadioBudget", "OutgoingSend"]
