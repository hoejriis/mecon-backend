# Raw capture append, version 1 (draft)

How a capture producer (the [observation ingester](../../observation-subscription/v1/README.md), or the device path for eligible reception reports) hands raw messages to the **archive**, and what the archive answers. A raw capture is the message as received: its bytes unchanged, where it came from, when it arrived. Parsing, normalization and deduplication happen downstream, from what the archive has committed.

**Status: draft, version `1.0.0-draft.4`.** The text is derived from a Backend's raw-first capture. Statements marked **(observed)** describe that implementation today and are SHOULD here; section 7 lists where it falls short. The fixtures are synthetic. Section 8, the inbox and the flush rule, was accepted with ADR-025 (owner, 7 December 2026); it is a target and is not built.

| File | What it is |
| --- | --- |
| `README.md` | This contract. |
| `schemas/capture.schema.json` | JSON Schema for one capture. |
| `schemas/append-request.schema.json` | JSON Schema for one append (a bounded batch). |
| `schemas/append-result.schema.json` | JSON Schema for its result. |
| `schemas/counters.schema.json` | JSON Schema for the archive's counters. |
| `fixtures.schema.json` | JSON Schema for the fixtures. |
| `fixtures/A-committed-batch.json` | Fixture A: a batch committed whole, a retained copy among it. |
| `fixtures/B-one-malformed-one-oversized.json` | Fixture B: one malformed capture rejected alone, one oversized capture committed as a stub; the rest commit. |
| `fixtures/C-storage-unavailable.json` | Fixture C: storage unavailable; nothing committed. |
| `fixtures/F-arrived-stubbed-and-undecodable.json` | Fixture F: a capture that arrives as a stub is committed as one; a payload that does not decode and a topic with no UTF-8 encoding are rejected alone. |
| `fixtures/D-counters-after-a-b-c.json` | Fixture D: the counters after A, B and C. |
| `fixtures/E-invalid.json` | Fixture E: documents the schemas reject, among them an append of 5,001 captures. |

`npm test` in `contracts/` validates every schema and fixture, replays the rules below on fixtures A to D, and fails on a schema or fixture file this README does not reference.

---

## 1. A capture

`schemas/capture.schema.json`. A capture has:
- `source`: the source identity;
- `topic`;
- `payload_b64`: the payload bytes exactly as received; or, from a producer that bounds what it keeps (the [subscription profile](../../observation-subscription/v1/README.md), section 4), `stub`: the size and content hash of a payload over that bound, without its bytes;
- `retained`: the broker's stored copy, delivered at subscribe time;
- `received_at`: the receiver's clock at arrival, UTC, with milliseconds.

- `received_at` is stamped **at arrival**, not when the capture is written. **(observed)**
- An observation time that a payload carries is a different thing, read downstream, and never replaces `received_at`.
- A retained capture is stored and flagged, never dropped. Downstream does not treat it as a live observation.
- Two identical receptions are two captures: capture does not deduplicate. **(observed: deduplication happens in normalization, except a short window that skips copies a federation peer already replicated.)**

## 2. An append

`schemas/append-request.schema.json`: a `batch_id` the caller chooses and 1 to 5,000 captures. (Draft 3 allowed at most 500. An archive that conforms to draft 3 refuses more, so a producer sends no more than its archive accepts.)

- The archive checks each capture against `capture.schema.json`, and also that `payload_b64` really decodes as base64 (the pattern alone admits strings that do not) and that `topic` is valid Unicode with a UTF-8 encoding (the content hash needs one).
  - One that fails is **rejected alone**, with its index and the reason `malformed`.
  - It never fails the batch.
- A valid capture whose payload is larger than the archive's limit, `max_payload_bytes`, is **committed as a stub**: every field of the capture, the payload's size and its content hash, but not its bytes.
  - The content hash is SHA-256, as lowercase hex, over the topic's UTF-8 bytes, one zero byte, then the decoded payload bytes. It is the same function an archive uses for every capture, so a stub and a full copy of the same message hash alike.
  - The message is still recorded as received; only its body is not kept.
  - Its index is listed in `stubbed`, and it counts in `committed`.
  - Downstream never parses a stub.
- A capture that arrives as a stub (its producer kept only its size and hash) is committed as a stub as it is, and listed in `stubbed` too. The archive cannot check its hash and does not try.
- The rest are committed **together**, stubs included: after the result says `committed`, they survive a crash.

## 3. The result

`schemas/append-result.schema.json`:
- `storage` is `available`:
  - `committed` + the number of `rejected` entries equals the number of captures;
  - each rejected index appears once and is inside the batch;
  - each `stubbed` index appears once, is inside the batch and is not rejected.
- `storage` is `unavailable`: nothing of the batch was committed (`committed` 0, no rejections, no stubs). The caller still holds every capture and MAY retry the same batch. That is the backpressure signal: a producer that gets `unavailable` buffers, within its own bound, or counts what it cannot keep.

A producer never learns "committed" for a capture that was not.

## 4. Counters

`schemas/counters.schema.json`. These are totals since the archive started, except `buffered`, which is a level:
- **Acceptance** is the moment the archive can no longer answer `unavailable`. For an archive that writes the batch before it answers, that is its commit.
- `received`: counted at acceptance, so every capture of every batch the archive accepts is counted, and never taken back.
  - An append the archive cannot take (storage unavailable, before or during its write) is answered `unavailable`, is never accepted, and stays with the caller: it counts in `unavailable_batches`, not in `received`.
