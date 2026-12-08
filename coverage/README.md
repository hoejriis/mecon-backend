# mecon-coverage

Takes coverage observations in and stores them, as the coverage ingestion contract
([`contracts/coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md)) describes. It runs as its own
process with its own SQLite file, apart from every other database.

What it covers so far:

- `POST /api/coverage/v1/observations`: the native upload, with a Bearer credential of kind `native`.
- `POST /api/coverage/v1/forward/meshmapper`: the compatibility route for an unmodified MeshMapper app's custom
  endpoint, with `X-API-Key` and a credential of kind `adapter`.
- `GET /api/coverage/v1/federation/events`: catch-up between full peers of one Deployment, with a Bearer credential
  of kind `peer`.

It also holds the read and credential-scope rules (`access.py`) that the reading surface and credential minting
will call. Those surfaces, scheduled pruning and wiring into the Backend's profiles come in later slices. Nothing is claimed to work with the third-party app until it has been checked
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
runs on the event loop's thread, on one connection.

Everything a group stores goes into that one transaction. `journal_mode` is WAL and `synchronous`
is FULL. The answer says `durable: true` only after `COMMIT` has returned. If the commit fails, every request in the group
is answered 503 and nothing from any of them is stored, so each client sends the same batch again.

Dedup is decided by `observation_id`:

- The same content again is answered `duplicate`.
- Different content under one identifier keeps the record with the smaller RFC 8785 digest (the federation's
  conflict rule) and is still answered `duplicate`.

A forwarded item has no identifier of its own. It gets `a_` plus the first 32 hex digits of a SHA-256 over its
source and content (section 5.2). Coordinates in that hash are rounded to six decimals, with ties to the even digit.

Every stored record also appends a row to an append-only event table, so the catch-up route can be served later
from the same file. The schema version is kept in `PRAGMA user_version`.

## Catch-up between peers

A full peer reads another's events in log order, in pages of 1 to 500 (100 by default), and applies them. Events
are records, tombstones and source retirements, never database pages.

- **Who:** only a credential of kind `peer` that belongs to this Deployment. Any other credential is refused before
  anything is read.
- **Cursor:** `c<epoch>.<position>`. A cursor that is not one is 400 `bad_cursor`. A cursor from a log that was
  rebuilt (compaction starts a new epoch), or one past the end of the log, is 410 `cursor_expired`. The reader then
  starts again from the beginning; applying an event twice changes nothing.
- **What is sent:** a record only while it is still the stored, eligible one. A deleted, retired, expired or
  superseded record is skipped; its tombstone or retirement is sent. A tombstone or retirement deletes the stored
  record, and `store()` refuses the identifier or source afterwards, so a record never comes back through catch-up,
  even from a peer that has not yet heard of the deletion.
- **The reader** (`federation.pull`) applies each page and saves its cursor in one transaction, so a page is applied
  whole or not at all. It refuses a malformed page, and a peer whose cursor does not move. How requests travel
  between peers belongs to the federation contract; `pull` takes a `fetch` callable.
- **Forgetting:** `prune()` forgets tombstones and retirements after retention plus 30 days. A copy that old is
  refused as `expired`, so nothing comes back. Running it on a schedule is a later slice.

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
`cases/world.json`.

## Tests

```sh
pip install --require-hashes --no-deps -r requirements-dev.lock
python -m pytest -q          # contract replay, store, routes, canonical forms
python scripts/mutation.py   # every mutant must make a test fail
```

`tests/test_contract_cases.py` replays the contract's cases against the app through ASGI. Each peer has its own
SQLite file. The replay checks:

- every request body against its OpenAPI schema;
- every answer for status, error code, `retryable`, `Retry-After`, counts and results;
- every stored record against `Observation`;
- every response fixture, byte for byte.

It serves all 41 cases, and the test pins that exact list. A case can
neither drop out of the run unnoticed nor be claimed early.

CI (`.github/workflows/coverage.yml`) runs both commands.
