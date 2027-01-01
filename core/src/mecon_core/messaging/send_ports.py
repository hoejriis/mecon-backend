"""What a send needs that this core does not hold, as two narrow ports. Internal to the module; ``api`` exports them.

The core has no directory of identities, contacts or channels, no radio profile and no operator's send switch yet, and
it builds no radio packet. ``create_app`` serves the send routes only when it is given both ports (``SendPorts``).
Every method is called inside the write transaction of the send, on its connection.
"""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from typing import Protocol


@dataclass(frozen=True)
class SenderIdentity:
    """An identity as the directory knows it: whose it is (``account_id``), the Companion that carries it
    (``device_id``, None when none does) and whether it may send. The core decides what the caller may do with it."""
    account_id: str
    device_id: str | None
    can_send: bool


@dataclass(frozen=True)
class SendTarget:
    title: str


@dataclass(frozen=True)
class RadioBudget:
    """The bytes of one native packet and what it spends before the text (reader-core ``SendBudget``)."""
    native_payload_bytes: int
    framing_bytes: int
    scope_bytes: int
    sender_label_bytes: int

    @property
    def max_bytes(self) -> int:
        return self.native_payload_bytes - self.framing_bytes - self.scope_bytes - self.sender_label_bytes


@dataclass(frozen=True)
class OutgoingSend:
    """An accepted attempt as the packet port sees it. No key material."""
    attempt_id: str
    device_id: str
    identity_id: str
    target_kind: str
    target_id: str
    text: str


class SendDirectory(Protocol):
    def sending_enabled(self, conn: sqlite3.Connection) -> bool:
        """The operator's Reader sending switch."""
        ...

    def identity(self, conn: sqlite3.Connection, identity_id: str) -> SenderIdentity | None:
        """The identity, or None when there is none."""
        ...

    def target(self, conn: sqlite3.Connection, account_id: str, kind: str, target_id: str) -> SendTarget | None:
        """The contact or channel if the account can address it, else None."""
        ...

    def budget(self, conn: sqlite3.Connection, identity_id: str, target_kind: str) -> RadioBudget:
        """The budget of a send as the identity to a target of this kind, in the default scope."""
        ...


class SendPacketPort(Protocol):
    def command(self, conn: sqlite3.Connection, send: OutgoingSend) -> dict:
        """The device command (``{"op", "args"}``, the job catalogue's) that transmits this send. It is stored in the
        job, so it must never hold secret key material."""
        ...


@dataclass(frozen=True)
class SendPorts:
    directory: SendDirectory
    packets: SendPacketPort
