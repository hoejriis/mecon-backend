"""The public observation sources: storage and rules (contracts/admin-api/v1, ``listSources``, ``createSource`` and the
``source.pause`` and ``source.resume`` actions; cases in ``contracts/admin-api/v1/cases/sources.json``). Internal to
the module; the routes and the Instance Admin check come with the module's routes.

Every function takes a connection. A function that writes runs inside the caller's write transaction, so a refusal
raised here leaves nothing behind. Times are UNIX seconds.
"""
from __future__ import annotations

import hashlib
import json
import sqlite3

from ..operations import api as operations_api

NAME_MAX = 64
CONTACT_MAX = 128
KEY_MAX = 64  # the admin-api IdempotencyKey parameter
STALE_AFTER_S = 3600  # an active source is stale only after more than this without a sighting
ERRORS = {"bad_request": 400, "invalid_value": 422, "already_exists": 409, "idempotency_conflict": 409,
          "invalid_state": 409, "not_found": 404, "preview_required": 409, "action_not_applicable": 422}
_COLUMNS = "source_id, name, contact, state, last_seen_at, marker_kept_until"


class Refusal(Exception):
    """An operation the contract refuses; ``code`` is the contract's code and ``status`` its HTTP status."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code
        self.status = ERRORS[code]


def health(state: str, last_seen_at: int | None, now: int) -> str:
    """``inactive`` for a paused or retired source, ``unknown`` for one never seen, ``stale`` after more than
    STALE_AFTER_S seconds without a sighting, else ``ok``: stated, never guessed."""
    if state != "active":
        return "inactive"
    if last_seen_at is None:
        return "unknown"
    return "stale" if now - last_seen_at > STALE_AFTER_S else "ok"


def _view(row: tuple, now: int) -> dict:
    source_id, name, contact, state, last_seen_at, marker_kept_until = row
    view = {"id": source_id, "name": name, "state": state, "health": health(state, last_seen_at, now),
            "last_seen_at": last_seen_at}
    if contact is not None:
        view["contact"] = contact
    if state == "retired":
        view["marker_kept_until"] = marker_kept_until
    return view


def list_sources(conn: sqlite3.Connection, now: int) -> dict:
    """``SourceList``: every source the table holds, in registration order."""
    rows = conn.execute(f"SELECT {_COLUMNS} FROM observations_sources ORDER BY seq").fetchall()
    return {"sources": [_view(r, now) for r in rows]}


def check_create(body: object) -> dict:
    """``CreateSourceRequest``: a name of 1 to 64 characters, an optional contact of at most 128 and an optional
    ``contact_opt_in``; nothing else."""
    if not isinstance(body, dict) or not set(body) <= {"name", "contact", "contact_opt_in"}:
        raise Refusal("invalid_value")
    name = body.get("name")
    if not isinstance(name, str) or not 1 <= len(name) <= NAME_MAX:
        raise Refusal("invalid_value")
    contact = body.get("contact")
    if contact is not None and not (isinstance(contact, str) and 1 <= len(contact) <= CONTACT_MAX):
        raise Refusal("invalid_value")
    opt_in = body.get("contact_opt_in", False)
    if not isinstance(opt_in, bool):
        raise Refusal("invalid_value")
    return {"name": name, "contact": contact if opt_in else None}


def request_hash(body: object) -> str:
    """The sha256 of the request body in canonical JSON: a replayed key must carry the same request."""
    return hashlib.sha256(json.dumps(body, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def create(conn: sqlite3.Connection, actor_id: str, key: object, body: object, now: int, new_id) -> dict:
    """Registers a source and returns its ``SourceView``. ``key`` is the ``Idempotency-Key``: missing or empty is
    ``bad_request``; the same key from the same actor with the same body returns the first answer as it was sent (stored with the key), with another body
    ``idempotency_conflict``. A name any source holds, a retired one included, is ``already_exists``. A contact is kept
    only with ``contact_opt_in: true`` and is otherwise dropped, not refused. ``new_id()`` gives the new source's id."""
    if not isinstance(key, str) or not 1 <= len(key) <= KEY_MAX:
        raise Refusal("bad_request")
    digest = request_hash(body)
    seen = conn.execute("SELECT request_hash, answer FROM observations_source_keys WHERE actor_id = ? AND key = ?",
                        (actor_id, key)).fetchone()
    if seen is not None:
        if seen[0] != digest:
            raise Refusal("idempotency_conflict")
        return json.loads(seen[1])  # the first answer as it was sent, whatever the source has become since
    b = check_create(body)
    if conn.execute("SELECT 1 FROM observations_sources WHERE name = ?", (b["name"],)).fetchone():
        raise Refusal("already_exists")
    source_id = new_id()
    conn.execute("INSERT INTO observations_sources (source_id, name, contact, state, created_at) "
                 "VALUES (?, ?, ?, 'active', ?)", (source_id, b["name"], b["contact"], now))
    row = conn.execute(f"SELECT {_COLUMNS} FROM observations_sources WHERE source_id = ?", (source_id,)).fetchone()
    answer = _view(row, now)
    audit(conn, now, actor_id, "source_created", source_id)
    operations_api.admin_change(conn)  # a creation is a change of the Admin API state (ad-stale)
    conn.execute("INSERT INTO observations_source_keys (actor_id, key, request_hash, source_id, answer, created_at) "
                 "VALUES (?, ?, ?, ?, ?, ?)", (actor_id, key, digest, source_id,
                                               json.dumps(answer, sort_keys=True, separators=(",", ":")), now))
    return answer


