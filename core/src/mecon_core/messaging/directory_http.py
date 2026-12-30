"""The directory's routes: reader-core ``listIdentities``, ``listContacts`` and ``listChannels``
(contracts/reader-core/v1).

    POST /reader/identities/list   listIdentities   (capability ``messaging.read``)
    POST /reader/contacts/list     listContacts     (capability ``contacts.read``)
    POST /reader/channels/list     listChannels     (capability ``messaging.read``)

Each is declared through ``access.core_operation``.

``listIdentities`` is the whole list, never paged. An identity is the caller's own; its Companion is named only while the caller holds it. An agent token bound to a fleet reaches no identity outside that fleet, so it
gets only those a Companion of the fleet carries.

``can_send`` is true only when the identity may send, its Companion is the caller's and the caller's ``send`` area is
available. The chat extensions' members (``primary``, ``send_authorization``, ``paths``) are absent, as the Reader API
says for a Backend that does not serve them.

``listContacts`` pages the contacts of the fleets the caller is in and the peers of the caller's own conversations
(``directory``). Its cursor is signed for the list and the account, and is the position of the last contact shown, so
it never expires; one that is not this list's is 422 ``invalid``. ``label`` and ``revision`` are absent, as the Reader
API says for a Backend that does not serve the contact writes.

``listChannels`` is the whole list, never paged: the channels the caller's own devices carry, with the one-byte hash of
the key (null when the device did not report it) and never a key. ``can_share`` is absent for the same reason.
"""
from __future__ import annotations

from starlette.routing import Route

from .. import access
from . import directory
from .history_http import LIMIT_DEFAULT, READ_CAPABILITY, request
from .http import iso

IDENTITIES = "listIdentities"
CONTACTS = "listContacts"
CHANNELS = "listChannels"
CONTACTS_CAPABILITY = "contacts.read"


def identity_shape(i: directory.Identity, sending: bool) -> dict:
    return {"id": i.identity_id, "display_name": i.display_name,
            "public_key_prefix": i.public_key[:directory.PREFIX_LENGTH], "device_id": i.device_id,
            "can_send": i.may_send and i.device_id is not None and sending}


def contact_shape(c: directory.Contact) -> dict:
    return {"id": c.contact_id, "display_name": c.display_name,
            "public_key_prefix": c.public_key[:directory.PREFIX_LENGTH], "kind": c.kind,
            "last_heard_at": None if c.heard_at is None else iso(c.heard_at)}


def channel_shape(c: directory.Channel) -> dict:
    return {"id": c.channel_id, "name": c.name, "visibility": c.visibility, "hash": c.key_hash or None}


def routes(identity, cursors: access.Cursors) -> list[Route]:
    async def list_identities(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()
        in_fleet = allowed.token is not None and allowed.token.fleet_id is not None

        def read(c):
            s = access.scope(c, allowed)
            sending = access.area_available(c, allowed, "send")
            return [identity_shape(i, sending)
                    for i in directory.identities(c, allowed.account_id, s.sql, s.params, carried_only=in_fleet)]
        return 200, {"items": await identity.read(read), "next_cursor": None, "as_of": iso(now)}

    async def list_contacts(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        limit = body.get("limit", LIMIT_DEFAULT)
        try:
            after = int(cursors.decode(allowed, CONTACTS, body["cursor"])) if "cursor" in body else 0
        except access.InvalidCursor:
            return 422, access.INVALID_CURSOR
        ref = access.CallerRef(body["caller"]["user_id"], body["caller"]["session_ref"])
        now = identity.now()

        def read(c):
            fleets = access.scope(c, allowed)
            devices = access.scope(c, access.authorize(c, ref, READ_CAPABILITY, now=now))
            return directory.contacts_page(c, allowed.account_id, (fleets.sql, fleets.params),
                                           (devices.sql, devices.params), now, after, limit + 1)
        rows = await identity.read(read)
        shown = rows[:limit]
        nxt = cursors.encode(allowed, CONTACTS, str(shown[-1].seq)) if len(rows) > limit else None
        return 200, {"items": [contact_shape(c) for c in shown], "next_cursor": nxt, "as_of": iso(now)}

    async def list_channels(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        now = identity.now()

        def read(c):
            s = access.scope(c, allowed)
            return [channel_shape(x) for x in directory.channels(c, s.sql, s.params)]
        return 200, {"items": await identity.read(read), "next_cursor": None, "as_of": iso(now)}

    return [access.core_operation(identity, "/reader/identities/list", IDENTITIES, capability=READ_CAPABILITY,
                                  request=request((), paged=False), answer=list_identities),
            access.core_operation(identity, "/reader/contacts/list", CONTACTS, capability=CONTACTS_CAPABILITY,
                                  request=request((), paged=True), answer=list_contacts),
            access.core_operation(identity, "/reader/channels/list", CHANNELS, capability=READ_CAPABILITY,
                                  request=request((), paged=False), answer=list_channels)]
