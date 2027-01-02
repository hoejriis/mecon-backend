"""The federation module's schema steps, in order (``mecon_core.migrations``).

Step 1: the Deployment this peer is the authority of (Issue #520; contracts/join-recovery/v1, draft.2), all public:

- ``federation_deployment``: one row, the Deployment id (``dep_`` and 32 lowercase hex digits) and the genesis public
  key it is the hash of, written once by ``mecon-core deployment create`` and never changed or removed.
- ``federation_roots``: the root public key of each epoch, the first at epoch 1; a row is never changed or removed.
- ``federation_authority_sets``: every authority set the root signed, by epoch and revision, with its exact text (a
  BLOB, so a re-read gives the same bytes) and its signature. A row is never changed or removed: the firmware refuses
  a different text at a revision it holds, so a revision is signed once.

Step 2: revocation and rotation (join-recovery draft.2: ``jr-authset-revoked-limit``, ``jr-dak-rotate``,
``jr-dak-window``), all public:

- ``federation_revoked``: the revocation register, every manager ever revoked, kept whole and in the order of
  revocation (``position``): its id, its public key, when, and the set revision that revoked it. A set carries the
  newest 16; a key in the register is never admitted again. A row is never changed or removed.
- ``federation_root_links`` (step 4): the same rotation as the endpoint catalogue's chain link, signed by the old root in
  the transaction that replaces it, because nobody can sign it later. A rotation made before step 4 has none.
- ``federation_root_chain``: one rotation statement per rotation, by the epoch it leads to: the old and the new root
  public keys (the statement text does not carry the old one), the exact statement text and the old root's signature.
  A row is never changed or removed.

Step 3: a Deployment taken over from another peer (Issue #17), all public:

- ``federation_deployment_given``: at most one row, written in the transaction that imports a Deployment, saying that
  its id was given by the old peer (a random 16 bytes, pinned by every device at its first provisioning) and is not
  the hash of the genesis public key, which here is the epoch 1 root. A Deployment this core created has no such row
  and keeps the hash rule. A row is never changed or removed.

No private key is stored here: the root's seed is in its key file, and the genesis seed only in the recovery file.
"""
from __future__ import annotations

from ..migrations import Step

_HEX64 = "length({c}) = 64 AND {c} NOT GLOB '*[^0-9a-f]*'"

