# Contracts

Versioned API contracts with synthetic fixtures and replayable cases. `docs/CONTRACT_INVENTORY.md` lists them, their cases and who replays them. `npm test` lints and validates all of them.

## Reader API and reader-core

`reader-api/v1` is what a Reader calls. `reader-core/v1` is the same feature on the hop from the facade to the core, so it is generated:

- **No reader-core operation, schema or case that follows from the Reader API is written by hand.** A new Reader API operation is added to `reader-api/v1/openapi.yaml` and appears in reader-core through `reader-core/v1/overlay.yaml` (its path and what differs) and `overlay.md` (its prose). An operation only the core has is marked `core_only` in the overlay.
- **A case that is the same on both hops is written once,** in `reader-api/v1/cases`, and named in `reader-core/v1/cases/shared.yaml`. The other files there hold only cases that need the core's own hop, such as the service token, a degraded core or a login's client address.
- `reader-core/v1/openapi.yaml` and `reader-core/v1/cases/shared.json` are never edited. After a change to any of their sources, run `python3 scripts/gen_reader_core.py` in this folder and commit the result in the same pull request.

`npm test` does not check this. `make check-contracts` from the repository root does: it runs the generator with `--check`, its tests, and then `npm test`. It is what CI runs.

## A running Backend against the contract

```sh
READER_BASE_URL=https://reader.example.test READER_COOKIE='<the Cookie header of a browser session>' node live-read-check.mjs
```

It reads as that one user and compares every answer with the Reader API and observation contracts. It sends only GETs, so it changes nothing. It prints operations, statuses and the places that break a schema, never a value, so the output can be posted. It does not replay the cases: those need their own worlds of made-up users, which a live Backend does not have.
