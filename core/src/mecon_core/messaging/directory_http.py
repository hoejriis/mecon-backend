"""The directory's routes: reader-core ``listIdentities``, ``listContacts``, ``updateContact`` and
``listChannels`` (contracts/reader-core/v1).

    POST /reader/identities/list   listIdentities   (capability ``messaging.read``)
    POST /reader/contacts/list     listContacts     (capability ``contacts.read``)
    POST /reader/contacts/update   updateContact    (capability ``contacts.annotate``)
    POST /reader/channels/list     listChannels     (capability ``messaging.read``)

Each is declared through ``access.core_operation``.

``listIdentities`` is the whole list, never paged. An identity is the caller's own; its Companion is named only while the caller holds it. An agent token bound to a fleet reaches no identity outside that fleet, so it
gets only those a Companion of the fleet carries.

``can_send`` is true only when the identity may send, its Companion is the caller's and the caller's ``send`` area is
available. The chat extensions' members (``primary``, ``send_authorization``, ``paths``) are absent, as the Reader API
says for a Backend that does not serve them.

``listContacts`` pages the contacts of the fleets the caller is in and the peers of the caller's own conversations
(``directory``). Its cursor is signed for the list and the account, and is the position of the last contact shown, so
it never expires; one that is not this list's is 422 ``invalid``. ``label``,
``favourite`` and ``revision`` are the caller's own, and absent while the core does not serve the contact and channel
writes (``Identity.contact_channel_writes``), as the Reader API says.

``updateContact`` sets the caller's own label and favourite of a contact the caller sees by the same rule; it is 404
while the writes are not served, as for a contact the caller does not see. Nothing goes to a device.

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
UPDATE = "updateContact"
ANNOTATE_CAPABILITY = "contacts.annotate"
LABEL_MAX = 64  # characters by the schema, and UTF-8 bytes by the Reader API
INVALID = {"code": "invalid", "retryable": False}
REVISION_CONFLICT = {"code": "revision_conflict", "retryable": False}
CONTACTS_CAPABILITY = "contacts.read"


def identity_shape(i: directory.Identity, sending: bool) -> dict:
    return {"id": i.identity_id, "display_name": i.display_name,
            "public_key_prefix": i.public_key[:directory.PREFIX_LENGTH], "device_id": i.device_id,
            "can_send": i.may_send and i.device_id is not None and sending}


_update_envelope = request(("contact_id",), paged=False)


def update_request(b: object) -> dict:
    """``UpdateContactRequest``: the envelope and a ``ContactUpdate`` that names a label or a favourite."""
    if not isinstance(b, dict) or not isinstance(change := b.get("request"), dict):
        raise access.Malformed()
    _update_envelope({k: v for k, v in b.items() if k != "request"})
    label, revision = change.get("label"), change.get("expected_revision", 0)
    if (not set(change) <= {"label", "favourite", "expected_revision"} or not {"label", "favourite"} & set(change)
            or not (label is None or isinstance(label, str) and 1 <= len(label) <= LABEL_MAX)
            or not isinstance(change.get("favourite", False), bool)
            or isinstance(revision, bool) or not isinstance(revision, int) or revision < 0):
        raise access.Malformed()
    return b


def label_ok(label: str | None) -> bool:
    try:
        return label is None or bool(label.strip()) and len(label.encode()) <= LABEL_MAX
    except UnicodeEncodeError:  # half of a surrogate pair is no text
        return False


def contact_shape(c: directory.Contact, writes: bool) -> dict:
    own = {"label": c.label, "favourite": c.favourite, "revision": c.revision} if writes else {}
    return {"id": c.contact_id, "display_name": c.display_name,
            "public_key_prefix": c.public_key[:directory.PREFIX_LENGTH], "kind": c.kind,
            "last_heard_at": None if c.heard_at is None else iso(c.heard_at), **own}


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

    def visible(c, allowed: access.Allowed, body: dict, now: int, after: int, n: int,
                contact_id: str | None = None) -> list[directory.Contact]:
        """The one rule of which contacts the caller sees, for the list and for the write alike."""
        ref = access.CallerRef(body["caller"]["user_id"], body["caller"]["session_ref"])
        fleets = access.scope(c, allowed)
        devices = access.scope(c, access.authorize(c, ref, READ_CAPABILITY, now=now))
        return directory.contacts_page(c, allowed.account_id, (fleets.sql, fleets.params),
                                       (devices.sql, devices.params), now, after, n, contact_id)

    async def update_contact(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        if not identity.contact_channel_writes:
            return 404, access.NOT_FOUND
        change = dict(body["request"])
        if not label_ok(change.get("label")):
            return 422, INVALID
        if change.get("label") is not None:
            change["label"] = change["label"].strip()
        now = identity.now()

        def write(c):
            # Visibility, the revision and the change in one transaction.
            found = visible(c, allowed, body, now, 0, 1, body["contact_id"])
            if not found:
                return 404, access.NOT_FOUND
            try:
                return 200, contact_shape(directory.annotate(c, allowed.account_id, found[0], change), True)
            except directory.RevisionConflict:
                return 409, REVISION_CONFLICT
        return await identity.write(write)

    async def list_contacts(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        limit = body.get("limit", LIMIT_DEFAULT)
        try:
            after = int(cursors.decode(allowed, CONTACTS, body["cursor"])) if "cursor" in body else 0
        except access.InvalidCursor:
            return 422, access.INVALID_CURSOR
        now = identity.now()
        rows = await identity.read(lambda c: visible(c, allowed, body, now, after, limit + 1))
        shown = rows[:limit]
        nxt = cursors.encode(allowed, CONTACTS, str(shown[-1].seq)) if len(rows) > limit else None
        return 200, {"items": [contact_shape(c, identity.contact_channel_writes) for c in shown], "next_cursor": nxt, "as_of": iso(now)}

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
            access.core_operation(identity, "/reader/contacts/update", UPDATE, capability=ANNOTATE_CAPABILITY,
                                  request=update_request, answer=update_contact),
            access.core_operation(identity, "/reader/channels/list", CHANNELS, capability=READ_CAPABILITY,
                                  request=request((), paged=False), answer=list_channels)]
