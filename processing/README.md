# MECON observation processing

A small headless service that reads the captures a [capture archive](../capture/README.md) has committed and turns them into deduplicated packets, one reception per observer hearing, and hourly aggregates that can be rebuilt from those receptions. It reads the archive read-only and writes a SQLite store of its own.

```
capture archive (SQLite, read-only)  --pending captures, capture_id order, batches <= 500-->  processor  --one transaction per batch-->  store (SQLite, WAL)
```

It is the public implementation of [`contracts/observation-processing/v1`](../contracts/observation-processing/v1/README.md) (this service implements `1.0.0-draft.1`; the published contract is draft.2).

**Status.** It replays all five published fixtures (A to E) in its own CI job (`.github/workflows/processing.yml`), with unit tests and a mutation check. It has run against a live feed on the shared production host since 2026-12-08, with capture and the public map feed (observed running v0.9.22 on 2026-12-24; disk growth measured on 2026-12-18; see [deployments](../docs/DEPLOYMENTS.md#restricted-reader-deployment-and-availability)), and has not been measured under load; the private reference replay of its contract is merged. Observer records, decryption and contact records from adverts are outside the contract and not here.

## Run

```sh
cd processing
python3 -m venv .venv && . .venv/bin/activate
pip install --require-hashes --no-deps -r requirements.lock && pip install --no-deps .
cp config.example.toml config.toml && $EDITOR config.toml
mecon-processing --check-config --config config.toml
mecon-processing --config config.toml          # loops, picking up new captures every few seconds
mecon-processing --config config.toml --once   # processes what is pending, then exits
mecon-processing --config config.toml --prune --dry-run   # prints what a retention pass would delete, deletes nothing
mecon-processing --config config.toml --prune             # runs one retention pass, then exits
```

Python 3.11 or newer. One runtime dependency, `cryptography` (hash-pinned in `requirements.lock`, the same pin as `reader-backend/`), for the Ed25519 check of node advertisements in the public map projection; the processing contract's own outputs use the standard library only (`sqlite3`, `json`, `hashlib`).

Tests: `pip install --require-hashes --no-deps -r requirements-dev.lock && python -m pytest -q`, then `python scripts/mutation.py` (see [Mutation check](#mutation-check)).

## Run against the public Meshat feed

The Meshat feed (see the [capture README](../capture/README.md#run-against-the-public-meshat-feed)) needs no new adapter: its topics are `meshcore/<area>/<64-hex observer key>/packets` and its payload is the envelope `observer_envelope` reads (`raw`, `origin_id`, `direction`, string `SNR` and `RSSI`). Name the source as the capture profile, `[sources.meshat]` with `adapter = "observer_envelope"` (see [`config.example.toml`](config.example.toml)). The observer key is the topic's key segment, as the feed spells it (upper case); the origin check ignores case. The feed's `timestamp` is an ISO string, so no device time is trusted for these receptions and the duplicate rule does not apply to them. `tests/test_meshat_feed.py` runs a made-up message of that shape through the adapter and the processor. It has not been run on live Meshat traffic.

## Configuration

One TOML file, validated at start; every problem is listed and the process exits with status 2. [`config.example.toml`](config.example.toml) is annotated.

| Setting | Rule |
| --- | --- |
| `archive.path` | Required. The capture archive's SQLite file, opened read-only; it must exist. |
| `store.path` | Required. This processor's own file; created if absent. |
| `processor.batch_max` | Default and maximum 500. |
| `processor.interval_s` | Default 3.0. The wait when nothing is pending. |
| `retention.days` | Default 90; an integer of at least 1 (a shorter window is a configuration error). See [Retention](#retention). |
| `retention.interval_s` | Default 3600; from 60 to 86400. How often the running service starts a retention pass. |
| `health.enabled`, `bind`, `port` | Default on, `127.0.0.1`, 9471. |
| `log.level` | `debug`, `info`, `warn`, `error`. |
| `[sources.<name>]` | One per source, named as the capture profile's `name`; `adapter` is `observer_envelope` or `raw_hex`. An unknown adapter, an unknown field or no source at all is a configuration error: there is no fallback adapter. |

## What it guarantees

Per section of the contract.

- **Section 1, input.** The input is `Archive.read_committed()`'s shape: committed captures in `capture_id` order, a stub with no payload. `validate_committed` and `from_document` check a committed-capture document by hand against `committed-capture.schema.json`; the tests check them against the schema and the invalid fixture.
- **Section 2, payload formats.** `adapters.py`: both formats as written, including the observer rules, packet topics, `direction: "tx"`, the first present of `data`, `raw_data`, `raw` (a present but unusable one is `malformed`, never passed over), an empty hex string as zero bytes (later `unparseable`), the case-insensitive origin check, `RSSI`/`rssi` and `SNR`/`snr` with the stated number grammar, an RSSI of exactly 0 as null, and device time trusted only from 2025-01-01T00:00:00Z to `received_at` plus 60 s, truncated, never a boolean. A number that is not finite reads as null.
- **Section 3, framing and identity.** `framing.py`: route and payload type bits, transport codes for route types 0 and 3, the path byte with hash mode 3 refused, a path of at most 64 bytes, a payload of 1 to 184 bytes; the identity is the first 16 uppercase hex digits of SHA-256 over the payload type byte, for TRACE the path byte as two bytes little-endian, and the payload.
- **Section 4, processing.** One outcome per capture, with the reasons checked in the table's order (stub, retained, then the adapter's `not_a_packet` and `malformed`, `origin_mismatch`, `unparseable`, `duplicate_report`); an unexpected error in analysing one capture is `failed`, logged by class only, and not retried. A capture whose data the store refuses (an integrity or data error) is `failed` the same way: the batch is re-run capture by capture, so only that one is. A storage error (`OperationalError`) leaves the whole batch pending and it is retried. **A capture from a source with no configured adapter stops processing before it:** it and everything after it stay pending, `source_not_configured` is logged, and fixing the configuration recovers them. The packet is recorded as seen before the duplicate check, so a duplicate report still raises `last_seen_at` (never lowers it); a packet's other fields come from its first reception. Receptions are never merged. A duplicate report needs a trusted device time and an earlier reception with the same packet, source, observer, device time, RSSI and SNR (null equals null). **A batch is one transaction:** outcomes, packets, receptions, aggregates and the progress mark commit together or not at all; a crash leaves nothing of the batch, and the same captures are pending again. `receptions.capture_id` is UNIQUE and a capture that already has an outcome is left alone, so handing it the same captures again changes nothing, even with the progress mark cleared by hand.
- **Section 5, hourly aggregates.** Kept incrementally in the batch's transaction per source, observer and UTC hour of `received_at`; receptions with no observer are not folded. `Store.rebuild_hours()` recomputes them from the receptions alone, and the tests require it to equal the incremental result after every fixture and after the aggregate has been damaged by hand.
- **Section 6, counters.** `processed` = `receptions` + the sum of `skipped`, counted only after a batch commits; `pending` and `oldest_pending_ms` are read from the input side (the archive) against the progress mark. Served at `GET /healthz` as `counters`, validated against `counters.schema.json` in the tests.
- **Section 8, budgets.** Batches are at most 500 captures and one short write transaction each. There is no adaptive chunk sizing and no measured budget.

## The public map projection

Beside the outputs the processing contract fixes, the store keeps what the anonymous public map feed (`contracts/public-map/v1`) needs and the contract outputs do not carry. These tables are not part of the processing contract, and with them disabled the contract outputs are the same (a test checks this).

- **`adverts`**: one row per distinct advertisement whose **signature verifies** (Ed25519 over the node's key, its timestamp and the app data), keyed by its `packet_id`: node key, type, position, name, the node's own timestamp, the signature, `first_heard_at` and `rank` (`adverts.py`). An advertisement that does not decode (no app data, a field cut short, a name that is not UTF-8 or over 64 bytes, a position outside the globe) or whose signature does not verify is still a reception and records nothing here: a forged advertisement carrying a real node's key, whatever its timestamp, can neither replace the node's advertisement nor count as a hearing of it.
  - `rank` orders the advertisements that became the node's current one (1, 2, ...); the highest is current (`Store.current_adverts()`). An advertisement becomes current at its first hearing when it is newer by the node's own clock than the current one, or, for a node whose clock was set back by a restart, when it is first heard more than `CLOCK_RESET_MARGIN_S` (one hour) after the current one was. An equal or older timestamp within that hour is kept with no rank. A newer advertisement without a position withdraws the position, as one after a clock reset does. **Limit:** the rule also accepts an old genuine advertisement that someone replays, or an observer uploads, more than an hour after the current one, if this store never received that packet before. If that old advertisement carried a position the node has since withdrawn, the position comes back until the node's next advertisement, which is newer by the node's clock and wins at once.
  - A later hearing of an advertisement already stored (the same `packet_id`) changes no advertisement, so a replay of a stored one never brings it back, whenever it comes.
  - **Eligibility.** `adverts.packet_id` joins `receptions` (`source`, `observer_key`), so the feed can tell who heard each advertisement (`Store.advert_hearers(packet_id)`) and take a position only from an advertisement an eligible source and receiver heard: when a private source alone heard the newest one, the data shows it.
- **`advert_hearings`**: per node, source and observer (`observer_key` is `''` for a reception that names none), the last time it was heard advertising (a verified advertisement); it never moves back. A duplicate report is not a hearing.
- **`reception_paths`**: for each reception with at least one hop, the path bytes and their hash size (1 to 3). A direct packet gets no row, and neither does a TRACE packet: a forwarding node appends its measured signal-to-noise ratio to a TRACE packet's path, so those bytes are not hop hashes (the hashes of the route travel in its payload).

Nothing here decides what is published: eligibility, the no-fix filter and relay naming belong to the feed server.

**Residual limits.** The clock-reset rule cannot tell a node whose clock went back from a genuine, correctly signed advertisement of the node that this store never saw and that someone replays, or an observer uploads, more than an hour later: either becomes current until the node's next advertisement, which is newer by the node's clock and wins at once. Advertisements are kept without pruning (only verified ones, one row per distinct advertisement).

### Backfill

The projection is filled as captures are processed. Captures processed before the projection existed are replayed into it once:

```sh
mecon-processing --config config.toml --backfill-adverts
```

It reads the archive from the start up to the progress mark, takes every capture whose outcome is a reception, and applies the advertisement projection (not paths, which serve only live pulses), one transaction per batch, then exits. Every write is keyed (an advertisement by `packet_id`, a hearing by node, source and observer, keeping the latest time), so a rerun changes nothing. Run it with the processor stopped, after upgrading and before the new version processes new captures: advertisements are then ranked in capture order, as if the projection had always existed.

## Retention

The store keeps receptions and packets for a window, 90 days by default (`retention.days`, at least 1). A pass deletes what is older and returns the space to the disk.

**What "older" means.** A reception is older than the window when its **`received_at`** is strictly before now minus the window. `received_at` is when the capture service received the message, a fixed-width UTC timestamp with milliseconds, never the observer device's own clock. The boundary is exclusive: **a reception exactly the window old is kept**, one second more is deleted (both sides are tested). A packet is older when its **`last_seen_at`** is before the cutoff, and it is deleted only when no reception at or after the cutoff refers to it, so a packet that a reception inside the window refers to is never deleted, and neither is one that was seen again inside the window.

**What a pass deletes**, in this order, each in batches of at most **5,000 rows per transaction** so the write lock is held briefly and the processor's own batches interleave:
1. receptions older than the window, oldest first, with their rows in `reception_paths` and their outcomes;
2. packets older than the window that no reception in the window refers to;
3. the remaining outcomes of captures up to the highest deleted reception and below the oldest reception still held (the skipped captures that lie among the deleted ones). An outcome of a reception that is still held is never removed.

**What it keeps.** Hourly aggregates (`hours`) older than the window are **kept**: they are the long-term record. **They can no longer be rebuilt from receptions**, because the receptions are gone. `Store.rebuild_hours()` therefore rebuilds only from the first whole UTC hour at or after the newest deleted reception (the store records it in `retention`), and leaves every earlier hour as it is; before any pass has run it rebuilds everything, as before. The advertisement tables (`adverts`, `advert_hearings`) are also kept: they hold one row per distinct advertisement and per node, source and observer. Because a deleted reception no longer says who heard an advertisement, `Store.advert_hearers()` returns nothing for an advertisement last heard before the window, so a node's position is taken from an advertisement heard inside the window only. The processor's progress mark is never touched.

**Safe to interrupt.** Each batch is its own transaction: a stop, a crash or an error leaves a consistent store (a deleted reception never leaves a path or an outcome behind), and rerunning the pass finishes the work and ends in the same state as an uninterrupted pass (tested, with a failure injected mid-pass). The service's pass stops between batches on SIGTERM.

**Schedule and command line.** The running service starts a pass when it starts and then every `retention.interval_s` (hourly by default), in a thread of its own. `--prune` runs one pass to the end and exits; `--prune --dry-run` only counts (and writes nothing). Both print the counts, and the log carries `receptions`, `packets`, `outcomes`, `vacuumed_pages` and `window_days`, never a row's contents. `--once` and `--backfill-adverts` do not prune. A store that already holds more than the window gets its first pass in many batches; a first pass on a very large store is best run once by hand with `--prune` while the service is stopped.

**Disk space.** A new store is created with `auto_vacuum = INCREMENTAL`, and each pass ends with `PRAGMA incremental_vacuum` in short steps (2,000 pages), which returns the freed pages to the file (the WAL file shrinks at its next checkpoint). A store created before this change keeps `auto_vacuum = NONE`: its freed pages are reused by new rows, but the file does not shrink, and the log says `auto_vacuum_off` after each pass. Changing the mode of an existing file needs one full `VACUUM`, which rewrites the whole file and holds the write lock for its duration, so it is a deliberate step and is not done by the service: stop the service, make sure there is free disk of about the file's size, and run `sqlite3 processing.sqlite3 'PRAGMA auto_vacuum=INCREMENTAL; VACUUM;'`. Opening an existing store also creates two indexes, `receptions_received` and `packets_last_seen`, which a large store builds once at the first start (the write lock is held while it does).

**Not covered.** The pass has not been run on a store of production size, and the full-store duration, I/O and WAL growth are not measured. The capture archive has its own window (see [`capture/`](../capture/README.md#retention)); the contract [`raw-capture/v1`](../contracts/raw-capture/v1/README.md) describes retention as a file delete per day with a longer default, a target this implementation does not follow: it deletes rows of its single file.

## Health

`GET http://127.0.0.1:9471/healthz` returns JSON `{"counters": {...}, "progress": <last capture_id processed>}`. Read-only, loopback by default.

## Stopping

SIGTERM or SIGINT stops the loop after the batch in flight has committed (or rolled back), then exits 0.

## Tests

`python -m pytest -q` runs:
- **Every fixture file** in `contracts/observation-processing/v1/fixtures/`, dispatched on `kind`; an unknown kind fails. Process fixtures A to C go through the real processor and store (`steps`: `take` n pending captures; `crash: true` makes the batch's transaction fail after its writes and before the commit through an injected fault, and the test checks the store is untouched) and are compared with `expect` exactly. Fixture D is compared with the counters after A and B. Fixture E's cases are rejected by their schemas and, for committed captures, by the processor's own validation.
- Rebuild equals incremental, idempotence by `capture_id`, edge cases of each rule, configuration, the command line and the loop (a subprocess with a health check and a graceful stop), and a capture read from a real `capture/` archive file end to end.

### Mutation check

`python scripts/mutation.py` breaks each rule in the source in turn (a reception exactly the window old deleted, the cutoff taken on the wrong side of now, a batch without its row bound, a packet a reception in the window refers to deleted, an outcome of a kept reception deleted, the hourly rebuild wiping aggregates older than the window, a dry run that deletes, a pass that never runs or gives no space back; TRACE's path byte left out of the identity, the route in the identity, oversize payloads and the reserved hash mode accepted, RSSI 0 kept, a widened device-time window, a case-sensitive origin check, own transmissions not filtered, each part of the duplicate rule dropped, the packet seen only after the duplicate check, retained before stub, progress committed apart from its output, `capture_id` uniqueness dropped, null observers folded, a rebuild that differs from the incremental result, an unknown adapter defaulting, and in the map projection an older or equal advertisement becoming current, an unverified advertisement recorded, a bad key verifying, last heard moving back, the observer of a hearing lost, a replay ranked again, the clock-reset margin and its boundary, a newer advertisement without a position not withdrawing it, an undecodable advertisement not counted as a reception, each decoding limit, duplicates counted as hearings, TRACE SNR bytes stored as a path, the path bytes or their hash size lost, and the backfill counting a duplicate report, and more) and requires the tests to fail. A control run of the unmutated tree comes first; every edit is checked to have changed its file and is restored and compared afterwards.

## Parity with another implementation

[`scripts/parity.py`](scripts/parity.py) runs one input set through the public capture archive and this processor, and compares the result with another implementation's result for the same input, field by field.

```sh
python scripts/parity.py run tests/parity/input.json --out public.json
python scripts/parity.py compare public.json reference.json --report diff.json
```

- **Input** (`mecon-parity-input/1`): the source adapters, the archive's stub limit, and a list of messages. Each message is a capture document plus a `seq`. Only made-up or approved input belongs in it.
- **Output** (`mecon-parity-output/1`): one record per message, with the outcome (`reception`, `skipped`, `failed` or `capture_rejected`) and its reason. A reception also carries its packet, packet id and type, observer, `received_at`, device time, RSSI, SNR, hop count and route type. The packet is named by the `seq` of that packet's first reception, so two implementations that group receptions alike agree whatever their packet ids.
- **Comparison:** every field of every message. A message one side lacks is a difference. `received_at` is compared as an instant to the millisecond, numbers as numbers, and `packet_id` only when both sides give one. A damaged file is refused (exit 2), never read as agreement. Any difference exits 1.

The other side's output comes from its own exporter in the same format, so the harness never connects to it. The tests pin the public output for the synthetic input set ([`tests/parity/`](tests/parity/), written by `make_input.py`) to `expected-public.json`. They plant one difference of each kind in a fake reference output and require it to be reported on its message and field. No comparison with the reference Backend has been run yet.

## Known limits

- Numbers: a numeric string is read with `float`, so a string that overflows (`1e999`) reads as null, as does any non-finite number. Whitespace around a numeric string is ASCII whitespace.
- The duplicate check reads the store for earlier receptions of the packet (indexed by packet and source); it is not measured under load.
- One processor per store file; the store is not meant to be shared.
- The input is a single archive file; there is no multi-archive merge. A source with no configured adapter holds up everything after it until it is configured.
- Retention deletes receptions, packets and outcomes older than the window (see [Retention](#retention)); aggregates, advertisements and hearings are kept. There is no export; no reads API in the processor itself. Those belong to other contracts; the Reader facade ([`reader-backend/`](../reader-backend/README.md)) reads the store on read-only connections to serve the observation projection.
