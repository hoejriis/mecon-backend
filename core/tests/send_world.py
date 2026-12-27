"""Stand-ins for the two ports of a send (``messaging_api.SendPorts``): a directory held in memory and a packet port
that hands the text to the Companion as a ``message.send`` command. Nothing here builds a radio packet."""
from __future__ import annotations

from mecon_core.messaging import api as messaging_api


class Directory:
    """``identities``: id -> ``(account_id, device_id or None, can_send, sender_label)``; ``targets``:
    ``(account_id, kind, id)`` -> title. The radio numbers are those of the reader-core worlds."""

    def __init__(self) -> None:
        self.enabled = True
        self.identities: dict[str, tuple[str, str | None, bool, str]] = {}
        self.targets: dict[tuple[str, str, str], str] = {}
        self.native, self.framing, self.scope, self.separator = 100, 4, 2, 2

    def sending_enabled(self, conn) -> bool:
        return self.enabled

    def identity(self, conn, identity_id):
        row = self.identities.get(identity_id)
        return None if row is None else messaging_api.SenderIdentity(*row[:3])

    def target(self, conn, account_id, kind, target_id):
        title = self.targets.get((account_id, kind, target_id))
        return None if title is None else messaging_api.SendTarget(title)

    def budget(self, conn, identity_id, target_kind):
        label = len(self.identities[identity_id][3].encode()) + self.separator if target_kind == "channel" else 0
        return messaging_api.RadioBudget(self.native, self.framing, self.scope, label)


class Packets:
    def __init__(self) -> None:
        self.sends: list = []

    def command(self, conn, send) -> dict:
        self.sends.append(send)
        return {"op": "message.send", "args": {"kind": "channel" if send.target_kind == "channel" else "direct",
                                               "target": send.target_id, "text": send.text}}


def ports() -> messaging_api.SendPorts:
    return messaging_api.SendPorts(Directory(), Packets())
