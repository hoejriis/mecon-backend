# mecon-coverage

Takes coverage observations in and stores them, as the coverage ingestion contract
([`contracts/coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md), draft) describes. It runs as its own
process with its own store directory of SQLite files, apart from every other database.

What it covers so far:

- `POST /api/coverage/v1/observations`: the native upload, with a Bearer credential of kind `native`.
- `POST /api/coverage/v1/forward/meshmapper`: the compatibility route for an unmodified MeshMapper app's custom
  endpoint, with `X-API-Key` and a credential of kind `adapter`.
- `GET /api/coverage/v1/federation/events`: catch-up between full peers of one Deployment, with a Bearer credential
  of kind `peer`.

**Status.** Implemented and tested; it has not run in any deployment, and it is on `main`. The container image uses a file-backed test authority, not the Backend's own credential directory. It is off by default.

It also holds the read and credential-scope rules (`access.py`) that the reading surface and credential minting
will call. Those surfaces and wiring into the Backend's profiles come in later slices. Nothing is claimed to work with the third-party app until it has been checked
against a real device.

## How a request is handled

The checks run in the contract's order:

1. The credential and the source's consent (401 or 403).
2. The size on the wire, at most 262144 bytes (413).
3. The shape (400) and the batch bound (413): 200 native items, 50 forwarded items.
4. Admission (429, `Retry-After: 30`) and storage (503, `Retry-After: 5`).

Then every item is judged on its own. A rejected item does not stop the others.

**Group commit (section 4.1).** A request whose items are judged joins a group, and the group is one
`BEGIN IMMEDIATE` transaction. Requests are stored in the order they joined, so when two carry one identifier the
first is `accepted` and the later one `duplicate`. A write starts as soon as the writer is free, after an optional
linger of at most 1 second, or at once when the group holds 5,000 items. While a write runs, new requests form the
next group. Items are judged before joining, so one request's bad item never fails another's write. All database work
runs on the event loop's thread.

Everything a group stores goes into that one transaction on the current day's file. Every file uses WAL with
`synchronous` FULL. The answer says `durable: true` only after `COMMIT` has returned. If the commit fails, every request in the group
is answered 503 and nothing from any of them is stored, so each client sends the same batch again.

Dedup is decided by `observation_id`:

- The same content again is answered `duplicate`.
- Different content under one identifier keeps the record with the smaller RFC 8785 digest (the federation's
  conflict rule) and is still answered `duplicate`.

A forwarded item has no identifier of its own. It gets `a_` plus the first 32 hex digits of a SHA-256 over its
source and content (section 5.2). Coordinates in that hash are rounded to six decimals, with ties to the even digit.

Every stored record also appends a row to an append-only event table, so the catch-up route can be served from the
same files. The layout version is kept in each file's `PRAGMA user_version`, and a newer one is refused.

## Daily files (section 7.7)

The store is a directory:

- `days/YYYY-MM-DD.sqlite3`, one per UTC day of storage (not of `captured_at`): observations, events and the file's
  own `pending_delete` rows. Only today's file takes group commits; older files are written only to delete rows. A
  commit never spans two files.
- `guards.sqlite3`: tombstones, retired sources and the log epoch. They must outlive any day file.
- `ids.sqlite3`: an index from `observation_id` to its day. It is only a hint. A hit is confirmed in its file;
  a miss or a stale entry falls back to probing the files from `day(captured_at − 300 s)` to today (a record is
  never stored more than 300 s before its `captured_at`).

Writes that touch two files are ordered so a crash between them leaves something the startup sweep finishes:

- **A smaller-digest copy of a record held in an older file** is written to today's file with a `pending_delete`
  row in the same commit; the older copy is deleted after it. Until then the lookup prefers the newer copy, so
  catch-up sends exactly one.
- **A tombstone or retirement** commits its event and a `pending_delete` row in today's file first. The guard is
  written after that commit, then the records are deleted from whichever files hold them. A crash can leave an event
  without its guard, never a guard without its event.
- **The startup sweep** reads `pending_delete` in every day file and finishes each row, writing a missing guard.
- **A follow-up that fails with a database error** (not a crash) stays unfinished in memory. It is tried again before
  the next commit and by every maintenance pass. Until it succeeds, a pending tombstone or retirement already refuses
  its identifier or source, whichever day file holds the pending row, and the lookup already prefers a pending
  replacement's newer copy.

**Retention is a file delete** (`expire_files()`). A day file goes once every record in it is past retention, it has
no pending row, no tombstone or retirement event in it belongs to a guard still kept, and the processor has taken it
(`oldest_untaken_day`, a seam until the processor exists). Today's file is never deleted.

## Catch-up between peers

A full peer reads another's events in log order, in pages of 1 to 500 (100 by default), and applies them. Events
are records, tombstones and source retirements, never database pages.

- **Who:** only a credential of kind `peer` that belongs to this Deployment. Any other credential is refused before
  anything is read.
- **Cursor:** `c<epoch>.<position>`. The position is one sequence across the day files. A cursor that is not one is
  400 `bad_cursor`. A cursor from a log that was rebuilt (compaction starts a new epoch), or one whose event is no
  longer in any file (past the end, or in a day file deleted at retention), is 410 `cursor_expired`, never a silent
  skip. The reader then
  starts again from the beginning; applying an event twice changes nothing.
- **What is sent:** a record only while it is still the stored, eligible one. A deleted, retired, expired or
  superseded record is skipped; its tombstone or retirement is sent. A tombstone or retirement deletes the stored
  record, and `store()` refuses the identifier or source afterwards, so a record never comes back through catch-up,
  even from a peer that has not yet heard of the deletion.
- **The reader** (`federation.pull`) applies each page and saves its cursor in one transaction, so a page is applied
  whole or not at all. It refuses a malformed page, and a peer whose cursor does not move. How requests travel
  between peers belongs to the federation contract; `pull` takes a `fetch` callable.
- **Forgetting:** `prune()` forgets tombstones and retirements after retention plus 30 days. A copy that old is
  refused as `expired`, so nothing comes back.
- **Compaction** rebuilds the log in today's file in a new epoch and clears the other files' events; the sweep
  finishes it after a crash.

## Maintenance

`Maintenance` (`maintenance.py`) runs a pass every hour when the app is given one (`create_app(..., maintenance=)`),
on the event loop's thread, so a pass never interleaves with a group write or a catch-up read. Each pass, in order:

1. tries every unfinished follow-up again;
2. prunes tombstones and retirements past retention plus 30 days. Every copy of a record stored before its
   tombstone is past retention by then, so a resend is refused as `expired`, never accepted;
3. deletes the day files that may go (after pruning, so a file kept only for a just-forgotten guard goes in the same
   pass);
4. compacts the log only when it holds at least 10,000 events and more than half of them would not be sent.
   Compaction sends every peer back to the start of the log, so it is kept rare.

A pass that fails, for any reason, is logged with its error class and counted (`failed_passes`); the next one runs on schedule.

## Who may read, and who may create a credential

`access.py` holds rule functions only; no route serves records yet.

- **`read_records(store, source_of, reader)`:** the source's owner reads its records in full. The owner of the
  source's fleet reads them coarsened: position rounded to three decimals (within 100 m), time cut to the hour, and no
  altitude, contact key, observation identifier or source identifier. The fleet view is ordered by hour and place,
  never by the exact time, so the order does not give back what the cut took. No one else reads raw records, an
  Instance Admin included. A reader or source with a missing identity matches nothing.
- **`may_create_credential(actor, source)`:** a user may create an ingestion credential for their own source, a fleet
  owner for a source of their fleet, and an Instance Admin for any source. Only an Instance Admin may create one for a
  global source.

## Who may upload

`authority.py` defines the small interface this package needs: look up a credential, its source and the source's
consent. Token format and minting are not defined here. The tests use `MemoryAuthority`, seeded from the contract's
`cases/world.json`. Two implementations serve a running service:

- `FileAuthority` (`fileauthority.py`), a file for a test deployment (see below).
- `CoreAuthority` (`coreauthority.py`), the core's own records: the sources, `native` credentials and consent records
  that the core's `coverage_sources` module keeps for the Reader API's native coverage credentials
  ([core README](../core/README.md#coverage-sources)).

## Running it

`python -m mecon_coverage` serves the routes with uvicorn on `MECON_COVERAGE_HOST:MECON_COVERAGE_PORT`
(`0.0.0.0:8080`). The image is built from the repository root:
`docker build -f coverage/Dockerfile --target runtime -t mecon-coverage .`

**It is off by default.** The service reads the JSON file named by `MECON_COVERAGE_CONFIG`
(`/etc/mecon-coverage/config.json` in the image):

```json
{"store_dir": "/data/store", "authority_file": "/etc/mecon-coverage/authority.json",
 "retention_days": 365, "maintenance": true}
```

or, reading the core's records (name exactly one authority):

```json
{"store_dir": "/data/store", "core_database": "/core-data/core.sqlite3", "deployment_id": "dep_...",
 "retention_days": 365, "maintenance": true}
```

`log_level` (`debug`, `info`, `warn` or `error`; default `info`) is optional: the log is one JSON object per line on stderr.

With no such file, one that cannot be read, one with an unknown key, or one that names no `authority_file`, no coverage
route exists: every upload is 404, `/healthz` answers 503 with the reason, and nothing is stored. Naming both
`authority_file` and `core_database` is refused, and so is a `core_database` with no `deployment_id` (the core keeps no
Deployment id of its own) or a `deployment_id` with an `authority_file` (the file names its own).
`python -m mecon_coverage --check-config` prints `on`, or `off:` and the reason.

On or off, `GET /version` answers `{"service": "mecon-coverage", "version", "commit", "built_at"}` without a credential,
from `VERSION`, `REVISION` and `BUILT_AT`, which the image build sets (`null` for a run from source).

**The core's records** (`coreauthority.py`). The service opens the core's SQLite file **read only** (the volume the
core writes, mounted read-only, with `query_only` on) and asks one view, `coverage_sources_v_authority`, the module's
public SQL, on every upload: the credential's SHA-256 (the value is never stored), its state and expiry, its source's
state and its source's newest consent record. It caches nothing, so a revocation, a rotation, a withdrawal of consent
or a retirement the core has committed is refused on the very next upload, whichever process committed it. Why a
shared read-only file and not an internal route: it adds no second place to keep in step, no service token to hand
the coverage service and no network hop to fail, and the core's single writer is never asked for a read; the cost is that
the two share a host or a volume. If they cannot, the same `Authority` over an internal route replaces it.
- A credential the core does not hold, or one at or past its expiry, is `401 unauthenticated`. The rest is `judge`'s, in
  the contract's order: revoked (`credential_revoked`), a retired source (`credential_revoked`), consent withdrawn
  (`consent_withdrawn`), no consent (`consent_required`).
- **Fail closed.** A database that cannot be opened or read, or has no such view (the core's migrations are behind),
  is `503 storage_unavailable` with `Retry-After`, nothing judged and nothing stored, never read as "no credential".
- The maintenance pass first retires, in the store, each source the core has retired (`apply_retirements`): its
  records are deleted and none is stored again, so a source withdrawn with deletion, or one retired when its account is deleted
  (the core's `retire_account`), loses what it uploaded. A disabled account is not deleted: its credentials are revoked
  (uploads are refused) but its sources stay active and nothing of theirs is removed until the deletion retires them.

**The authority file** (`fileauthority.py`) is for a test deployment, until the service is wired into the Backend's
own directory of credentials and sources. It holds the Deployment id, the sources with their consent records, and
each credential's kind, source and SHA-256, never a token.
- It is read again when it changes, so a revocation refuses the next request without a restart.
- A file that cannot be read or checked refuses every credential.

```sh
python -m mecon_coverage.credentials new --file authority.json --kind adapter --source src_0123456789abcdef  # prints the token once
python -m mecon_coverage.credentials new --file authority.json --kind adapter --source src_0123456789abcdef --out token.txt  # or writes it to a new mode-600 file
python -m mecon_coverage.credentials list --file authority.json                                             # hash prefixes, never tokens
python -m mecon_coverage.credentials revoke --file authority.json --prefix 1a2b3c4d
```

The image runs as an unprivileged user with a read-only root, the store on a volume at `/data`, and the config and
authority file mounted read-only. It logs no request lines.

## Tests

```sh
pip install --require-hashes --no-deps -r requirements-dev.lock
python -m pytest -q          # contract replay, store, routes, canonical forms, the runnable service
python scripts/mutation.py   # every mutant must make a test fail
```

`tests/test_contract_cases.py` replays the contract's cases against the app through ASGI. Each peer has its own
store directory. The replay checks:

- every request body against its OpenAPI schema;
- every answer for status, error code, `retryable`, `Retry-After`, counts and results;
- every stored record against `Observation`;
- every response fixture, byte for byte.

It serves all 41 cases, and the test pins that exact list. A case can
neither drop out of the run unnoticed nor be claimed early.

CI (`.github/workflows/coverage.yml`) runs both commands, then builds the image and checks it off without a config and on with one (read-only root, no capabilities: an upload is durable, a wrong token refused, no token in the log).
