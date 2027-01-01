"""The import of Companion identity secrets sealed to this core's import key (Issue #18).

The current Backend re-wraps each identity secret to a public key this core supplies, so its own wrapping key never
leaves it. ``new_import_key`` makes a one-off X25519 key pair, keeps the private half wrapped under the custody KEK
(``custody_import_keys``) and gives the public half only. ``import_identities`` opens every row of an import document
with it, and only if every row opens to the identity it lists does it store each secret as a custody record (the
ordinary ``Custody.hold``, so each is wrapped at rest under the KEK like any copy) in the caller's one transaction,
and destroy the import key. A key that is destroyed is refused for ever.

The document is ``{"kind": "identity_import", "deployment_id", "import_public_key", "rows": [...]}``; a row is
``{"identity_public_key", "device_id" (optional), "sealed": {"enc", "ciphertext"}}``, every key and sealed value in
unpadded base64url. The seal is the custody seal (``hpke``) with ``hpke.import_info``; the opened plaintext is the
64-byte expanded key of ``ic-plaintext`` and is checked with ``ic-key-matches``.

Nothing secret is returned or raised: a failing row is named by its index and a code only. Private channel keys are not
imported here.
"""
from __future__ import annotations

import hashlib
import sqlite3
from dataclasses import dataclass
from typing import TYPE_CHECKING

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

from . import hpke, kek as kekmod
from .export import DEPLOYMENT, ID, _bytes, _sealed_bytes, _text
from .keys import b64u, fingerprint, key_matches

if TYPE_CHECKING:
    from .service import Custody

KIND = "identity_import"
DOC_FIELDS = {"kind", "deployment_id", "import_public_key", "rows"}
ROW_FIELDS = {"identity_public_key", "device_id", "sealed"}
MAX_ROWS = 10000
# A synthesised assignment stamp for an imported record, kept clear of the devices module's own sequence.
LAMPORT_BASE = 1 << 40
ROW_CODES = ("malformed", "duplicate", "custody_exists", "open_failed", "key_mismatch")


@dataclass(frozen=True)
class RowRefusal:
    index: int
    code: str


@dataclass(frozen=True)
class Imported:
    identity_ids: tuple[str, ...]
    import_public_key: str


@dataclass(frozen=True)
class RowsRefused:
    """The batch failed: nothing was stored and the import key is still active."""
    rows: tuple[RowRefusal, ...]


def _aad_id(key_number: int) -> str:
    return f"import-key-{key_number}"


def new_import_key(custody: "Custody", conn: sqlite3.Connection, now: int) -> str:
    """A new import key pair; the public key as base64url. ``CustodyRefused('import_key_active')`` while one is
    active, ``custody_unavailable`` without a usable KEK. Runs in the caller's write transaction."""
    from .service import CustodyRefused
    if conn.execute("SELECT 1 FROM custody_import_keys WHERE state = 'active'").fetchone() is not None:
        raise CustodyRefused("import_key_active")
    current = custody._current(conn)
    if current is None:
        raise CustodyRefused("custody_unavailable")
    gen, key = current
    number = conn.execute("SELECT coalesce(max(key_number), 0) + 1 FROM custody_import_keys").fetchone()[0]
    private = X25519PrivateKey.generate()
    public = b64u(private.public_key().public_bytes_raw())
    nonce, wrapped = kekmod.wrap(key, gen, _aad_id(number), custody.instance_id, private.private_bytes_raw())
    conn.execute("INSERT INTO custody_import_keys (key_number, public_key, state, generation, nonce, wrapped, "
                 "created_at) VALUES (?, ?, 'active', ?, ?, ?, ?)", (number, public, gen, nonce, wrapped, now))
    return public


def destroy_import_key(conn: sqlite3.Connection, key_number: int, now: int) -> None:
    """The private half is removed from the row and the key is marked destroyed."""
    conn.execute("UPDATE custody_import_keys SET state = 'destroyed', generation = NULL, nonce = NULL, "
                 "wrapped = NULL, destroyed_at = ? WHERE key_number = ?", (now, key_number))


def destroy_active_import_key(conn: sqlite3.Connection, now: int) -> str:
    """The operator's destruction of the active key (the import does it itself); its public key. Refused
    ``no_import_key`` when none is active."""
    from .service import CustodyRefused
    row = conn.execute("SELECT key_number, public_key FROM custody_import_keys WHERE state = 'active'").fetchone()
    if row is None:
        raise CustodyRefused("no_import_key")
    destroy_import_key(conn, row[0], now)
    return row[1]


def rewrap_import_key(custody: "Custody", conn: sqlite3.Connection, old_key_cache: dict, new_gen: int,
                      new_key: bytes) -> None:
    """Part of a KEK rotation: the active import key's private half, re-wrapped under the new generation if it opens."""
    row = conn.execute("SELECT key_number, generation, nonce, wrapped FROM custody_import_keys "
                       "WHERE state = 'active'").fetchone()
    if row is None:
        return
    number, gen, nonce, wrapped = row
    if gen not in old_key_cache:
        old_key_cache[gen] = custody.keks.read(gen)
    if old_key_cache[gen] is None:
        return
    secret = kekmod.unwrap(old_key_cache[gen], gen, _aad_id(number), custody.instance_id, nonce, wrapped)
    if secret is None:
        return
    nonce, wrapped = kekmod.wrap(new_key, new_gen, _aad_id(number), custody.instance_id, secret)
    conn.execute("UPDATE custody_import_keys SET generation = ?, nonce = ?, wrapped = ? WHERE key_number = ?",
                 (new_gen, nonce, wrapped, number))


