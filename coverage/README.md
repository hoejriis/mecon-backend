# mecon-coverage

Takes coverage observations in and stores them, as the coverage ingestion contract
([`contracts/coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md)) describes. It runs as its own
process with its own SQLite file, apart from every other database.

This is the first slice. What it covers:

- `POST /api/coverage/v1/observations`: the native upload, with a Bearer credential of kind `native`.
- `POST /api/coverage/v1/forward/meshmapper`: the compatibility route for an unmodified MeshMapper app's custom
  endpoint, with `X-API-Key` and a credential of kind `adapter`.

The federation catch-up route, deletion and retirement events, the reading surface and wiring into the Backend's
profiles come in later slices. Nothing is claimed to work with the third-party app until it has been checked
against a real device.

## How a request is handled

The checks run in the contract's order:

1. The credential and the source's consent (401 or 403).
2. The size on the wire, at most 262144 bytes (413).
3. The shape (400) and the batch bound (413): 200 native items, 50 forwarded items.
4. Admission (429, `Retry-After: 30`) and storage (503, `Retry-After: 5`).

Then every item is judged on its own. A rejected item does not stop the others.

Everything the request stores goes into one `BEGIN IMMEDIATE` transaction. `journal_mode` is WAL and `synchronous`
is FULL. The answer says `durable: true` only after `COMMIT` has returned. If the commit fails, the answer is 503 and
nothing from that request is stored, so the client sends the same batch again.

Dedup is decided by `observation_id`:

- The same content again is answered `duplicate`.
- Different content under one identifier keeps the record with the smaller RFC 8785 digest (the federation's
  conflict rule) and is still answered `duplicate`.

A forwarded item has no identifier of its own. It gets `a_` plus the first 32 hex digits of a SHA-256 over its
source and content (section 5.2). Coordinates in that hash are rounded to six decimals, with ties to the even digit.

Every stored record also appends a row to an append-only event table, so the catch-up route can be served later
from the same file. The schema version is kept in `PRAGMA user_version`.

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

The cases this slice serves are pinned in an exact list, and so are the ones that wait for later slices. A case can
neither drop out of the run unnoticed nor be claimed early.

CI (`.github/workflows/coverage.yml`) runs both commands.
