# Contracts

Versioned API contracts with synthetic fixtures and replayable cases. `docs/CONTRACT_INVENTORY.md` lists them and who replays them. `npm test` lints and validates all of them.

## Case counts

How many cases each contract has. Documents outside `contracts/` link here and give no count of their own; the counts in a contract's own README are written by its generator. After adding or removing a case, run `node scripts/case-counts.mjs` in this folder; `npm test` fails until the table matches the files.

<!-- case counts: written by scripts/case-counts.mjs -->
| Contract | Cases | By file |
|---|---|---|
| [`access-tokens/v1`](access-tokens/v1/) | 50 | agent 15, bridge 12, connector 13, lookup 4, shared 6 |
| [`admin-api/v1`](admin-api/v1/) | 100 | access 11, accounts 18, actions 17, audit 6, backup 5, events 8, fleets 6, infra 14, sources 8, status 7 |
| [`broker/v1`](broker/v1/) | 38 | acl 9, backend-attach 15, connection 14 |
| [`coverage-ingestion/v1`](coverage-ingestion/v1/) | 41 | adapter 10, federation 11, ingestion 20 |
| [`cross-peer-sends/v1`](cross-peer-sends/v1/) | 31 | compat 6, invariant 1, partition 7, retry 6, selection 11 |
| [`device-management/v1`](device-management/v1/) | 288 | access 6, assign 28, audit 3, config 32, console 17, contests 8, debug 15, discovery 5, enrol 39, fleets 23, health 17, jobs 8, lifecycle 18, logtail 13, offers 27, reads 8, update 21 |
| [`endpoint-discovery/v1`](endpoint-discovery/v1/) | 109 | catalogue 24, commands 16, invitation 20, negative 3, reconcile 4, selection 6, sessions 11, switching 10, trust 15 |
| [`federation/v1`](federation/v1/) | 71 | attempts 6, auth 9, catchup 7, compat 7, conflict 15, envelope 11, retire 8, revocation 8 |
| [`fleet-receivers/v1`](fleet-receivers/v1/) | 15 | cases 15 |
| [`identity-custody/v1`](identity-custody/v1/) | 41 | end 8, export 19, federate 4, kek 2, recover 4, use 4 |
| [`join-recovery/v1`](join-recovery/v1/) | 62 | approval 14, continuity 8, devices 8, invitation 8, proof 6, recovery 13, retire 5 |
| [`observations/v1`](observations/v1/) | 14 | observations 14 |
| [`public-map/v1`](public-map/v1/) | 22 | access 3, events 13, nodes 6 |
| [`reader-api/v1`](reader-api/v1/) | 375 | budget 7, channels 34, compat 5, contacts 37, devices 4, diagnostics 16, events 6, history 9, identities 14, leases 9, messaging 14, native 29, nativepush 19, offers 19, packethash 3, paths 23, push 40, relay 26, reports 11, scope 11, send 8, session 29, unread 2 |
| [`reader-core/v1`](reader-core/v1/) | 210 | discovery 13, events 9, extensions 17, leases 5, offers 5, push 8, reads 10, reports 6, send 19, session 22, shared 88, transport 7, writes 1 |
| [`session-lookup/v1`](session-lookup/v1/) | 26 | lookup 26 |
| [`settings-scopes/v1`](settings-scopes/v1/) | 89 | access 12, audit 5, confirm 8, device 20, discovery 4, peers 6, people 19, secrets 8, write 7 |
<!-- end of case counts -->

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
