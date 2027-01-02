"""The devices module's schema steps, in order (``mecon_core.migrations``).

Step 1: fleets, fleet roles (owner or member), device records, assignments and their audit log, and two views, the
module's public SQL. It depends on the identity step (accounts) and the messaging step (the event log). The rules
live in the schema, so no code path can skip them:

- One live assignment per device and at most five per account: two partial unique indexes. An assignment takes the
  lowest free slot (1 to 5) of its account in its own ``INSERT``; with five live ones the slot is NULL and the
  ``NOT NULL`` constraint refuses the row.
- A ``BEFORE INSERT`` trigger names the reason an assignment is refused (``not_found``, ``device_revoked``,
  ``unsupported``, ``user_not_in_fleet``, ``device_assigned``, ``assignment_limit``); the indexes stay the guarantee.
- An assignment is history: it cannot be deleted; only its three end columns change, and only once.
- Every assignment start and end writes its audit entry (``devices_audit``), an ``authorization_changed`` event for
  its account (``messaging_events``) and raises the device's ``revision``, by trigger, in the same statement.
- A fleet keeps at least one owner (``last_owner``); a role row whose account holds a live assignment of a device of
  that fleet cannot be removed (``member_assigned``). A role change or removal writes ``authorization_changed``.
- When an account becomes ``disabled``, every live assignment of it ends, by the system (``account_disabled``).

Step 2: a device's presence (contracts/broker/v1, "Presence"), the last live status the Backend received for it, one
row per device: ``online``, who sent it (``device``, the firmware's own status, republished every 300 s; or
``connector``, a Connector's, sent on connect and change only), the broker it came on and the Backend's receipt time.
A retained copy handed over on a (re)subscribe is never written here: it is not a live sighting. The staleness rule
is read, not stored (``store.PRESENCE_STALE_S``).

Step 3: enrolment (contracts/device-management/v1, "Enrolment and the first Companion").
- ``devices_identities``: what an enrolled device proved, one row per device, written once at the confirmation: its
  own id on the broker topics (``device_uid``, 32 lowercase hex), its Ed25519 node key (64 lowercase hex), and the
  binding proof (the nonce it signed and its signature). Each id and each key is unique across the Deployment (one
  device id, one enrolled key: the firmware's authority contract, section 3.5), and none of them changes afterwards.
- ``devices_enrolments``: one row per enrolment, with its job: who opened it (``created_by``) and for whom
  (``enrolee_id``), its nonce, its state and its job's, its times, and, once bound, the device it was bound to. A
  bound enrolment holds its id and its key uniquely too (two partial unique indexes), so two binds cannot claim one
  device at once. An enrolment that left ``open`` never goes back, and a ``bound`` one ends only as ``completed`` or
  ``failed`` (``enrolment_state``): a nonce is spent by the one bind that uses it.
- ``devices_audit`` gains ``enrolment_id`` and ``job_id``.
- ``devices_broker_logins``: one row per enrolled device whose broker login the core created or repaired (its login
  and a state: ``created``; ``removal_pending`` once the device is revoked or removed and its login is to be
  deleted from the broker; ``removed`` when it is gone). A device with no ``created`` row has no login on record: the
  broker administration sweep counts it, and ``broker ensure-client`` repairs it.

Step 5: a Fleet Owner's removal of a device (contracts/device-management/v1, "Lifecycle").
- ``devices_devices.removed_at``: when the device was removed from its fleet, or NULL. A removed device is in no fleet
  and in no answer: the principals view and every read of the module leave it out, so no principal reaches it. Its
  row (and with it its identity, so that its node key is never enrolled again, and its assignment history) stays;
  ``fleet_id`` then names the fleet it left, which nothing reads. A removed device's credentials are revoked at the
  same time (``lifecycle`` is ``revoked``, or ``lost`` when it was reported lost).
  The down step drops the column, so a removed device is then shown in the fleet it left, still ``revoked`` or
  ``lost``: its credentials do not come back.
- ``devices_audit.preview_id``: the preview a Fleet Owner confirmed, on the entry of a removal, a revocation or a report
  of loss.

Step 6: device assignment offers (contracts/device-management/v1, ``dm-offer``).
- ``devices_offers``: one row per offer of a device to an account, ``aoff-<seq>``: who offered it, its state and its
  times. A device has at most one ``pending`` row (a partial unique index). What an offer names and its expiry never
  change, a closed offer never changes at all, and none is deleted, so an id is never used again. A pending offer whose
  time is up reads as expired whatever its row says (``offers.state_at``).
- ``devices_audit`` gains ``offer_id`` and ``replaced_by_offer_id`` (the newer offer that withdrew this one).

Step 7: a move of a device to another fleet (contracts/device-management/v1, ``dm-move``).
- ``devices_audit.from_fleet_id``: the fleet a moved device left, on the entry of a move and on no other (a trigger
  refuses any other); ``fleet_id`` is the one it joined.

Step 8: an offer to an email address (contracts/device-management/v1, ``dm-offer-address``).
- ``devices_offers`` is rebuilt: an offer names exactly one of ``account_id`` and ``address`` (the normalised address), and
  the address never changes either. The step down keeps the offers made to an account; it cannot keep one made to an
  address, which the older schema has no place for.

Step 9: ``devices_authority``, one row per device whose Deployment record the Backend has read: its ``state`` and, for a
provisioned device, the Deployment, the authority epoch and the authority revision it said it holds, and when
(``seen_at``). Written from the read-back of its enrolment and from its answers to ``deployment.get`` and
``deployment.authority_update``. No row: never read.

Step 10: the answer of the account a device is offered to (contracts/reader-core/v1, "Device assignment offers").
- ``devices_offer_answers``: the first answer under each caller's ``Idempotency-Key``, returned again to the same request.
  An offer has at most one. A refusal writes no row, so its key may be used again.
- An index of the offers by the account they are made to.
"""
from __future__ import annotations