def _private(custody: "Custody", conn: sqlite3.Connection, number: int) -> bytes | None:
    gen, nonce, wrapped = conn.execute("SELECT generation, nonce, wrapped FROM custody_import_keys "
                                       "WHERE key_number = ?", (number,)).fetchone()
    key = custody.keks.read(gen)
    return None if key is None else kekmod.unwrap(key, gen, _aad_id(number), custody.instance_id, nonce, wrapped)


@dataclass(frozen=True)
class _Row:
    public: bytes
    public_text: str
    device_id: str | None
    enc: bytes
    ciphertext: bytes


def _parse_row(row: object) -> _Row | None:
    if not isinstance(row, dict) or not {"identity_public_key", "sealed"} <= set(row) or not set(row) <= ROW_FIELDS:
        return None
    sealed = row["sealed"]
    if not isinstance(sealed, dict) or set(sealed) != {"enc", "ciphertext"}:
        return None
    public, enc = _bytes(row["identity_public_key"], 32), _bytes(sealed["enc"], 32)
    ciphertext = _sealed_bytes(sealed["ciphertext"])
    device = row.get("device_id")
    if None in (public, enc, ciphertext) or (device is not None and not _text(device, ID)):
        return None
    return _Row(public, row["identity_public_key"], device, enc, ciphertext)  # type: ignore[arg-type]


def import_identities(custody: "Custody", conn: sqlite3.Connection, doc: object, now: int
                      ) -> Imported | RowsRefused:
    """Open every row, and store all or nothing. ``CustodyRefused`` for a refusal of the whole file: ``malformed``,
    ``foreign_deployment``, ``wrong_import_key`` (a key this core never made), ``import_key_destroyed`` (a replay),
    ``custody_unavailable`` and ``import_key_unreadable``. Runs in the caller's write transaction; a refusal or a
    ``RowsRefused`` has written nothing."""
    from .service import CustodyRefused
    if not (isinstance(doc, dict) and set(doc) == DOC_FIELDS and doc["kind"] == KIND and isinstance(doc["rows"], list)
            and 1 <= len(doc["rows"]) <= MAX_ROWS and _text(doc["deployment_id"], DEPLOYMENT)
            and _bytes(doc["import_public_key"], 32) is not None):
        raise CustodyRefused("malformed")
    if doc["deployment_id"] != custody.deployment_id:
        raise CustodyRefused("foreign_deployment")
    key = conn.execute("SELECT key_number, state FROM custody_import_keys WHERE public_key = ?",
                       (doc["import_public_key"],)).fetchone()
    if key is None:
        raise CustodyRefused("wrong_import_key")
    if key[1] != "active":
        raise CustodyRefused("import_key_destroyed")
    if custody._current(conn) is None:
        raise CustodyRefused("custody_unavailable")
    private = _private(custody, conn, key[0])
    if private is None:
        raise CustodyRefused("import_key_unreadable")
    opened: list[tuple[_Row, bytes]] = []
    failed: list[RowRefusal] = []
    seen: set[bytes] = set()
    for index, raw in enumerate(doc["rows"]):
        row = _parse_row(raw)
        if row is None:
            failed.append(RowRefusal(index, "malformed"))
            continue
        if row.public in seen:
            failed.append(RowRefusal(index, "duplicate"))
            continue
        seen.add(row.public)
        if conn.execute("SELECT 1 FROM custody_records WHERE identity_public_key = ?",
                        (row.public_text,)).fetchone() is not None:
            failed.append(RowRefusal(index, "custody_exists"))
            continue
        try:
            plain = hpke.open_x25519(private, row.enc, row.ciphertext,
                                     hpke.import_info(custody.deployment_id, row.public_text))
        except hpke.SealFailed:
            failed.append(RowRefusal(index, "open_failed"))
            continue
        if not key_matches(plain, row.public):
            failed.append(RowRefusal(index, "key_mismatch"))
            continue
        opened.append((row, plain))
    if failed:
        return RowsRefused(tuple(failed))
    ids = []
    for row, plain in opened:
        ids.append(_store(custody, conn, row, plain, now))
    destroy_import_key(conn, key[0], now)
    return Imported(tuple(ids), doc["import_public_key"])


def _store(custody: "Custody", conn: sqlite3.Connection, row: _Row, plain: bytes, now: int) -> str:
    """One custody record, pending and then held through ``Custody.hold`` (wrapped under the KEK, audited)."""
    import secrets
    n = conn.execute("SELECT count(*) FROM custody_records WHERE assignment_event_id GLOB 'import:*'").fetchone()[0] + 1
    device = row.device_id or "imported-" + hashlib.sha256(row.public).hexdigest()[:16]
    identity_id = f"idn_{secrets.token_hex(16)}"
    conn.execute("INSERT INTO custody_records (identity_id, device_id, user_id, assignment_event_id, "
                 "assignment_lamport, may_send, state, created_at, state_changed_at, instance_id) "
                 "VALUES (?, ?, 'imported', ?, ?, 1, 'pending', ?, ?, ?)",
                 (identity_id, device, f"import:{n}", LAMPORT_BASE + n, now, now, custody.instance_id))
    custody.hold(conn, identity_id, row.public_text, plain, None, now)
    return identity_id