_MOVES = {"source.pause": ("active", "paused"), "source.resume": ("paused", "active")}


def move(conn: sqlite3.Connection, action: str, source_id: str) -> str:
    """Pauses or resumes a source, only from the state that allows it: ``not_found`` for an unknown source,
    ``invalid_state`` otherwise (a retired source included). Returns the new state."""
    frm, to = _MOVES[action]
    row = conn.execute("SELECT state FROM observations_sources WHERE source_id = ?", (source_id,)).fetchone()
    if row is None:
        raise Refusal("not_found")
    if row[0] != frm:
        raise Refusal("invalid_state")
    conn.execute("UPDATE observations_sources SET state = ? WHERE source_id = ? AND state = ?", (to, source_id, frm))
    return to


def offered(conn: sqlite3.Connection) -> list[str]:
    """The ids of the sources the capture side may use: the active ones. A paused or retired source is not offered."""
    return [r[0] for r in conn.execute("SELECT source_id FROM observations_sources WHERE state = 'active' ORDER BY seq")]


def audit(conn: sqlite3.Connection, now: int, actor_id: str, action: str, source_id: str) -> str:
    """One audit entry, in the caller's write transaction: the action, its subject and who did it, never a value.
    Returns its id, ``aud-<n>``."""
    cur = conn.execute("INSERT INTO observations_audit (at, actor_id, action, scope, subject_id) "
                       "VALUES (?, ?, ?, 'source', ?)", (now, actor_id, action, source_id))
    return f"aud-{cur.lastrowid}"


def audit_entries(conn: sqlite3.Connection) -> list[dict]:
    """Every audit entry, oldest first (the admin-api ``readAudit`` route comes with the module's audit slice)."""
    return [{"id": f"aud-{seq}", "at": at, "actor_id": actor, "action": action, "scope": scope, "subject_id": subject}
            for seq, at, actor, action, scope, subject in conn.execute(
                "SELECT seq, at, actor_id, action, scope, subject_id FROM observations_audit ORDER BY seq")]


_AUDITED = {"source.pause": "source_paused", "source.resume": "source_resumed"}


def run_action(conn: sqlite3.Connection, actor_id: str, key: object, body: object, now: int) -> dict:
    """``runAction`` on a source (``ActionResult``), in the caller's write transaction. In order: the
    ``Idempotency-Key`` (``bad_request``), a replay (the first answer with ``replayed: true``, nothing done again; the
    same key with another action or target is ``idempotency_conflict``), the request (``invalid_value``), the action
    (``source.retire`` is destructive, so ``preview_required``; one that is not a source's is ``action_not_applicable``),
    then the move (``not_found``, ``invalid_state``). Done: the move, its audit entry, a new action id and the Admin API
    state's revision, all in one transaction."""
    if not isinstance(key, str) or not 1 <= len(key) <= KEY_MAX:
        raise Refusal("bad_request")
    digest = request_hash(body)
    seen = conn.execute("SELECT request_hash, answer FROM observations_action_keys WHERE actor_id = ? AND key = ?",
                        (actor_id, key)).fetchone()
    if seen is not None:
        if seen[0] != digest:
            raise Refusal("idempotency_conflict")
        return dict(json.loads(seen[1]), replayed=True)
    if not isinstance(body, dict) or set(body) != {"action", "target_id"} \
            or not all(isinstance(body[k], str) and body[k] for k in body):
        raise Refusal("invalid_value")
    action, target = body["action"], body["target_id"]
    if action == "source.retire":
        raise Refusal("preview_required")
    if action not in _MOVES:
        raise Refusal("action_not_applicable")
    move(conn, action, target)
    answer = {"action": action, "action_id": operations_api.new_action_id(conn), "target_id": target,
              "result": "applied", "audit_id": audit(conn, now, actor_id, _AUDITED[action], target),
              "admin_rev": operations_api.admin_change(conn), "replayed": False}
    conn.execute("INSERT INTO observations_action_keys (actor_id, key, request_hash, answer, created_at) "
                 "VALUES (?, ?, ?, ?, ?)", (actor_id, key, digest, json.dumps(answer, sort_keys=True), now))
    return answer

