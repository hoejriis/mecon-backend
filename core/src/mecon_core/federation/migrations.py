"""The federation module's schema steps, in order (``mecon_core.migrations``).

Step 1: the Deployment this peer is the authority of (Issue #520; contracts/join-recovery/v1, draft.2), all public:

- ``federation_deployment``: one row, the Deployment id (``dep_`` and 32 lowercase hex digits) and the genesis public
  key it is the hash of, written once by ``mecon-core deployment create`` and never changed or removed.
- ``federation_roots``: the root public key of each epoch, the first at epoch 1; a row is never changed or removed.
- ``federation_authority_sets``: every authority set the root signed, by epoch and revision, with its exact text (a
  BLOB, so a re-read gives the same bytes) and its signature. A row is never changed or removed: the firmware refuses
  a different text at a revision it holds, so a revision is signed once.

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
)
