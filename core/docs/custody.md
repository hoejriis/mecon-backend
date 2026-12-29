# Identity custody

The core's side of contracts/identity-custody/v1 (draft): the Backend's delegated copy of a Companion's MeshCore
identity key, kept sealed at rest, and the acceptance of the Companion's export. Implemented and tested in this
repository; it has not run in any deployment, and the firmware that would make the export has not run the sealing.

With `[custody]` (`kek_dir`), and `[endpoints]` and `[deployment]`, the `custody` module is served. Without them nothing
of it is built and the module's tables stay empty.

## The record, the copy and the key-encryption key

- **The record** (`custody_records`) is the custody of one identity: the device, the assigned account, the
  assignment's stamp, whether the identity may send, its state (`pending`, `held`, `suspended`, `unavailable`,
  `ended`), the identity's public key (null while pending), the accepted job and the time of the last change. No column
  of any table can hold key material.
- **The copy** (`custody_wraps`) is the identity's 64-byte expanded key (the clamped scalar and the prefix) wrapped with
  ChaCha20-Poly1305 under the key-encryption key (KEK): a 12-byte nonce, an 80-byte ciphertext, and the KEK generation.
  The column takes exactly 80 bytes, so a plaintext does not fit; a trigger refuses a copy for a record that holds no
  key. The wrap's associated data names the identity, this instance and the generation, so a wrap cannot be moved to
  another identity or generation.
- **The KEK** is 32 random bytes in `<kek_dir>/kek-<n>.key`, in the key-file format (64 hex digits, mode 0600, owned by
  the running user, never a link), outside the data directory (the config refuses a `kek_dir` inside it) and so outside
  every backup of it. `custody kek-init` makes generation 1 and never replaces a file. A restart reads the KEK and needs
  no person.