STEPS: tuple[Step, ...] = (
    Step(
        1,
        up=f"""
CREATE TABLE federation_deployment (
    singleton          INTEGER PRIMARY KEY CHECK (singleton = 1),
    deployment_id      TEXT    NOT NULL CHECK (length(deployment_id) = 36 AND substr(deployment_id, 1, 4) = 'dep_'
                                               AND substr(deployment_id, 5) NOT GLOB '*[^0-9a-f]*'),
    genesis_public_key TEXT    NOT NULL CHECK ({_HEX64.format(c="genesis_public_key")}),
    created_at         INTEGER NOT NULL
);
CREATE TRIGGER federation_deployment_fixed BEFORE UPDATE ON federation_deployment
BEGIN SELECT RAISE(ABORT, 'the Deployment record never changes'); END;
CREATE TRIGGER federation_deployment_kept BEFORE DELETE ON federation_deployment
BEGIN SELECT RAISE(ABORT, 'the Deployment record is never removed'); END;
CREATE TABLE federation_roots (
    epoch      INTEGER PRIMARY KEY CHECK (epoch BETWEEN 1 AND 2147483648),
    public_key TEXT    NOT NULL UNIQUE CHECK ({_HEX64.format(c="public_key")}),
    created_at INTEGER NOT NULL
);
CREATE TRIGGER federation_roots_fixed BEFORE UPDATE ON federation_roots
BEGIN SELECT RAISE(ABORT, 'a root never changes'); END;
CREATE TRIGGER federation_roots_kept BEFORE DELETE ON federation_roots
BEGIN SELECT RAISE(ABORT, 'a root is never removed'); END;
CREATE TABLE federation_authority_sets (
    epoch     INTEGER NOT NULL REFERENCES federation_roots (epoch),
    revision  INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 4294967295),
    set_text  BLOB    NOT NULL CHECK (typeof(set_text) = 'blob' AND length(set_text) BETWEEN 2 AND 2048),
    set_sig   TEXT    NOT NULL CHECK (length(set_sig) = 88),
    signed_at INTEGER NOT NULL,
    PRIMARY KEY (epoch, revision)
) WITHOUT ROWID;
CREATE TRIGGER federation_authority_sets_fixed BEFORE UPDATE ON federation_authority_sets
BEGIN SELECT RAISE(ABORT, 'a signed authority set never changes'); END;
CREATE TRIGGER federation_authority_sets_kept BEFORE DELETE ON federation_authority_sets
BEGIN SELECT RAISE(ABORT, 'a signed authority set is never removed'); END;
CREATE TRIGGER federation_authority_sets_rise BEFORE INSERT ON federation_authority_sets
WHEN EXISTS (SELECT 1 FROM federation_authority_sets WHERE revision >= NEW.revision)
BEGIN SELECT RAISE(ABORT, 'an authority set revision only rises'); END;
""",
        down="""
DROP TRIGGER federation_authority_sets_rise;
DROP TRIGGER federation_authority_sets_kept;
DROP TRIGGER federation_authority_sets_fixed;
DROP TABLE federation_authority_sets;
DROP TRIGGER federation_roots_kept;
DROP TRIGGER federation_roots_fixed;
DROP TABLE federation_roots;
DROP TRIGGER federation_deployment_kept;
DROP TRIGGER federation_deployment_fixed;
DROP TABLE federation_deployment;
""",
    ),
    Step(
        2,
        up=f"""
CREATE TABLE federation_revoked (
    position         INTEGER PRIMARY KEY,
    manager_id       TEXT    NOT NULL UNIQUE CHECK (length(manager_id) = 32 AND manager_id NOT GLOB '*[^0-9a-f]*'),
    public_key       TEXT    NOT NULL UNIQUE CHECK ({_HEX64.format(c="public_key")}),
    revoked_at       INTEGER NOT NULL,
    revoked_revision INTEGER NOT NULL CHECK (revoked_revision BETWEEN 1 AND 4294967295)
);
CREATE TRIGGER federation_revoked_fixed BEFORE UPDATE ON federation_revoked
BEGIN SELECT RAISE(ABORT, 'a revocation never changes'); END;
CREATE TRIGGER federation_revoked_kept BEFORE DELETE ON federation_revoked
BEGIN SELECT RAISE(ABORT, 'a revocation is never removed'); END;
CREATE TABLE federation_root_chain (
    epoch          INTEGER PRIMARY KEY REFERENCES federation_roots (epoch) CHECK (epoch BETWEEN 2 AND 2147483648),
    old_public_key TEXT    NOT NULL CHECK ({_HEX64.format(c="old_public_key")}),
    new_public_key TEXT    NOT NULL UNIQUE CHECK ({_HEX64.format(c="new_public_key")}),
    statement      BLOB    NOT NULL CHECK (typeof(statement) = 'blob' AND length(statement) BETWEEN 2 AND 1024),
    signature      TEXT    NOT NULL CHECK (length(signature) = 88),
    created_at     INTEGER NOT NULL
);
CREATE TRIGGER federation_root_chain_fixed BEFORE UPDATE ON federation_root_chain
BEGIN SELECT RAISE(ABORT, 'a rotation statement never changes'); END;
CREATE TRIGGER federation_root_chain_kept BEFORE DELETE ON federation_root_chain
BEGIN SELECT RAISE(ABORT, 'a rotation statement is never removed'); END;
""",
        down="""
DROP TRIGGER federation_root_chain_kept;
DROP TRIGGER federation_root_chain_fixed;
DROP TABLE federation_root_chain;
DROP TRIGGER federation_revoked_kept;
DROP TRIGGER federation_revoked_fixed;
DROP TABLE federation_revoked;
""",
    ),
    Step(
        3,
        up="""
CREATE TABLE federation_deployment_given (
    singleton   INTEGER PRIMARY KEY CHECK (singleton = 1),
    imported_at INTEGER NOT NULL
);
CREATE TRIGGER federation_deployment_given_fixed BEFORE UPDATE ON federation_deployment_given
BEGIN SELECT RAISE(ABORT, 'the marker of an imported Deployment never changes'); END;
CREATE TRIGGER federation_deployment_given_kept BEFORE DELETE ON federation_deployment_given
BEGIN SELECT RAISE(ABORT, 'the marker of an imported Deployment is never removed'); END;
""",
        down="""
DROP TRIGGER federation_deployment_given_kept;
DROP TRIGGER federation_deployment_given_fixed;
DROP TABLE federation_deployment_given;
""",
    ),
    Step(
        4,
        up="""
CREATE TABLE federation_root_links (
    epoch      INTEGER PRIMARY KEY REFERENCES federation_root_chain (epoch),
    signature  TEXT    NOT NULL CHECK (length(signature) = 86 AND signature NOT GLOB '*[^A-Za-z0-9_-]*')
);
CREATE TRIGGER federation_root_links_fixed BEFORE UPDATE ON federation_root_links
BEGIN SELECT RAISE(ABORT, 'a root chain link never changes'); END;
CREATE TRIGGER federation_root_links_kept BEFORE DELETE ON federation_root_links
BEGIN SELECT RAISE(ABORT, 'a root chain link is never removed'); END;
""",
        down="""
DROP TRIGGER federation_root_links_kept;
DROP TRIGGER federation_root_links_fixed;
DROP TABLE federation_root_links;
""",
    ),
)
