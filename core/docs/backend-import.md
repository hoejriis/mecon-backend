# Importing the Backend export

`mecon-core import-backend FILE --expect-format NAME [--dry-run]` reads the file the current Backend writes for this
core (JSON lines: a header, then accounts, fleets, fleet roles, device assignments and devices) and writes it into the
core's own tables through the identity, devices and operations interfaces. It adds no model of its own.

- **Validate first, write nothing on a failure.** The header must carry the format name given with `--expect-format`
  (the importer holds no format name of its own), version 1, a `counts` map equal to the records in the file, and a
  `schema` block. For each record type, `records[type].count` and `sha256` are recomputed over that type's lines (each
  JSON line with its newline, UTF-8, in file order). The `schema.fingerprint` cannot be recomputed from the file alone
  (the file does not carry the table and column list it was taken over); it is checked for its shape and kept in the
  import's audit entry, with `migrations`, `latest_migration` and the sha256 of the whole file. Every record is then
  checked against the core's own constraints (an address the core accepts, a fleet name of 1 to 64 characters, a
  device label of at most 64 characters or null, known roles and states, source keys of the form `<prefix>:<table>:<id>`, every reference resolving to a
  record in the file, no repeated key, address or fleet role, an assignment's `active` agreeing with `revoked_at`).
- **Refusal.** Any failure refuses the whole file: exit 1, nothing written, and every failing line on stderr as
  `line N: TYPE: REASON`. The reason is a fixed text; no address, label or other value of the file is ever printed.
  A truncated file (no final newline, a missing record, a wrong count or hash) is refused the same way.
- **One write transaction.** What the schema's rules refuse at write time also refuses the file, with its line named
  and every such record listed: above all an account's sixth live device (`assignment_limit`). The import never breaks
  the five-device limit, and never raises it.
- **Dry run.** `--dry-run` does both phases and rolls back; it prints the counts a real run would.
- **Report.** On stdout, JSON per record type: `in_file`, `imported`, `unchanged` and `skipped` (a count per reason);
  `imported + unchanged + skipped` equals `in_file` for every type. `user` also has `linked_existing`: accounts of the
  `unchanged` count that were there before the import, found by address.
- **Idempotent.** `operations_import_map` maps each imported record's `source_key` (kept as an opaque string; its
  prefix is never interpreted) to the core's id. A second run finds every record and writes nothing, not even an audit
  entry. The import only creates; it never changes a record the core holds, so a later export's changed values are not
  applied.
- **Audit.** Every imported account has an `identity_audit` entry (`account_imported`, actor `backend import`, naming the
  source key, never the address); fleets, roles, devices and assignments have their usual `devices_audit` entries (actor
  `backend import`; an assignment's, written by the schema's triggers, are at the time the source gave). A run that
  imported anything adds one `backend_import` entry with the counts, the file's format, schema block and sha256.

Run it on a copy of the data directory first, with `--dry-run`, then for real.

## Mapping choices

| Export | Core |
|---|---|
| `user` | An `active` account with its address; display name is the address; `administrator` is Instance Admin. It signs in by magic link to that address. No invitation is made and no mail is sent. An account with that address already is taken as it is and not changed. `created_at` is kept. `invited_by`, `test_expires_at` and `observations_withheld` have no place in the core and are dropped. |
| `user` with `is_test` | Skipped (`test_account`): the core has no test-account notion. |
| `fleet` | A fleet with its owner (the core never has a fleet without one). Skipped when `deleted_at` is set (`deleted_fleet`; the core has no soft delete) or when its owner was not imported (`owner_not_imported`). |
| `fleet_member` | The `owner` record is the fleet's owner role, made with the fleet; a `member` is a member role. Skipped when the fleet or the user was not imported. |
| `device` | A device record in the fleet: `active`, `revoked` when `enrolment_state` is `revoked`; `pending` and `active` both are `active`. Roles: `companion_gateway` is `companion`, `repeater_observer` is `repeater`, `room_server` and `unknown` as they are; a role not listed refuses the file. A null `device_id` is imported (the core makes its own id). Skipped when its fleet was not imported. |
| `unassigned_device` | Skipped (`no_fleet`): a core device always belongs to a fleet. |
| device label | A null or blank label takes the device's logical id when that fits in 64 characters, else `Unnamed device`; `fleet_since` may be null and is not kept. |
| `device_assignment` | History is kept: a revoked assignment is replayed (started, then ended as `unassigned` at `revoked_at`); an active one is a live assignment. A null user is skipped (`no_user`). Skipped, with the reason, when the device or user was not imported, the device is not a Companion (`device_not_companion`: the core assigns only Companions), the device was already revoked in the core (`device_revoked`), or the user holds no role in the device's fleet (`user_not_in_fleet`; the core gives a member role only for a live assignment). |

What the core has no place for is dropped, not stored: a device's node public key and its enrolment proof (the core
keeps a device's key only with the binding proof of its own enrolment), transport, interface and hardware fields,
firmware version, `is_test_board`, the logical `device_id`, and `owner_user` (the core's access follows fleet roles
and assignments). A device whose enrolment is `revoked` is revoked after its assignments are replayed; a live
assignment it has in the source stays as it is. The export's `schema` block is the exporting side's, not the core's.