from ..migrations import Step


def _hex(column: str, n: int) -> str:
    """A CHECK that ``column`` is exactly ``n`` lowercase hex digits."""
    return f"(length({column}) = {n} AND NOT {column} GLOB '*[^0-9a-f]*')"


# The parts of ``devices_offers`` that step 6 makes and step 8's rebuild of the table makes again, word for word.
_OFFERS_INDEXES = """CREATE INDEX devices_offers_device ON devices_offers (device_id, seq);
CREATE UNIQUE INDEX devices_offers_one_pending ON devices_offers (device_id) WHERE state = 'pending';
"""
_OFFERS_FIXED = """CREATE TRIGGER devices_offers_fixed BEFORE UPDATE OF seq, device_id, account_id, offered_by, created_at, expires_at
    ON devices_offers
BEGIN
    SELECT RAISE(ABORT, 'offer_fixed');
END;
"""
_OFFERS_FINAL = """CREATE TRIGGER devices_offers_closed BEFORE UPDATE ON devices_offers WHEN OLD.state != 'pending'
BEGIN
    SELECT RAISE(ABORT, 'offer_closed');
END;
CREATE TRIGGER devices_offers_no_delete BEFORE DELETE ON devices_offers
BEGIN
    SELECT RAISE(ABORT, 'offer_history');
END;
"""


def _offers_table(name: str, target: str, one: str = "") -> str:
    """``devices_offers`` as a table called ``name``, with the columns that say whom an offer is made to."""
    return f"""CREATE TABLE {name} (
    seq          INTEGER PRIMARY KEY,
    device_id    TEXT    NOT NULL REFERENCES devices_devices (device_id),
{target}
    offered_by   TEXT    NOT NULL REFERENCES identity_accounts (account_id),
    state        TEXT    NOT NULL DEFAULT 'pending'
                 CHECK (state IN ('pending', 'accepted', 'declined', 'withdrawn', 'expired')),
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL CHECK (expires_at - created_at BETWEEN 300 AND 604800),
    answered_at  INTEGER,
    withdrawn_at INTEGER,
{one}    CHECK ((state IN ('accepted', 'declined')) = (answered_at IS NOT NULL)),
    CHECK ((state = 'withdrawn') = (withdrawn_at IS NOT NULL))
);
"""


_OFFERS_BY_ACCOUNT = "    account_id   TEXT    NOT NULL REFERENCES identity_accounts (account_id),"
_OFFERS_BY_EITHER = """    account_id   TEXT    REFERENCES identity_accounts (account_id),
    address      TEXT    CHECK (length(address) BETWEEN 3 AND 254),"""
