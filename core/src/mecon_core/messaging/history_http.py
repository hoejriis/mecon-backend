"""The message history's routes: reader-core "Conversations" (contracts/reader-core/v1).

    POST /reader/conversations/list        listConversations      (capability ``messaging.read``)
    POST /reader/conversations/get         getConversation        (capability ``messaging.read``)
    POST /reader/conversations/mark-read   markConversationRead   (capability ``messaging.mark_read``)
    POST /reader/messages/list             listMessages           (capability ``messaging.read``)

Each is declared through ``access.core_operation``. The capability's scope (the devices the caller holds now) joins the
query of every read and of the mark (``history``). A conversation that is missing or not the caller's is the same 404.
A list cursor is signed for its list and the account; a message list's cursor also names its conversation. A cursor that
is not this list's is 422 ``invalid``, never the first page.
"""
from __future__ import annotations

from starlette.routing import Route

from .. import access
from . import history
from .http import iso

LIST = "listConversations"
GET = "getConversation"
MARK = "markConversationRead"
MESSAGES = "listMessages"
READ_CAPABILITY = "messaging.read"
MARK_CAPABILITY = "messaging.mark_read"
LIMIT_DEFAULT = 50
ID_MAX = 128
INVALID_UP_TO = {"code": "validation_failed", "retryable": False}


def request(required: tuple[str, ...], paged: bool):
    """The request schema: ``caller``, the ``required`` ids (1 to 128 characters) and, for a paged list, an optional
    ``cursor`` (1 to 512 characters) and ``limit`` (1 to 200); nothing else."""
    def check(b: object) -> dict:
        optional = {"cursor", "limit"} if paged else set()
        if not isinstance(b, dict) or not {"caller", *required} <= set(b) <= {"caller", *required, *optional}:
            raise access.Malformed()
        for name in required:
            if not isinstance(b[name], str) or not 1 <= len(b[name]) <= ID_MAX:
                raise access.Malformed()
        if "cursor" in b and (not isinstance(b["cursor"], str) or not 1 <= len(b["cursor"]) <= access.CURSOR_MAX):
            raise access.Malformed()
        if "limit" in b and (isinstance(b["limit"], bool) or not isinstance(b["limit"], int)
                             or not 1 <= b["limit"] <= 200):
            raise access.Malformed()
        return b
    return check


def conversation_shape(conn, account_id: str, c: history.Conversation) -> dict:
    count, capped = history.unread(conn, c.conversation_id, account_id)
    out = {"id": c.conversation_id, "identity_id": c.identity_id,
           "target": {"kind": c.target_kind, "id": c.target_id}, "title": c.title, "unread_count": count,
           "last_activity_at": iso(c.last_activity_at)}
    if capped:
        out["unread_count_capped"] = True
    return out


def message_shape(c: history.Conversation, m: history.Message) -> dict:
    out = {"message_id": m.message_id, "conversation_id": c.conversation_id,
           "identity_id": None if c.target_kind == "channel" else c.identity_id, "direction": m.direction,
           "sender_label": m.sender_label, "source_path": m.source_path, "observed_at": iso(m.observed_at),
           "content": {"kind": "text", "text": m.text}, "attempt_id": m.attempt_id}
    if m.packet_hash is not None:
        out["packet_hash"] = m.packet_hash
        if m.transmitted:
            out["heard"] = {"count": m.heard_count,
                            "first_heard_at": None if m.first_heard_at is None else iso(m.first_heard_at)}
    return out


def routes(identity, cursors: access.Cursors) -> list[Route]:
    def visible(c, allowed: access.Allowed, conversation_id: str) -> history.Conversation | None:
        s = access.scope(c, allowed)
        return history.conversation(c, allowed.account_id, s.sql, s.params, conversation_id)

    async def list_conversations(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        limit = body.get("limit", LIMIT_DEFAULT)
        try:
            after = None
            if "cursor" in body:
                at, seq = cursors.decode(allowed, LIST, body["cursor"]).split(":")
                after = (int(at), int(seq))
        except access.InvalidCursor:
            return 422, access.INVALID_CURSOR
        now = identity.now()

        def read(c):
            s = access.scope(c, allowed)
            rows = history.conversations_page(c, allowed.account_id, s.sql, s.params, after, limit + 1)
            return rows, [conversation_shape(c, allowed.account_id, r) for r in rows[:limit]]
        rows, items = await identity.read(read)
        nxt = None
        if len(rows) > limit:
            last = rows[limit - 1]
            nxt = cursors.encode(allowed, LIST, f"{last.last_activity_at}:{last.last_seq}")
        return 200, {"items": items, "next_cursor": nxt, "as_of": iso(now)}

    async def get_conversation(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        def read(c):
            found = visible(c, allowed, body["conversation_id"])
            return None if found is None else conversation_shape(c, allowed.account_id, found)
        out = await identity.read(read)
        return (404, access.NOT_FOUND) if out is None else (200, out)

    async def mark_conversation_read(allowed: access.Allowed, body: dict) -> tuple[int, dict | None]:
        def write(c):
            # Visibility and the mark in one transaction: a device taken away in between moves no mark.
            found = visible(c, allowed, body["conversation_id"])
            if found is None:
                return 404, access.NOT_FOUND
            if not history.mark_read(c, allowed.account_id, found.conversation_id, body["up_to"]):
                return 422, INVALID_UP_TO
            return 204, None
        return await identity.write(write)

    async def list_messages(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        limit = body.get("limit", LIMIT_DEFAULT)
        now = identity.now()

        def read(c):
            found = visible(c, allowed, body["conversation_id"])
            if found is None:
                return 404, access.NOT_FOUND
            name = f"{MESSAGES}:{found.conversation_id}"
            try:
                before = int(cursors.decode(allowed, name, body["cursor"])) if "cursor" in body else None
            except access.InvalidCursor:
                return 422, access.INVALID_CURSOR
            rows = history.messages_page(c, found.conversation_id, before, limit + 1)
            shown = rows[:limit]
            nxt = cursors.encode(allowed, name, str(shown[-1].seq)) if len(rows) > limit else None
            return 200, {"items": [message_shape(found, m) for m in shown], "next_cursor": nxt, "as_of": iso(now)}
        return await identity.read(read)

    op = access.core_operation
    return [
        op(identity, "/reader/conversations/list", LIST, capability=READ_CAPABILITY,
           request=request((), paged=True), answer=list_conversations),
        op(identity, "/reader/conversations/get", GET, capability=READ_CAPABILITY,
           request=request(("conversation_id",), paged=False), answer=get_conversation),
        op(identity, "/reader/conversations/mark-read", MARK, capability=MARK_CAPABILITY,
           request=request(("conversation_id", "up_to"), paged=False), answer=mark_conversation_read),
        op(identity, "/reader/messages/list", MESSAGES, capability=READ_CAPABILITY,
           request=request(("conversation_id",), paged=True), answer=list_messages),
    ]