- **A lost KEK** (the file is missing, refused by the key-file checks, or is another key) is a state, not an error: a
  copy it wrapped reads as `unavailable` (the status view's state; the reason `kek_lost` is on `Status.reason` and in
  the CLI's stderr), a new copy is refused `custody_unavailable`, and the rest of the core runs.
- **Rotation** (`custody kek-rotate`) makes the next generation and re-wraps every copy that opens, in one transaction;
  the old generation is retired and its file kept. A copy that cannot be opened (its generation is lost) stays as it is
  and is counted as `unreadable`. If the transaction fails, the new file is removed. `custody kek-destroy N` destroys a
  retired generation's file once the operator knows no retained backup needs it; it refuses the current generation and
  any generation a copy is still wrapped under. The core does not track which backup needs which generation: a backup
  is a copy of the database, so it holds the wraps and their generation numbers, and the operator keeps a KEK that a
  retained backup needs.
- **The status view** (`Custody.status`, and `POST /custody/status/read` with the capability `custody.status`: the
  device's assigned user, a Fleet Owner of its fleet, an Instance Admin; no agent token) is the contract's
  `custody_status`: the state, the identity's public-key fingerprint, the device, the user, the number of peers known to
  hold a copy and the limits of an end. It has no field that can carry key material.
- **The audit log** (`custody_audit`, `custody audit`) records ids, fingerprints and codes in the contract's audit form,
  and cannot be changed or deleted.
- **The identity job.** The core has no federated assignment record and no identity job in the job store yet. A device's
  live assignment is stamped `<instance id>:<n>` with `lamport` = `n`, the devices module's own increasing assignment
  sequence, and `custody job DEVICE` makes the identity job of that assignment: a pending record, the job number
  (`job-<n>`), this peer as the recipient and the stamp. Nothing dispatches the job to a Companion yet.

Not here: the federation of a copy to the other peers (so a held record counts one custodian, this peer), the uses of a
copy, the end of custody with the assignment, and cold recovery.

## Accepting an export

`custody accept FILE` and `POST /custody/exports/accept` (the service token; the export's node-key signature is its
credential) take a Companion's export (`schemas/export.schema.json`) and run the checks of `ic-export-accept` in the
contract's order. The first that fails refuses, with nothing stored but its audit entry:

`malformed`, `foreign_deployment`, `wrong_recipient` (another instance id, or another key fingerprint than this
instance's), `unknown_device` (not enrolled), `device_revoked` (revoked or lost), `bad_signature` (the node key's Ed25519
signature over the domain `MECON-IC-EXPORT-v1`, a NUL and the export without its signature, in sorted-key compact JSON),
`unknown_job`, `stale_assignment` (the stamp is not the device's live assignment, or not the job's), an export delivered
again (answered as the first time), `replayed_nonce` (per device), `custody_unavailable` (no usable KEK; the seal is not
opened), `seal_failed`, `key_mismatch` and `custody_exists`.

- **The seal** is HPKE (RFC 9180) base mode with DHKEM(X25519, HKDF-SHA256), HKDF-SHA256 and ChaCha20-Poly1305, built
  here from `cryptography`'s primitives (the pinned release has no HPKE). The recipient key is the X25519 form of the
  instance key (`[endpoints] instance_key_file`). The `info` is the string `mecon-identity-custody/1`, then the
  Deployment id, the identity's public key text and the recipient's instance id, each after a `|`, the form the
  contract's reference writes (its text says only "followed by"). The tests run the construction against the RFC 9180
  A.2.1 vectors and against an independent node:crypto seal.
- **The key** must be 64 bytes with a clamped scalar that derives the stated public key (scalar times the base point).
  A sealed value of 16 to 128 bytes is opened and, if its plaintext is not 64 bytes, refused `key_mismatch` (the
  contract's case `exp-16`); other lengths are `malformed`.
- **A refusal** is the contract's `custody_refusal` (a code and nothing else). No refusal, audit entry or log line holds
  an export's sealed value, nonce or signature, or any key. A body that is not JSON is refused `malformed` and, naming
  no device, is not audited.
- `tests/test_custody_cases.py` replays the contract's `export` cases against the core with real keys. Expectations of
  the federation of a copy (`custodian_count` above 1, `copy_sealed` entries) are left out of the replay; the test file
  says so.

## Importing identity secrets sealed to this core

For the production move, the current Backend re-wraps each Companion identity secret to a public key this core
supplies, so its own wrapping key never leaves it. `custody import-key-new` makes a one-off X25519 key pair, keeps the
private half wrapped under the custody KEK (`custody_import_keys`) and prints only the public key
(`{"import_public_key": ...}`). Only one import key is active at a time.

`custody import FILE` takes this JSON document (every key and sealed value is unpadded base64url):

```json
{"kind": "identity_import", "deployment_id": "dep_...", "import_public_key": "<the key printed above>",
 "rows": [{"identity_public_key": "<43 chars>", "device_id": "<optional>",
           "sealed": {"enc": "<43 chars>", "ciphertext": "<22 to 171 chars>"}}]}
```

A row's `sealed` is the custody seal (HPKE base mode, X25519/HKDF-SHA256/ChaCha20-Poly1305) of the identity's 64-byte
expanded key to the import key, with `info` = `mecon-identity-import/1|<deployment id>|<identity public key>`. The core
opens every row, checks that the opened key derives the listed public key, and only if every row passes stores each
secret as a custody record (held, wrapped under the KEK like any copy; one `custody_held` audit entry each, never a key)
in one transaction, then destroys the import key (its private half is removed from the row). A file that names another
key is refused `wrong_import_key`, another Deployment `foreign_deployment`, a destroyed key `import_key_destroyed` (so a
second run is refused), a malformed document `malformed`. If a row fails, nothing is stored, the key stays, and the
command prints each failing row by index with a code (`malformed`, `duplicate`, `custody_exists`, `open_failed`,
`key_mismatch`) and exits 1. An imported record has user `imported`, the row's `device_id` (or `imported-<hex>`) and a
synthesised assignment stamp `import:<n>`; it is not tied to a device assignment. `custody import-key-destroy` destroys
the active key without importing. A KEK rotation re-wraps the active import key, and a generation it still needs is not
destroyed. Nothing secret is printed or logged. Private channel keys are not imported: that is not built.