_OFFERS_ONE_TARGET = "    CHECK ((account_id IS NULL) != (address IS NULL)),\n"
_OFFERS_COPIED = "seq, device_id, account_id, offered_by, state, created_at, expires_at, answered_at, withdrawn_at"


STEPS: tuple[Step, ...] = (
    Step(
        1,
        up="""
CREATE TABLE devices_fleets (
    fleet_id   TEXT    PRIMARY KEY,
    name       TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE devices_fleet_roles (
    fleet_id   TEXT    NOT NULL REFERENCES devices_fleets (fleet_id),
    account_id TEXT    NOT NULL REFERENCES identity_accounts (account_id),
    role       TEXT    NOT NULL CHECK (role IN ('owner', 'member')),
    granted_at INTEGER NOT NULL,
    PRIMARY KEY (fleet_id, account_id)
) WITHOUT ROWID;
CREATE INDEX devices_fleet_roles_account ON devices_fleet_roles (account_id, role);
CREATE TABLE devices_devices (
    device_id  TEXT    PRIMARY KEY,
    fleet_id   TEXT    NOT NULL REFERENCES devices_fleets (fleet_id),
    role       TEXT    NOT NULL CHECK (role IN ('companion', 'repeater', 'room_server', 'unknown')),
    label      TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 64),
    lifecycle  TEXT    NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active', 'revoked', 'lost')),
    revision   INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX devices_devices_fleet ON devices_devices (fleet_id, device_id);
CREATE TABLE devices_assignments (
    assignment_id TEXT    PRIMARY KEY,
    device_id     TEXT    NOT NULL REFERENCES devices_devices (device_id),
    account_id    TEXT    NOT NULL REFERENCES identity_accounts (account_id),
    slot          INTEGER NOT NULL CHECK (slot BETWEEN 1 AND 5),
    started_at    INTEGER NOT NULL,
    started_by    TEXT    NOT NULL,
    ended_at      INTEGER,
    ended_by      TEXT,
    end_reason    TEXT    CHECK (end_reason IN ('unassigned', 'account_disabled')),
    CHECK ((ended_at IS NULL) = (end_reason IS NULL) AND (ended_at IS NULL) = (ended_by IS NULL))
);
CREATE UNIQUE INDEX devices_assignments_one_per_device ON devices_assignments (device_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX devices_assignments_five_per_account ON devices_assignments (account_id, slot) WHERE ended_at IS NULL;
CREATE TABLE devices_audit (
    seq           INTEGER PRIMARY KEY,
    at            INTEGER NOT NULL,
    actor         TEXT    NOT NULL,
    action        TEXT    NOT NULL,
    fleet_id      TEXT,
    device_id     TEXT,
    account_id    TEXT,
    assignment_id TEXT
);
CREATE INDEX devices_audit_fleet ON devices_audit (fleet_id, seq);
CREATE INDEX devices_audit_device ON devices_audit (device_id, seq);
CREATE TRIGGER devices_assignments_preconditions BEFORE INSERT ON devices_assignments
BEGIN
    SELECT RAISE(ABORT, 'assignment_history') WHERE NEW.ended_at IS NOT NULL OR NEW.ended_by IS NOT NULL
        OR NEW.end_reason IS NOT NULL;
    SELECT RAISE(ABORT, 'not_found')
        WHERE NOT EXISTS (SELECT 1 FROM devices_devices WHERE device_id = NEW.device_id);
    SELECT RAISE(ABORT, 'device_revoked')
        WHERE (SELECT lifecycle FROM devices_devices WHERE device_id = NEW.device_id) IS NOT 'active';
    SELECT RAISE(ABORT, 'unsupported')
        WHERE (SELECT role FROM devices_devices WHERE device_id = NEW.device_id) IS NOT 'companion';
    SELECT RAISE(ABORT, 'user_not_in_fleet')
        WHERE NOT EXISTS (SELECT 1 FROM devices_fleet_roles r JOIN devices_devices d ON d.fleet_id = r.fleet_id
                           WHERE d.device_id = NEW.device_id AND r.account_id = NEW.account_id)
           OR NOT EXISTS (SELECT 1 FROM identity_accounts
                           WHERE account_id = NEW.account_id AND state IN ('invited', 'active'));
    SELECT RAISE(ABORT, 'device_assigned')
        WHERE EXISTS (SELECT 1 FROM devices_assignments WHERE device_id = NEW.device_id AND ended_at IS NULL);
    SELECT RAISE(ABORT, 'assignment_limit')
        WHERE NEW.slot IS NULL
           OR (SELECT count(*) FROM devices_assignments WHERE account_id = NEW.account_id AND ended_at IS NULL) >= 5;
END;
CREATE TRIGGER devices_assignments_no_delete BEFORE DELETE ON devices_assignments
BEGIN
    SELECT RAISE(ABORT, 'assignment_history');
END;
CREATE TRIGGER devices_assignments_ended_is_history BEFORE UPDATE ON devices_assignments
WHEN OLD.ended_at IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'assignment_history');
END;
CREATE TRIGGER devices_assignments_fixed_columns BEFORE UPDATE ON devices_assignments
WHEN NEW.assignment_id IS NOT OLD.assignment_id OR NEW.device_id IS NOT OLD.device_id
  OR NEW.account_id IS NOT OLD.account_id OR NEW.slot IS NOT OLD.slot
  OR NEW.started_at IS NOT OLD.started_at OR NEW.started_by IS NOT OLD.started_by
BEGIN
    SELECT RAISE(ABORT, 'assignment_history');
END;
CREATE TRIGGER devices_assignments_audit_start AFTER INSERT ON devices_assignments
BEGIN
    INSERT INTO devices_audit (at, actor, action, fleet_id, device_id, account_id, assignment_id)
        VALUES (NEW.started_at, NEW.started_by, 'device_assigned',
                (SELECT fleet_id FROM devices_devices WHERE device_id = NEW.device_id),
                NEW.device_id, NEW.account_id, NEW.assignment_id);
END;
CREATE TRIGGER devices_assignments_audit_end AFTER UPDATE OF ended_at ON devices_assignments
WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL
BEGIN
    INSERT INTO devices_audit (at, actor, action, fleet_id, device_id, account_id, assignment_id)
        VALUES (NEW.ended_at, NEW.ended_by, 'device_unassigned',
                (SELECT fleet_id FROM devices_devices WHERE device_id = NEW.device_id),
                NEW.device_id, NEW.account_id, NEW.assignment_id);
END;
CREATE TRIGGER devices_assignments_notify_start AFTER INSERT ON devices_assignments
BEGIN
    INSERT INTO messaging_events (kind, resource_id, audience_kind, audience_id, occurred_at)
        VALUES ('authorization_changed', NULL, 'account', NEW.account_id, NEW.started_at);
END;
CREATE TRIGGER devices_assignments_notify_end AFTER UPDATE OF ended_at ON devices_assignments
WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL
BEGIN
    INSERT INTO messaging_events (kind, resource_id, audience_kind, audience_id, occurred_at)
        VALUES ('authorization_changed', NULL, 'account', NEW.account_id, NEW.ended_at);
END;
CREATE TRIGGER devices_assignments_revision_start AFTER INSERT ON devices_assignments
BEGIN
    UPDATE devices_devices SET revision = revision + 1, updated_at = max(updated_at, NEW.started_at)
        WHERE device_id = NEW.device_id;
END;
CREATE TRIGGER devices_assignments_revision_end AFTER UPDATE OF ended_at ON devices_assignments
WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL
BEGIN
    UPDATE devices_devices SET revision = revision + 1, updated_at = max(updated_at, NEW.ended_at)
        WHERE device_id = NEW.device_id;
END;
CREATE TRIGGER devices_fleet_roles_last_owner_delete BEFORE DELETE ON devices_fleet_roles
WHEN OLD.role = 'owner' AND NOT EXISTS (SELECT 1 FROM devices_fleet_roles
                                         WHERE fleet_id = OLD.fleet_id AND role = 'owner'
                                           AND account_id != OLD.account_id)
BEGIN
    SELECT RAISE(ABORT, 'last_owner');
END;
CREATE TRIGGER devices_fleet_roles_last_owner_update BEFORE UPDATE OF role ON devices_fleet_roles
WHEN OLD.role = 'owner' AND NEW.role IS NOT 'owner'
 AND NOT EXISTS (SELECT 1 FROM devices_fleet_roles
                  WHERE fleet_id = OLD.fleet_id AND role = 'owner' AND account_id != OLD.account_id)
BEGIN
    SELECT RAISE(ABORT, 'last_owner');
END;
CREATE TRIGGER devices_fleet_roles_fixed_keys BEFORE UPDATE OF fleet_id, account_id ON devices_fleet_roles
WHEN NEW.fleet_id IS NOT OLD.fleet_id OR NEW.account_id IS NOT OLD.account_id
BEGIN
    SELECT RAISE(ABORT, 'role_fixed');
END;
CREATE TRIGGER devices_fleet_roles_member_assigned BEFORE DELETE ON devices_fleet_roles
WHEN EXISTS (SELECT 1 FROM devices_assignments a JOIN devices_devices d ON d.device_id = a.device_id
              WHERE a.account_id = OLD.account_id AND a.ended_at IS NULL AND d.fleet_id = OLD.fleet_id)
BEGIN
    SELECT RAISE(ABORT, 'member_assigned');
END;
CREATE TRIGGER devices_fleet_roles_notify_change AFTER UPDATE OF role ON devices_fleet_roles
WHEN OLD.role IS NOT NEW.role
BEGIN
    INSERT INTO messaging_events (kind, resource_id, audience_kind, audience_id, occurred_at)
        VALUES ('authorization_changed', NULL, 'account', NEW.account_id, NEW.granted_at);
END;
CREATE TRIGGER devices_fleet_roles_notify_remove AFTER DELETE ON devices_fleet_roles
BEGIN
    INSERT INTO messaging_events (kind, resource_id, audience_kind, audience_id, occurred_at)
        VALUES ('authorization_changed', NULL, 'account', OLD.account_id, CAST(strftime('%s', 'now') AS INTEGER));
END;
CREATE TRIGGER devices_unassign_disabled AFTER UPDATE OF state ON identity_accounts
WHEN NEW.state = 'disabled' AND OLD.state IS NOT 'disabled'
BEGIN
    UPDATE devices_assignments SET ended_at = NEW.updated_at, ended_by = 'system', end_reason = 'account_disabled'
        WHERE account_id = NEW.account_id AND ended_at IS NULL;
END;
CREATE VIEW devices_v_principals AS
    SELECT a.account_id, a.device_id, d.fleet_id, 'assigned_user' AS principal
      FROM devices_assignments a JOIN devices_devices d ON d.device_id = a.device_id
      JOIN identity_accounts acc ON acc.account_id = a.account_id
     WHERE a.ended_at IS NULL AND acc.state = 'active'
    UNION ALL
    SELECT r.account_id, d.device_id, d.fleet_id, 'fleet_' || r.role
      FROM devices_fleet_roles r JOIN devices_devices d ON d.fleet_id = r.fleet_id
      JOIN identity_accounts acc ON acc.account_id = r.account_id
     WHERE acc.state = 'active';
CREATE VIEW devices_v_fleet_principals AS
    SELECT r.account_id, r.fleet_id, 'fleet_' || r.role AS principal
      FROM devices_fleet_roles r JOIN identity_accounts acc ON acc.account_id = r.account_id
     WHERE acc.state = 'active';
""",
        down="""
DROP VIEW devices_v_fleet_principals;
DROP VIEW devices_v_principals;
DROP TRIGGER devices_unassign_disabled;
DROP TRIGGER devices_fleet_roles_notify_remove;
DROP TRIGGER devices_fleet_roles_notify_change;
DROP TRIGGER devices_fleet_roles_member_assigned;
DROP TRIGGER devices_fleet_roles_fixed_keys;
DROP TRIGGER devices_fleet_roles_last_owner_update;
DROP TRIGGER devices_fleet_roles_last_owner_delete;
DROP TRIGGER devices_assignments_revision_end;
DROP TRIGGER devices_assignments_revision_start;
DROP TRIGGER devices_assignments_notify_end;
DROP TRIGGER devices_assignments_notify_start;
DROP TRIGGER devices_assignments_audit_end;
DROP TRIGGER devices_assignments_audit_start;
DROP TRIGGER devices_assignments_fixed_columns;
DROP TRIGGER devices_assignments_ended_is_history;
DROP TRIGGER devices_assignments_no_delete;
DROP TRIGGER devices_assignments_preconditions;
DROP INDEX devices_audit_device;
DROP INDEX devices_audit_fleet;
DROP TABLE devices_audit;
DROP INDEX devices_assignments_five_per_account;
DROP INDEX devices_assignments_one_per_device;
DROP TABLE devices_assignments;
DROP INDEX devices_devices_fleet;
DROP TABLE devices_devices;
DROP INDEX devices_fleet_roles_account;
DROP TABLE devices_fleet_roles;
DROP TABLE devices_fleets;
""",
    ),
    Step(
        2,
        up="""
CREATE TABLE devices_presence (
    device_id TEXT    PRIMARY KEY REFERENCES devices_devices (device_id),
    online    INTEGER NOT NULL CHECK (online IN (0, 1)),
    source    TEXT    NOT NULL CHECK (source IN ('device', 'connector')),
    broker    TEXT    NOT NULL CHECK (length(broker) BETWEEN 1 AND 64),
    live_at   INTEGER NOT NULL
) WITHOUT ROWID;
""",
        down="""
DROP TABLE devices_presence;
""",
    ),
    Step(
        3,
        up=f"""
CREATE TABLE devices_identities (
    device_id     TEXT    PRIMARY KEY REFERENCES devices_devices (device_id),
    device_uid    TEXT    NOT NULL UNIQUE CHECK ({_hex("device_uid", 32)}),
    node_key      TEXT    NOT NULL UNIQUE CHECK ({_hex("node_key", 64)}),
    binding_nonce TEXT    NOT NULL CHECK ({_hex("binding_nonce", 32)}),
    binding_sig   TEXT    NOT NULL CHECK (length(binding_sig) = 88),
    enrolment_id  TEXT    NOT NULL UNIQUE,
    usig_boot     INTEGER NOT NULL CHECK (usig_boot >= 0),
    usig_seq      INTEGER NOT NULL CHECK (usig_seq >= 0),
    enrolled_at   INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TRIGGER devices_identities_fixed BEFORE UPDATE OF device_id, device_uid, node_key, binding_nonce, binding_sig,
    enrolment_id ON devices_identities
BEGIN
    SELECT RAISE(ABORT, 'identity_fixed');
END;
CREATE TABLE devices_enrolments (
    seq                     INTEGER PRIMARY KEY,
    enrolment_id            TEXT    NOT NULL UNIQUE,
    job_id                  TEXT    NOT NULL UNIQUE,
    fleet_id                TEXT    NOT NULL REFERENCES devices_fleets (fleet_id),
    role                    TEXT    NOT NULL CHECK (role IN ('companion', 'repeater')),
    enrolee_id              TEXT    NOT NULL REFERENCES identity_accounts (account_id),
    created_by              TEXT    NOT NULL REFERENCES identity_accounts (account_id),
    idem_key                TEXT    NOT NULL CHECK (length(idem_key) BETWEEN 1 AND 128),
    request                 TEXT    NOT NULL,
    nonce                   TEXT    NOT NULL UNIQUE CHECK ({_hex("nonce", 32)}),
    state                   TEXT    NOT NULL DEFAULT 'open'
                            CHECK (state IN ('open', 'bound', 'completed', 'failed', 'cancelled', 'expired')),
    job_state               TEXT    NOT NULL DEFAULT 'accepted' CHECK (job_state IN ('accepted', 'dispatched',
                            'succeeded', 'failed', 'refused', 'cancelled', 'expired', 'unknown')),
    job_reason              TEXT,
    job_ended_at            INTEGER,
    device_status           TEXT,
    created_audit           INTEGER NOT NULL,
    created_at              INTEGER NOT NULL,
    updated_at              INTEGER NOT NULL,
    expires_at              INTEGER NOT NULL,
    device_id               TEXT,
    device_uid              TEXT    CHECK (device_uid IS NULL OR {_hex("device_uid", 32)}),
    node_key                TEXT    CHECK (node_key IS NULL OR {_hex("node_key", 64)}),
    binding_sig             TEXT,
    hello                   TEXT,
    bound_with              TEXT,
    bound_audit             INTEGER,
    dispatched_at           INTEGER,
    provisioning_expires_at INTEGER,
    refusal                 TEXT,
    UNIQUE (created_by, idem_key),
    CHECK ((state = 'open') = (device_id IS NULL)
           OR state IN ('failed', 'cancelled', 'expired')),
    CHECK ((device_id IS NULL) = (node_key IS NULL) AND (device_id IS NULL) = (device_uid IS NULL)
           AND (device_id IS NULL) = (binding_sig IS NULL))
);
CREATE INDEX devices_enrolments_fleet ON devices_enrolments (fleet_id, seq);
CREATE UNIQUE INDEX devices_enrolments_bound_key ON devices_enrolments (node_key) WHERE state = 'bound';
CREATE UNIQUE INDEX devices_enrolments_bound_uid ON devices_enrolments (device_uid) WHERE state = 'bound';
CREATE TRIGGER devices_enrolments_spent BEFORE UPDATE OF state ON devices_enrolments
WHEN OLD.state != 'open' AND NOT (OLD.state = 'bound' AND NEW.state IN ('completed', 'failed'))
BEGIN
    SELECT RAISE(ABORT, 'enrolment_state');
END;
CREATE TRIGGER devices_enrolments_fixed BEFORE UPDATE OF enrolment_id, job_id, fleet_id, role, enrolee_id, created_by,
    idem_key, request, nonce ON devices_enrolments
BEGIN
    SELECT RAISE(ABORT, 'enrolment_fixed');
END;
ALTER TABLE devices_audit ADD COLUMN enrolment_id TEXT;
ALTER TABLE devices_audit ADD COLUMN job_id TEXT;
""",
        down="""
ALTER TABLE devices_audit DROP COLUMN job_id;
ALTER TABLE devices_audit DROP COLUMN enrolment_id;
DROP TRIGGER devices_enrolments_fixed;
DROP TRIGGER devices_enrolments_spent;
DROP INDEX devices_enrolments_bound_uid;
DROP INDEX devices_enrolments_bound_key;
DROP INDEX devices_enrolments_fleet;
DROP TABLE devices_enrolments;
DROP TRIGGER devices_identities_fixed;
DROP TABLE devices_identities;
""",
    ),
    Step(
        4,
        up="""
CREATE TABLE devices_broker_logins (
    device_id  TEXT    PRIMARY KEY REFERENCES devices_devices (device_id),
    login      TEXT    NOT NULL,
    state      TEXT    NOT NULL CHECK (state IN ('created', 'removal_pending', 'removed')),
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
""",
        down="""
DROP TABLE devices_broker_logins;
""",
    ),
    Step(
        5,
        up="""
ALTER TABLE devices_devices ADD COLUMN removed_at INTEGER;
ALTER TABLE devices_audit ADD COLUMN preview_id TEXT;
DROP VIEW devices_v_principals;
CREATE VIEW devices_v_principals AS
    SELECT a.account_id, a.device_id, d.fleet_id, 'assigned_user' AS principal
      FROM devices_assignments a JOIN devices_devices d ON d.device_id = a.device_id
      JOIN identity_accounts acc ON acc.account_id = a.account_id
     WHERE a.ended_at IS NULL AND acc.state = 'active' AND d.removed_at IS NULL
    UNION ALL
    SELECT r.account_id, d.device_id, d.fleet_id, 'fleet_' || r.role
      FROM devices_fleet_roles r JOIN devices_devices d ON d.fleet_id = r.fleet_id
      JOIN identity_accounts acc ON acc.account_id = r.account_id
     WHERE acc.state = 'active' AND d.removed_at IS NULL;
""",
        down="""
DROP VIEW devices_v_principals;
CREATE VIEW devices_v_principals AS
    SELECT a.account_id, a.device_id, d.fleet_id, 'assigned_user' AS principal
      FROM devices_assignments a JOIN devices_devices d ON d.device_id = a.device_id
      JOIN identity_accounts acc ON acc.account_id = a.account_id
     WHERE a.ended_at IS NULL AND acc.state = 'active'
    UNION ALL
    SELECT r.account_id, d.device_id, d.fleet_id, 'fleet_' || r.role
      FROM devices_fleet_roles r JOIN devices_devices d ON d.fleet_id = r.fleet_id
      JOIN identity_accounts acc ON acc.account_id = r.account_id
     WHERE acc.state = 'active';
ALTER TABLE devices_audit DROP COLUMN preview_id;
ALTER TABLE devices_devices DROP COLUMN removed_at;
""",
    ),
    Step(
        6,
        up="""
""" + _offers_table("devices_offers", _OFFERS_BY_ACCOUNT) + _OFFERS_INDEXES + _OFFERS_FIXED + _OFFERS_FINAL + """ALTER TABLE devices_audit ADD COLUMN offer_id TEXT;
ALTER TABLE devices_audit ADD COLUMN replaced_by_offer_id TEXT;
""",
        down="""
ALTER TABLE devices_audit DROP COLUMN replaced_by_offer_id;
ALTER TABLE devices_audit DROP COLUMN offer_id;
DROP TRIGGER devices_offers_no_delete;
DROP TRIGGER devices_offers_closed;
DROP TRIGGER devices_offers_fixed;
DROP INDEX devices_offers_one_pending;
DROP INDEX devices_offers_device;
DROP TABLE devices_offers;
""",
    ),
    Step(
        7,
        up="""
ALTER TABLE devices_audit ADD COLUMN from_fleet_id TEXT;
CREATE TRIGGER devices_audit_move_names_both BEFORE INSERT ON devices_audit
WHEN (NEW.action = 'device_moved') != (NEW.from_fleet_id IS NOT NULL)
BEGIN
    SELECT RAISE(ABORT, 'audit_move');
END;
""",
        down="""
DROP TRIGGER devices_audit_move_names_both;
ALTER TABLE devices_audit DROP COLUMN from_fleet_id;
""",
    ),
    Step(
        8,
        up=_offers_table("devices_offers_new", _OFFERS_BY_EITHER, _OFFERS_ONE_TARGET) + f"""
INSERT INTO devices_offers_new ({_OFFERS_COPIED}) SELECT {_OFFERS_COPIED} FROM devices_offers;
DROP TABLE devices_offers;
ALTER TABLE devices_offers_new RENAME TO devices_offers;
""" + _OFFERS_INDEXES + _OFFERS_FIXED.replace("account_id,", "account_id, address,") + _OFFERS_FINAL,
        down=_offers_table("devices_offers_old", _OFFERS_BY_ACCOUNT) + f"""
INSERT INTO devices_offers_old ({_OFFERS_COPIED}) SELECT {_OFFERS_COPIED} FROM devices_offers
    WHERE account_id IS NOT NULL;
DROP TABLE devices_offers;
ALTER TABLE devices_offers_old RENAME TO devices_offers;
""" + _OFFERS_INDEXES + _OFFERS_FIXED + _OFFERS_FINAL,
    ),
    Step(
        9,
        up=f"""
CREATE TABLE devices_authority (
    device_id          TEXT    PRIMARY KEY REFERENCES devices_devices (device_id),
    state              TEXT    NOT NULL CHECK (state IN ('provisioned', 'none', 'corrupt')),
    deployment_id      TEXT    CHECK (deployment_id IS NULL OR {_hex('deployment_id', 32)}),
    authority_epoch    INTEGER CHECK (authority_epoch BETWEEN 1 AND 4294967295),
    authority_revision INTEGER CHECK (authority_revision BETWEEN 1 AND 4294967295),
    seen_at            INTEGER NOT NULL,
    CHECK ((state = 'provisioned') = (deployment_id IS NOT NULL)
       AND (state = 'provisioned') = (authority_epoch IS NOT NULL)
       AND (state = 'provisioned') = (authority_revision IS NOT NULL))
) WITHOUT ROWID;
""",
        down="""
DROP TABLE devices_authority;
""",
    ),
    Step(
        10,
        up="""
CREATE TABLE devices_offer_answers (
    account_id  TEXT    NOT NULL REFERENCES identity_accounts (account_id),
    idem_key    TEXT    NOT NULL,
    operation   TEXT    NOT NULL CHECK (operation IN ('accept', 'decline')),
    offer_seq   INTEGER NOT NULL UNIQUE REFERENCES devices_offers (seq),
    body        TEXT    NOT NULL,
    answered_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, idem_key)
) WITHOUT ROWID;
CREATE TRIGGER devices_offer_answer_is_fixed BEFORE UPDATE ON devices_offer_answers
BEGIN
    SELECT RAISE(ABORT, 'answer_fixed');
END;
CREATE INDEX devices_offers_account ON devices_offers (account_id, seq);
""",
        down="""
DROP INDEX devices_offers_account;
DROP TRIGGER devices_offer_answer_is_fixed;
DROP TABLE devices_offer_answers;
""",
    ),
)
