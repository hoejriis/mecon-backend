"""The directory's route: reader-core ``listIdentities`` (contracts/reader-core/v1).

    POST /reader/identities/list   listIdentities   (capability ``messaging.read``)

Declared through ``access.core_operation``. The whole list, never paged. An identity is the caller's own; its Companion is
named only while the caller holds it. An agent token bound to a fleet reaches no identity outside that fleet, so it
gets only those a Companion of the fleet carries.

``can_send`` is true only when the identity may send, its Companion is the caller's and the caller's ``send`` area is
available. The chat extensions' members (``primary``, ``send_authorization``, ``paths``) are absent, as the Reader API
says for a Backend that does not serve them.
"""
from __future__ import annotations

from starlette.routing import Route

from .. import access
from . import directory
from .history_http import READ_CAPABILITY, request
from .http import iso

IDENTITIES = "listIdentities"


def identity_shape(i: directory.Identity, sending: bool) -> dict:
    return {"id": i.identity_id, "display_name": i.display_name,
            "public_key_prefix": i.public_key[:directory.PREFIX_LENGTH], "device_id": i.device_id,
            "can_send": i.may_send and i.device_id is not None and sending}


def routes(identity) -> list[Route]:
    async def list_identities(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        in_fleet = allowed.token is not None and allowed.token.fleet_id is not None

        def read(c):
            s = access.scope(c, allowed)
            sending = access.area_available(c, allowed, "send")
            return [identity_shape(i, sending)
                    for i in directory.identities(c, allowed.account_id, s.sql, s.params, carried_only=in_fleet)]
        return 200, {"items": await identity.read(read), "next_cursor": None, "as_of": iso(now)}

    return [access.core_operation(identity, "/reader/identities/list", IDENTITIES, capability=READ_CAPABILITY,
                                  request=request((), paged=False), answer=list_identities)]