- `committed`, `rejected` and `stubbed`: counted when the archive answers `available` for the batch. An archive that accepts at its commit counts all four in one step.
- `stubbed`: of `committed`, the captures stored as a stub. It is never more than `committed`.
- `buffered`: **the number** of captures accepted and not yet answered, at this instant. It rises at acceptance and falls at the answer. An archive that accepts at its commit reports 0: the lag before it belongs to its producer, which reports its own.
- `dropped`: captures the archive accepted and then lost while it kept running, for example by an archive that sheds its own buffer under pressure. A conforming archive that never drops reports `dropped` 0. Captures a producer sheds from its own buffer are the producer's to count (section 3), never the archive's, so two producers' losses never mix.
- `oldest_buffered_ms`: how long the oldest buffered capture has waited, which is the lag. It is null when nothing is buffered.

At **every instant**, `received = committed + rejected + buffered + dropped`.

Counters start at zero with the archive, so a crash's loss is never counted in them. A capture lost to a crash was accepted but never answered, and the producer sees that as an append with no result, which it treats like `unavailable`: it still holds the batch.

## 5. The fixtures' rules

The validator checks:
- **A to C and F:** each result is consistent with section 3, and with its own request: the right `batch_id`, exactly the captures that fail the schema or the checks of section 2 rejected as `malformed`, and exactly the valid captures that arrived as a stub or are past the fixture's `max_payload_bytes` listed in `stubbed`.
- **D:** the counters after A to C have all been answered (nothing in flight, so `buffered` 0) equal what their results add up to under section 4, and the identity holds.

## 6. Budgets

Capture bursts must not delay device control or user requests. An archive holds its write lock briefly per batch (observed: chunks of 100 rows, each one transaction, flushed every second). Under section 8 (proposed), a capture is committed within about 5 seconds of arrival instead of about one second, and the archive is an inbox no other writer shares. Measured budgets for a host are set when a block moves, not here.

## 7. Gaps in the observed implementation

- The append is fire-and-forget. The producer learns nothing, and a failed write is logged, not answered.
- A failed chunk is retried row by row. A row that fails again is lost with no counter.
- A full in-memory buffer (5,000 rows) writes through synchronously on the receiving thread instead of answering `unavailable`.
- There is no payload size limit, no counters beyond a total row count, and no lag figure.
- A hard crash loses the in-memory buffer, at most about a second of captures.

## 8. The inbox and the flush rule (ADR-025)

**Accepted with ADR-025 (owner, 7 December 2026). Target, not built.** The capture implementation in this repository flushes about every second, at most 500 captures per commit, into one archive file.

**The inbox.**
- The archive is an **inbox**: append-only, with exactly **one per receiver**. A receiver is one writer process. Nothing else writes to its inbox, and the inbox shares no database file, and so no write lock, with the application or with another receiver.
- Rows are never changed after commit. The only removal is retention (below).
- The inbox is a series of **time-split files**: one file per UTC day, chosen by `received_at`. The writer writes only to the file of the current period. An earlier file is closed and never written again.
- `capture_id` runs on **across files**: the first capture of a new file has a higher `capture_id` than the last of the file before. So one number orders the whole inbox.
- **Retention is a file delete.** A file is deleted once every capture in it is older than the Deployment's retention for observations, the Instance Admin's observation retention setting (90 days by default, owner, 29 December 2026; it was 365). So a capture is kept at most one file period longer than retention. A file is never deleted while it holds a capture past a reader's cursor (below): unprocessed captures are not removed by retention.

**The flush rule.**
- A producer flushes its buffer to the inbox about **every 5 seconds or at about 5,000 captures, whichever comes first**.
- When more than 5,000 captures are buffered, the next flush follows at once, without waiting for the interval.
- **One flush is one append and one durable commit.** The commit survives a power loss once it returns: in SQLite terms, write-ahead logging with a full sync. A flush is never split into several commits, and two flushes never share one.
- A producer's buffer bound is larger than one flush, so a full flush does not shed captures while it commits.
- **What a crash loses.** A capture the inbox has answered `available` for is never lost. A crash loses only what is still in the producer's buffer: at most about one flush interval, about 5 seconds, of messages, plus anything held while the inbox could not be written. Broker captures are QoS 0, which is best effort already.

**What a reader of the inbox may assume.** The reader is the processor ([observation processing](../../observation-processing/v1/README.md), section 10).
- **Committed rows only.** A reader never sees a capture of a flush that has not committed, and never sees part of a flush.
- **In order.** Captures are read in `capture_id` order. Because the inbox has one writer and each flush commits whole, a capture committed later always has a higher `capture_id` than every capture a reader has already seen. A reader never finds a new capture below its position.
- **A resumable cursor.** A reader's position is the last `capture_id` it has taken. It reads the captures above it, across file boundaries, and resumes there after a restart. The inbox stores no reader position; the reader stores its own.
- A capture that retention has removed is gone. A reader that has fallen behind retention is not protected by the cursor; the rule above keeps unprocessed files instead.

**Checked by the fixtures:** the append bound of 5,000 (fixture E). **Not checked yet**, and listed as validator follow-ups: the flush trigger by time and by count, one commit per flush, the order and the cursor across files, and retention as a file delete. Each needs a new fixture kind and validator code.
