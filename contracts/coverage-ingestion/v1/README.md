# Coverage ingestion and federation catch-up, version 1 (draft)

How mobile coverage observations reach a full Backend, and how the full peers of one Deployment converge on the same raw records. Three entry points: a **native** MECON client that uploads on its own and retries durably; an **unmodified third-party mapping app** (MeshMapper) whose custom HTTP forwarding feeds a compatibility route; and the **stateless Cloud Proxy** that forwards both upload routes without keeping anything. One federation read, between same-Deployment peers only.

**Status: draft, version `1.0.0-draft.2`.** Draft 2 adds group commit (section 4.1) and the storage layout of section 7.7, both accepted with ADR-025 (owner, 7 December 2026); they change no answer a client sees. Interface and synthetic conformance only. No Backend serves it: nothing in `capture/`, `reader-backend/` or any other directory implements it, and the only code that runs the cases is a fake Deployment in `contracts/`. Statements marked **(verified)** were read in the pinned upstream files of section 5.1; statements marked **(inferred)** were not, and say what they rest on. The fixtures are synthetic: every coordinate, key and identifier is made up.

| File | What it is |
| --- | --- |
| `README.md` | This contract. |
| `openapi.yaml` | The native upload, the compatibility route and the federation catch-up, with every schema. |
| `rules.json` | The numbered rules the cases exercise (section 11). |
| `cases/cases.schema.json` | JSON Schema for the case files. |
| `cases/world.json` | The made-up world the cases run in: two Deployments, four peers, their sources and credential handles. A handle names a credential the fake knows; it is not a secret. |
| `cases/ingestion.json` | 20 cases: credentials, consent, attribution, isolation, bounds, partial acceptance, durable acknowledgment, backpressure, failover duplicates, offline replay, native item rules, retention, the contact key, credential scope, who reads, tombstone retention. |
| `cases/adapter.json` | 10 cases: the compatibility route and the mapping of every upstream item type. |
| `cases/federation.json` | 11 cases: pages, cursors, convergence, tombstones, source retirement, retention, conflicts. |
| `fixtures/native-request.json` | A native batch of four observations. |
| `fixtures/native-response.json` | Its answer. |
| `fixtures/native-response-partial.json` | An answer with a rejected item and a duplicate. |
| `fixtures/adapter-request-mixed.json` | A forwarded batch with one item of every upstream type, built from the pinned upstream field list. |
| `fixtures/adapter-response-mixed.json` | Its answer. |
| `fixtures/adapter-request-edge.json` | A forwarded batch with an unsupported type, a bad position, an altitude with no reference, a null echo and a field this version does not know. |
| `fixtures/adapter-response-edge.json` | Its answer. |
| `fixtures/federation-page.json` | A catch-up page of records. |
| `fixtures/federation-page-last.json` | The last page: a tombstone and a source retirement. |
| `fixtures/error-401.json`, `error-403.json`, `error-410-cursor-expired.json`, `error-413.json`, `error-429.json` | Error bodies. |

`npm test` in `contracts/` lints the document, checks every request fixture against its schema, checks that every response fixture is exactly the body its case produces, and replays all 41 cases against the fake Deployment (`coverage-ingestion-reference.mjs`). It fails on a rule, an error code or an item reason that no case asserts, on a case that proves nothing, and on a fixture that no operation references. `scripts/gen-coverage-ingestion-fixtures.mjs` rewrites the response fixtures from the cases; `scripts/mutation-coverage-ingestion.mjs` breaks the fake and the checks one rule at a time and requires a test to fail for each.

---

## 1. Scope

**In.** Raw coverage observations: where an observer was, when, on which radio preset, and which repeaters it reached or heard, with the measurements the radio reports. Credentials, consent, attribution and revocation of the sources that upload them. Bounded, partially accepted, durably acknowledged uploads; stable identifiers; deduplication across retries and across endpoints. The same-Deployment catch-up that makes full peers converge on the same eligible raw records. Retention and deletion tombstones.

**Out.** Aggregation, tiling and rendering of coverage. Public publication of any coverage (a separate contract with its own consent and filtering, ADR-014: nothing here is a path to the anonymous projection). Sharing between Deployments (off by default; no mechanism is defined here). The federation of application state (accounts, credentials, consent records) between peers; this contract states what it needs from it in section 7.6. The Proxy's tunnel protocol. Any core Backend implementation.

**Never carried.** Message content, decrypted or not; packet bytes; a path, route, hop or relay; a transmitter's position (an observation's position is the observer's). A field that looks like content is rejected on the native route and ignored, never stored, on the compatibility route (`no-content`).

Coverage is standard in every full Backend and is stored in its own coverage database, apart from the application database (ADR-024). Each full peer owns its copy; peers exchange events, never database files (section 7).

## 2. Roles

| Role | Credential kind | Route | Delivery |
| --- | --- | --- | --- |
| Native MECON client | `native` | `POST /api/coverage/v1/observations` | Keeps its own outbox, retries the same batch with the same identifiers until the Backend answers durably, drops from the outbox exactly what was acknowledged. Independent of any third-party service. |
| Unmodified MeshMapper app (custom API endpoint) | `adapter` | `POST /api/coverage/v1/forward/meshmapper` | **Best effort, and it depends on that app.** The app forwards a batch once, after its own upload succeeded, and does not retry (section 5.1). A supported production source, not a reliable one. |
| Cloud Proxy | none | the two routes above | Passes the Backend's answer on. Stateless: no queue, no retry, no payload or credential logging. It answers success only by passing on the Backend's own success, so a 2xx always means durable acceptance (`durable-ack`). |
| Full peer | `peer` | `GET /api/coverage/v1/federation/events` | Reads another peer's events in pages. Never through the Proxy. |

A MECON client never needs the third-party cloud, and the compatibility route never requires the third party to know it exists: the user points the app's custom endpoint at it (section 5.5).

## 3. Credentials, consent, attribution, isolation

**Source.** A source is the party whose observations these are: a person's phone, a fleet's device. It has an owner (a user), a scope (`user`, `fleet` or `global`), for a fleet source the fleet, a `contact_opt_in` setting (section 5.3) and a consent record (below). It has a `source_id` (`src_` and 16 hex digits) that is stable across credential rotation and is set by the Backend, never by a client. The source of every record is the source of the credential that delivered it (`attribution`). A native item that names a source is rejected `unknown_field`; a forwarded item that names one is ignored and listed.

**Who creates a credential (`cred-scope`, ADR-008).** A user creates one for their own source; the owner of a fleet creates one for a source of that fleet; an Instance Admin creates one for any source and is the only one who may for a global source. Nothing else may. For a user's own source the minting interface is the Reader API's ("Native coverage credentials", `reader-api/v1`); nothing here defines the token format, nor how a fleet owner or an Instance Admin creates a credential.

**Credentials.** An ingestion credential is scoped: one source, one Deployment, one kind. A native credential works on the native route only and an adapter credential on the compatibility route only (`cred-kind`); a peer credential reads catch-up only. A credential made for the compatibility route is the value a user types into the third-party app as its API key; it is a bearer secret in a header of an app that shows it to its user, so it is revocable at once and worth nothing elsewhere. Nothing here defines the token format; a handle in the cases stands for a credential the fake knows.

**Revocation.** A revoked credential is refused at once with 401 `credential_revoked`; a client that gets it stops retrying that credential and tells its user. Data the credential already delivered stays unless the source also withdraws consent with deletion (section 7.4). A peer that has not yet learned of a revocation still honours the credential: the bound on that lag is the application-state federation's and is not defined here (section 12).

**Consent.** A source with no consent, or with consent withdrawn, is refused with 403 `consent_required` or `consent_withdrawn` and nothing is stored (`consent`). **The consent record (`consent-record`).** A source is accepted only after a consent record exists for it, made separately for each source before its first record is accepted. It is a `ConsentRecord` (`openapi.yaml`): the `source_id`; `granted_by`, the account of the person who holds the source and consented; `granted_at`; `notice_version`, the identifier of the notice they saw, so what was agreed to can be shown later; `scope`, always `deployment_storage` (storage in this Deployment only, never sharing with another Deployment or publication); and once withdrawn `withdrawn_at` and whether it was `withdrawn_with_deletion`. How the holder of a user's own source gives and withdraws consent is the Reader API's ("Native coverage credentials", `reader-api/v1`); the record it makes is this one. Withdrawing consent stops future uploads; withdrawing it **with deletion** retires the source for good (`fed-source-retire`): its records are deleted on every peer, no later record of it is accepted, and a new consent is a new source.

**Same-Deployment isolation.** A credential, a record and a catch-up belong to one Deployment. A credential of another Deployment is unknown to this one (401 `unauthenticated`, not a hint that it exists elsewhere), and nothing a Deployment stores reaches another (`isolation`). Sharing coverage across Deployments is off by default and nothing here enables it.

## 4. The native route

`POST /api/coverage/v1/observations` with `Authorization: Bearer`. A body is `{"observations": [...]}`.

**Item.** One observation: `observation_id`, `kind` (`tx`, `rx`, `disc`, `trace`, `defer`, `scopes`), `captured_at` (Unix seconds), `position`, and the optional `radio`, `external_antenna`, `noise_floor_dbm`, `tx_power_w`, `altitude`, `contact_prefix`, `zone_code`, plus the fields of its kind (`heard`, `node` or `none_heard`, `held`, `scopes`). It is exactly the stored record without `source_id`, `origin` and `evidence`, which the Backend sets. Unknown fields are rejected so a version never silently drops one (`native-strict`). `defer` and `scopes` carry no measurements.

**Identifier.** `n_` and 32 lower-case hex digits: 128 random bits the client makes when it records the observation and keeps with it in its outbox. It reveals no order and no count. A retry, a replay after an offline period and a send to another endpoint carry the same one, so the Backend stores it once (`dedup`).

**Bounds.** At most 200 observations and 262144 bytes per request. One over is 413 `batch_too_large` or `payload_too_large` and nothing in the request is stored (`batch-bound`). An empty batch is 400 `empty_batch`; any other body is 400 `bad_request` (`batch-shape`). The values are the contract's, not configuration; a Proxy's own `max_upload_body_bytes` must be at least 262144 for this route.

**Partial acceptance.** Each item is judged alone. The answer is 200 with one result per item, in order: `accepted`, `duplicate`, or `rejected` with a `reason` and `retryable: false` (`partial-acceptance`). A rejected item is permanent: the client drops it and may tell its user; resending it unchanged fails the same way. Reasons are listed in the `ItemResult` schema.

**Durable acknowledgment.** `"durable": true` in a 200 means every `accepted` and `duplicate` item is committed on the peer that answered. The client removes exactly those from its outbox. A request the peer cannot commit is 503 `storage_unavailable` with `Retry-After`, nothing stored, and the same batch is accepted once storage is back (`durable-ack`). The commit of one request is one transaction: all of its accepted items or none.

**Retry and backpressure.** The client keeps order, retries with exponential backoff and jitter, honours `Retry-After`, and sends the same batch with the same identifiers. 429 `rate_limited` and 503 are retryable and store nothing (`backpressure`). 502 `outcome_unknown` and 504 `upstream_timeout` come from a Proxy that lost the request after sending it: the client does not know whether it was stored and sends it again, which is safe because duplicates are decided by identifier. 401 `credential_revoked`, 403 and 413 are not retried unchanged.

**Failover.** A client that knows several endpoints of one Deployment (ADR-023) may send the same batch to another after a failure. The identifiers make the second send a `duplicate` on a peer that already has the records, and the federation makes the records converge on the one that did not (`dedup`, `fed-convergence`). It never sends one batch to two endpoints at once.

**Offline replay.** A record captured while offline is uploaded later with its original `captured_at`. It is accepted while it is inside the Deployment's retention and no more than 300 seconds in the future; outside retention it is rejected `expired`, beyond the skew `time_in_future` (`offline-replay`). The client's outbox bounds are its own.

**Position and time.** WGS84 decimal degrees in range; exactly 0,0 is refused. `captured_at` is not before 2020-01-01.

### 4.1 Group commit (ADR-025)

**Accepted with ADR-025 (owner, 7 December 2026). Target, not built.** It changes when a reply is sent, never what it means.

- **One shared durable write.** Requests that arrive close together, on either upload route, share one durable write to the coverage database. A request joins the open group once its items are judged (section 4, partial acceptance).
- **At most 1 second of waiting.** A group's write starts no later than 1 second after its first request joined it, or earlier when the group holds 5,000 items. So a request waits at most 1 second for its write to start. Both numbers are draft values.
- **The reply still waits for durability.** A request's 2xx reply is sent only after the group's write has committed with a full sync. `durable: true` keeps its meaning exactly (`durable-ack`).
- **A failed group write fails every request in it.** Each answers 503 `storage_unavailable` with `Retry-After`, and nothing of any of them is stored. No request in a group is accepted while another in the same write fails: there is no partial acceptance across a group. Per-item rejections of section 4 are decided before the write and are unchanged.
- **Only storage fails a group.** Items are judged before they join, so one request's bad item can never fail another request's write.
- **Identifiers in one group.** When two requests in one group carry the same identifier, the first to join is `accepted` and the later one `duplicate`, as if they had been written one after the other (`dedup`).
- **Retry is unchanged.** A client retries a 503 with the same batch and the same identifiers, as in section 4. The Backend does not retry a failed group write on its own behalf.
- **Backpressure is unchanged.** A Backend that cannot take more requests into a group answers 429 `rate_limited` or 503, and stores nothing (`backpressure`).

A client cannot tell a group write from a single one, and needs no change.

## 5. The compatibility route for an unmodified MeshMapper app

### 5.1 What was read, and where

Pinned to exact commits. Raw file content at these commits was fetched and read; the SHA-256 of each is recorded so a reader can check they read the same bytes.

| File | Commit | SHA-256 of the file |
| --- | --- | --- |
| `MeshMapper/MeshMapper_Flutter_App` `docs/CUSTOM_API_ENDPOINT.md` | `bc1b8d6a95a0bf068fea655981c95df378c07e06` (default branch `dev`, 2026-11-27) | `43f1b2b01b6754d7db88934335da1d2aa6bce99bf1d735dc3aca4cad833580bb` |
| `MeshMapper_Flutter_App` `lib/services/custom_api_service.dart` | same | `fa32aa1b584462684921560ad3b8d4deb7d3e2342de977f0edab23103093b40a` |
| `MeshMapper_Flutter_App` `lib/models/api_queue_item.dart` | same | `223afb55a6a52648643746b373f9233e4cad48e6b0e7956a1a855b50e03938be` |
| `MeshMapper_Flutter_App` `lib/services/api_queue_service.dart` | same | `97378767b6166f60700109bc3970c4e8b21b13b3d1f3390d3183fa6ec7d8769c` |
| `MeshMapper_Flutter_App` `lib/screens/settings/api_endpoints_settings_page.dart` | same | `0c8e7a91de5a30d058bd910715dae46db245f9c7a2088737e223693ac0beb011` |
| `MeshMapper/MeshMapper_Wiki` `docs/app_third_party_api.md` | `7334cf25d1dd77b6de1750e361df17720876da41` | byte-identical to the Flutter app's `CUSTOM_API_ENDPOINT.md` above |

The app's `main` branch (`8afc175739d29587b3bd6bfb5a1d7dff0a7d7577`, 2026-11-11) was also read: the item model, the queue service and the endpoint guide are byte-identical to `dev`; the only difference in the forwarding service is that `dev` skips forwarding while the app runs against its development server.

**Not read: the third party's server contract.** The file the task names, `MeshMapper_Server` `docs/APP_API.md`, is not public: the repository answers 404 to the anonymous and to the authenticated API alike, and none of the organization's four public repositories lists it. The app's own source cites it (for the altitude contract, scope discovery and a request brake), so this draft knows the **forwarded** format from the app's endpoint guide and code, and knows nothing about the third party's own server API beyond what those cite. No claim here depends on the server's contract. A claim about what the upstream *server* accepts or answers would be unverified, and none is made.

**Verified from the pinned files:**

- The forward is `POST`, `Content-Type: application/json`, body `{"data": [ping, ...]}`, header `X-API-Key` (custom_api_service). The MeshMapper key and session identifier are never included (guide, code).
- It is fire and forget: `_doForward` is not awaited, never throws, has a 10-second timeout, logs the status and does not retry; a 4xx, a 5xx, a timeout or a network error becomes a throttled message in the user's error list (custom_api_service, guide).
- It is called once per successful MeshMapper upload, with exactly the uploaded items: after the live queue's batch uploads, and once per 50-row chunk of an offline session upload; a failed upload and every chunk after a failed chunk are never forwarded (api_queue_service). The queue batch size is 50 and its retry limit 5, which are the app's own upload to MeshMapper and say nothing about forwarding.
- The URL must be `https` (settings page); `http` is refused when the user types it. A configuration link `meshmapper://custom-api?url=<host/path>&key=<key>` fills both fields after the user copies it and imports from the clipboard; `https://` is prepended to `url` (settings page, guide). The link scheme is deliberately paste-only.
- Before forwarding the app adds `contact` (the first 8 hex digits of the device's public key, only when the user keeps "Include Contact Key" on) and `iata` (the zone code), removes `auto_mode`, and removes `altitude`, `altitude_ref` and `altitude_acc` from any item whose reference is not `msl` or `ellipsoid` (custom_api_service).
- The item fields of each type, their optionality and which type carries which, and the `DISC`, `TRACE`, `DEFER` and `SCOPES` packings (api_queue_item `toApiJson`, which agrees with the guide field by field).
- An offline session's `iata` is the zone of the upload, for the whole chunk, not where each ping was recorded (guide).

**Documented upstream, not independently confirmed in code (inferred from the guide):** that a `DEFER` or a `SCOPES` is unverified by MeshMapper and may be discarded by it after the batch is accepted; that a repeater identifier is 2, 4 or 6 hex digits (8 is possible) following the user's path-bytes setting; that a discovery's repeater identifier is the first characters of its public key. The guide says some identifiers are upper-case; the item model's comment and the guide's own trace example use lower-case, so this draft accepts either and stores upper-case.

### 5.2 Identifier derivation

A forwarded item carries no identifier. The Backend derives one, `a_` and the first 32 lower-case hex digits of SHA-256 over the UTF-8 text made by joining these eight fields with `|`, in this order:

1. the literal `coverage-adapter-v1`;
2. the `source_id`;
3. `type`, as sent (`TX`, `RX`, `DISC`, `TRACE`, `DEFER`, `SCOPES`);
4. `timestamp`, as the decimal text of its integer value (no sign, no leading zeros, no exponent, no fraction: a JSON number written `1768762843.0` is `1768762843`);
5. `lat`, six decimals, by the rule below;
6. `lon`, six decimals, by the same rule;
7. `radio_freq` **exactly as sent**, the string with no parsing, case change or re-spelling, or the empty string when absent (`910.525,62.5,7,5` and `910.5250,62.5,7,5` are two items);
8. the item's identifying field: `heard_repeats` for `TX` and `RX` (upper-cased), `repeater_id` and `public_key` joined by `:` for `DISC` (both upper-cased), `repeater_id` for `TRACE` (upper-cased), `held` for `DEFER`, `public_key` for `SCOPES` (upper-cased).

**Six decimals, independent of language.** A coordinate is a JSON number, read as an IEEE 754 binary64 value. Take that value's exact decimal expansion and round it to six decimals, **a tie going to the even last digit**: the result of `printf("%.6f")` in C and `'%.6f' % x` in Python, except that `-0.000000` is written `0.000000`. A tie can occur only when the value is an odd multiple of 1/128 (an exact decimal ending in 5 at the seventh place), and there it differs from the common `toFixed` of ECMAScript, which rounds a tie up: 0.0078125 is `0.007812` (not `0.007813`), 0.0234375 is `0.023438`, and -0.0078125 is `-0.007812`. A negative value that rounds to zero (`-1e-7`) is `0.000000`, where `%.6f` would give `-0.000000`; that is the one place the rule departs from `%.6f`. The sign is written for other negative values, a leading `0` for a value below one, and the integer part has no padding. The reference implements the tie with integers (`fixed6`), not with `toFixed`.

Rounding is deliberate: two positions closer than half a millionth of a degree (about 0.1 m) are one place, so a second forward that differs only in the seventh decimal is a duplicate. `contact`, `iata`, `power`, noise floor and the antenna are not in the text, so a user who turns "Include Contact Key" off, or a second forward of the same item, does not make a second record. Two different receptions in the same second at the same place by different repeaters do (`adapter-stable-id`). The source is in it, so two sources never collapse into one.

The test file pins three values computed by a second implementation (a few lines of Python with `hashlib` and its own `'%.6f'` formatting, not committed): the tie item, the same item at `0.007812` and `0.023438` (the same identifier), and a transmit item with a negative tie and a radio preset, and an item at latitude `-1e-7` (the same identifier as latitude 0). Cases `adapter-03` and `adapter-10` pin them as well.

### 5.3 Mapping

The route accepts exactly the upstream request: `{"data": [...]}`, 1 to 50 items (`adapter-envelope`; more is 413 `batch_too_large`). It answers 4xx only for the whole request (credential, consent, shape, size, rate) and 200 with a result per item for everything else, because the app shows every 4xx to its user as an error and ignores the body. An item with a `type` this version does not handle is `ignored` and the request still succeeds, as the guide asks of an endpoint.

| Upstream type | Stored `kind` | Evidence class | What is stored |
| --- | --- | --- | --- |
| `TX` | `tx` | `coverage` | position, time, `heard` (the repeaters that echoed, possibly none), radio, power, antenna, noise floor, altitude |
| `RX` | `rx` | `coverage` | as `TX` with exactly one `heard` |
| `DISC` | `disc` | `coverage` | a `node` (short identifier, `REPEATER` or `ROOM`, full key, local and remote SNR, local RSSI), or `none_heard` for a failed discovery |
| `TRACE` | `trace` | `coverage` | a `node` (short identifier, the readings the app sent) |
| `DEFER` | `defer` | `deferred` | position, time, radio, `held` (`tx` or `disc`). **Not evidence of coverage:** it records that the app held a ping because it believed the square was covered. Never counted as coverage, never shown as a measurement. |
| `SCOPES` | `scopes` | `repeater_report` | the repeater's key and the scope names as sent. A fact about a repeater, unverified, never coverage. Position is where the discovery was made. |

| Upstream field | Stored as | Rule |
| --- | --- | --- |
| `lat`, `lon` | `position` | WGS84, in range; 0,0 refused. It is the observer's position, never a transmitter's. |
| `timestamp` | `captured_at` | Integer seconds, from 2020-01-01, at most 300 s in the future. |
| `radio_freq` | `radio` | `freqMHz,bwKHz,SF,CR` parsed to four numbers; malformed is rejected `bad_radio_preset`; absent is absent (`measurements`). |
| `power` | `tx_power_w` | `X.Xw` parsed; `null` is absent. |
| `external_antenna` | `external_antenna` | Boolean; absent on `DEFER` and `SCOPES`. |
| `noisefloor` | `noise_floor_dbm` | Integer in -200 to 0; `null` is absent. |
| `heard_repeats` | `heard` | `id(snr),id(snr)` or `None`. Each `id` is kept as given (upper-cased) with its length in bytes; `null` SNR is an echo with no SNR (the app's own repeater), stored without one; `None` on a `TX` is nothing heard (`heard: []`, still an observation), on an `RX` it is rejected (`heard-repeats`). |
| `local_snr`, `remote_snr`, `local_rssi` | `local_snr_db`, `remote_snr_db`, `local_rssi_dbm` | SNR within -60 to 60. The app sends 0 for a value it could not read: an RSSI of 0 is impossible (it is negative) and is not stored; an SNR of 0 is a possible reading and is stored as sent, so a consumer must not treat a lone 0 SNR as precise (`measurements`). |
| `altitude`, `altitude_ref`, `altitude_acc` | `altitude` | Stored **only with** `altitude_ref` of `msl` or `ellipsoid`. Without one the altitude is dropped (and listed) and the item kept; no reference is ever guessed (`altitude`). |
| `contact` | `contact_prefix` | **Dropped at ingestion unless the source has opted in** (`contact-opt-in`), and listed in `dropped_fields`. Only for an opted-in source, and only when 8 hex digits, it is kept upper-case; otherwise dropped. It is a pseudonymous identifier of a person's device. The native route's `contact_prefix` follows the same rule. |
| `iata` | `zone_code` | 2 to 8 letters or digits, upper-case, dropped when not. For an offline upload it is the upload's zone, not the recording's. |
| `wire_tag`, `ping_counter`, `auto_mode` | not stored | Read and deliberately dropped, and listed as `dropped_fields`. The tag is encrypted for the third party's own matching and means nothing here; the mode stamp is that party's analytics. |
| any other field | not stored | Ignored and listed as `ignored_fields`. Never stored, whatever its name (`adapter-fields`, `no-content`). |

**Short identifiers are not identities (`heard-repeats`).** A repeater identifier of one, two or three bytes is a prefix of a key. With one byte, many repeaters in a Deployment share it. The record keeps the prefix and `id_bytes` and nothing resolves it at ingestion: two echoes with the same prefix are two entries, never merged, and a prefix is never replaced by a node chosen from a directory. Resolution, with a Deployment's known repeaters and the position, is a later processing step that must treat an ambiguous prefix as unresolved. A discovery's key must begin with its short identifier (`discovery`); that is the only place a full key and a prefix are tied together.

**Scope answers (`scopes`).** At most 33 names, each `*` or 1 to 30 bytes not starting with `#`, in the order sent. A longer answer is rejected; the app may have truncated a long answer itself, which the Backend cannot tell.

### 5.4 Delivery semantics, stated plainly

The forwarded copy of a batch is sent once, after the third party accepted the original, by an app on a phone that may be out of coverage, backgrounded or killed. Anything that goes wrong between the phone and this route (no route, a timeout, a 5xx, a Proxy that cannot reach its Backend) is data this route will never receive, and the app will not send it again. This route's guarantee is only the second half: **when it answers 2xx, what it accepted is durable.** A MECON client that needs reliable delivery uses the native route, and a Deployment that wants both runs both. A forwarded `DEFER` or `SCOPES` is unverified upstream and arrives whether or not the third party kept it; here it is stored marked and counts for nothing.

### 5.5 Configuring the app

The user for their own source, the fleet owner for the fleet, or an Instance Admin (`cred-scope`) creates an `adapter` credential for a source and gives its user two things: the endpoint URL, `https://<host>/api/coverage/v1/forward/meshmapper`, and the credential's value as the API key. In the app: Settings, API Endpoints, switch on Custom API Endpoint, accept its third-party data sharing notice, then either type the URL and key or import a configuration link `meshmapper://custom-api?url=<host>/api/coverage/v1/forward/meshmapper&key=<key>` (percent-encode `&`, `+`, `#`, `%`). The app requires `https`, so a Deployment with no public TLS name (a Local-only profile) cannot be reached by it without a Proxy or its own TLS front. The user can switch the endpoint off at any time, and revoke the credential here; both stop delivery.

## 6. Evidence, not coverage

Every stored record says what it is. `coverage` records may be aggregated into coverage by a later step; `deferred` and `repeater_report` records are kept so nothing the source sent is silently lost, and are never counted. A native client may send the same kinds. Nothing in this contract aggregates, smooths or infers a signal where none was heard (no invented RF coverage), and nothing derives a transmitter's location.

## 7. Federation catch-up

### 7.1 Port, events, cursors

`GET /api/coverage/v1/federation/events?after=<cursor>&limit=<n>` with a peer credential of the same Deployment (`fed-credential`). It returns `{events, next_cursor, has_more}`. An event is one of:

- `observation`: a stored record (`Observation` in `openapi.yaml`), identical on every peer for one identifier;
- `tombstone`: an `observation_id` deleted for good;
- `source_retired`: a `source_id` retired for good.

Events carry a `log_seq`, the order of the serving peer's own log (which includes what it learned from other peers, so a peer that cannot reach another still receives its events by relay). The cursor is opaque to the reader and names the position in that log and the log's epoch.

### 7.2 Chunked catch-up

A page holds at most `limit` events (1 to 500, 100 when absent; outside that is 400 `bad_request`) and `has_more` is true until the reader has seen the whole log. A reader that stops mid-way resumes from `next_cursor` and loses nothing (`fed-chunked`). A cursor that is not a cursor is 400 `bad_cursor`; one from a log that was rebuilt (compaction) is 410 `cursor_expired`, and the reader reads again from the start, which applies nothing twice (`fed-cursor`). A joining peer reads from the start.

### 7.3 Deterministic convergence of eligible raw records

A record is **eligible** when it has no tombstone, its source is not retired, and it is inside retention. Peers of one Deployment that have applied the same events hold the same eligible records and the same tombstones and retirements, whatever the order the events arrived in and however often (`fed-convergence`). That is the rule that makes it a property rather than a schedule:

- Applying an event is idempotent. A record already held with the same content is a duplicate.
- Tombstones and retirements only grow. A record that is tombstoned, or whose source is retired, is never stored again, even when a peer that has not heard of the deletion sends it, and a tombstone that arrives before the record wins (`fed-tombstone`).
- Two records under one identifier with different content keep the one with the smaller digest, compared as lower-case hex text, on every peer (`fed-conflict`). The digest is SHA-256 over the record in its **canonical form, RFC 8785 (JCS)**: keys in UTF-16 code unit order, no white space, numbers as ECMAScript writes them (so a float with an integer value, `5.0`, is written `5`, and `4.5` stays `4.5`). The record is hashed whole, source and origin included, but not the log position or any peer-local time. A native client that reuses an identifier for different content meets this. So does a **derived identifier**, and there it is a normal event, not a fault: two forwards of one item that differ in a field the identifier leaves out (the zone code, power, antenna, noise floor, altitude, the DISC readings, the contact key of a source whose opt-in changed in between) carry one `a_` identifier and different content. The smaller digest wins on every peer, so the peers agree, but the winner is an arbitrary one of the two: it is neither the first nor the last received, and the loser's values are discarded, not merged. No reading of "which is right" is implied.
- A peer sends an event for a record only while the record is eligible; a deleted, retired or expired record is not sent, its tombstone is.

The conformance run applies the same event set in 25 random orders with repeats and requires one state. **No blind SQLite replication:** peers exchange these events and nothing else; copying or replicating a coverage database file is not a federation mechanism and nothing here permits it. Raw records converge, not only aggregates.

### 7.4 Retention and deletion

**Retention is at most 365 days** (`retention-max`): a Deployment's operator may shorten it, never lengthen it, and a setting above 365 is treated as 365. A record older than retention is neither sent nor accepted and each peer drops it on its own schedule; there is no event for expiry (`fed-retention`). A deleted record becomes a `tombstone`; a source that withdraws consent with deletion becomes a `source_retired` event and its records go on every peer (`fed-source-retire`). A tombstone or source retirement is kept for the Deployment's retention plus 30 days and then forgotten (`tombstone-retention`): a copy of the record that old is refused as expired, so forgetting the tombstone brings nothing back, and the store does not grow for ever.

### 7.5 Cross-Deployment

Off by default and not defined. A peer credential is bound to one Deployment; a catch-up with another Deployment's credential is 401 (`isolation`).

### 7.6 What this contract needs from the rest

Credentials, sources, consent and revocation are application state and move between peers by the application-state federation, which is not defined here. This contract needs from it that a revocation or a consent withdrawal reaches every peer, and that a `source_retired` event is only issued by a peer that applied the withdrawal. The bound on how long a peer may keep honouring a revoked credential is open (section 12).

### 7.7 Storage layout (ADR-025)

**Accepted with ADR-025 (owner, 7 December 2026). Target, not built.** The coverage database of ADR-024 is the coverage **inbox**: one writer, sharing no database file and no write lock with the application database.

- It is a series of **time-split files**, one per UTC day of when a record was stored. The writer writes only to the current file. A deletion (a tombstone or a retired source) removes the record from whichever file holds it, at once.
- **Retention is a file delete.** A record is eligible only inside retention, whatever file holds it (section 7.4). A file is deleted once every record in it is outside retention. Because `captured_at` is at most 300 seconds after storage, that is at most one file period and 300 seconds after its last record expired. An expired record is never served, sent or read in the meantime.
- A file is never deleted while it holds records the processor has not taken ([observation processing](../../observation-processing/v1/README.md), section 10).
- The federation log, its cursors and its events are unchanged. How the identifier check of `dedup` finds an identifier stored in an earlier file is open (section 12).

## 8. Through the Proxy

The two upload routes are forwarded by the Proxy; the federation route never is. The Proxy answers success only by passing on the Backend's own success, so the acknowledgment of section 4 is the Backend's. It never retries, never queues and answers 502 `outcome_unknown` or 504 `upstream_timeout` when it lost a request after sending it; the uploader sends the same batch again and the identifiers de-duplicate it.

**The compatibility route goes through the Proxy** (decided, section 10). The Proxy contract (`proxy/v1`, `1.0.0-draft.2`) lists both upload routes on its allowlist, passes the `X-API-Key` header unchanged like `Authorization`, and never logs it or any other header, credential or body; its cases forward the compatibility route and check that a marker in the key never reaches the Proxy's log. The federation route is on its never-forwarded list. The key crosses a TLS-terminating Proxy, which ADR-022 accepts for the Proxy in general; it is scoped, revocable and limited to this route.

## 9. Deviations from upstream

Where this contract differs from, or adds to, the third-party forwarded format and its documented behaviour:

1. **No retry, here.** The app never retries a forward; this route cannot change that and states best effort (section 5.4). The native route is the reliable path.
2. **4xx is reserved for the whole request.** The guide expects an endpoint to answer any 2xx and to "ignore any value you do not handle rather than rejecting the batch". Items are judged one by one and the answer says so, but a rejected item is still a 200; a 4xx means the credential, the consent, the size or the shape of the request is wrong.
3. **More is stored than the app's own server would be told to keep, less than it sends.** The encrypted wire tag, the ping counter and the mode stamp are read and not stored (section 5.3).
4. **An altitude without a reference is dropped, the item kept.** Upstream says such an altitude is never sent; this is the defence for an older build.
5. **Evidence is classified.** Upstream calls every item a "ping"; here a deferral and a scope answer are marked and never coverage.
6. **A repeater identifier is a prefix with a length.** Upstream gives an upper-case string; the length in bytes is kept so a short identifier is never mistaken for a full one.
7. **Readings of 0 are not all readings.** An RSSI of 0 is not stored; an SNR of 0 is.
8. **Strictness the source does not have.** Position 0,0, a time before 2020 or more than 300 s ahead, a malformed preset, an SNR outside -60 to 60, a noise floor outside -200 to 0 and a discovery key that does not begin with its identifier are rejected; upstream states none of these limits and they are this contract's.
9. **Identifiers are derived** (section 5.2), because upstream sends none.
10. **A batch over 50 items is refused** (413); upstream says 1 to 50, so this never fires for an unmodified app.
11. **The key is a credential of its own.** Upstream treats the API key as an opaque value the endpoint chooses; here it is scoped to one source, one Deployment and this route, and revocable.
12. **Consent is a precondition.** Upstream has the user's in-app notice; here a source without a recorded consent is refused.
13. **The configuration link is the app's, unchanged;** a Deployment publishes the URL and key the link needs and nothing else.
14. **The contact key is dropped by default.** Upstream sends it unless the user turns it off; here it is stored only for a source that has opted in.

## 10. Decided (2026-12-02)

Policy decided by the owner on 2 December 2026, each stated as a rule. The rule ids are in section 11.

1. **Retention is 365 days rolling, at most.** An operator may shorten it and never exceed it (`retention-max`, `offline-replay`, `fed-retention`).
2. **Tombstones and source retirements are kept for retention plus 30 days** (`tombstone-retention`).
3. **The contact key is dropped at ingestion unless the source has opted in** (`contact-opt-in`). The opt-in is a per-source setting; an opted-in source's key is stored upper-case when well formed.
4. **Credential creation is scoped** (`cred-scope`, ADR-008): a user for their own source, a fleet owner for the fleet, an Instance Admin for any source and alone for a global one.
5. **A separate recorded consent per source comes before its first record is accepted** (`consent`, `consent-record`). Its contents are in section 3.
6. **Raw records are read by the source's owner in full and by the owner of the source's fleet in a coarsened view; no one else reads them** (`read-access`). Public output is not a read of raw records and goes only through the separate publication contract. The reading surface (its routes and authentication) is not defined here; this is the rule any such surface must apply, and the fake applies it to the same records the ingestion cases store. An Instance Admin has no read of raw records; an operator's access to the storage of a Deployment they host is a hosting fact, not a right this contract gives. Nothing else defines coarsening, so it is defined here, exactly:
   - **Position:** latitude and longitude rounded to three decimals (the true position is within 100 m, reported as `precision_m` 100).
   - **Time:** `captured_at` truncated to the start of its UTC hour (`time_precision_s` 3600). No exact time is given.
   - **Removed:** altitude, the contact key, the `observation_id` and the `source_id`. The fleet view shows **no identifier at all** that names the same observer or the same record twice: two records of one phone cannot be joined by an id, across hours or inside one.
   - **Order:** by hour, then position, then kind; never by exact time, so the order does not give back what the cut took.
   - **Kept:** kind, evidence class, the radio preset, power, antenna, noise floor, the repeaters heard and their SNR, and the discovery, trace, deferral and scope fields.
   - **What it still reveals.** That some source of the fleet was within about 100 m of a place during a given hour, how many records there were, and their measurements. Records of one phone within one hour stay close in place and share a radio preset, power and antenna, so a reader can still guess that several nearby records of one hour belong together, and a phone that stays in a place for hours is plainly there. It does not give a route at finer than the hour, an exact time, or an id to follow a person from one hour to the next, but it is not anonymisation: a person who is the only one in a fleet's area at a given hour is still present in the view.
7. **The compatibility route goes through the Cloud Proxy**, with `X-API-Key` passed through and never logged (section 8, `proxy/v1`).

## 11. Rules

Each rule is exercised by at least one case in `cases/`; a rule no case exercises fails `npm test`.

| Rule | Text |
| --- | --- |
| `cred-required` | Every upload and every catch-up needs a credential the Deployment knows; without one the answer is 401 unauthenticated and nothing is stored. |
| `cred-kind` | A credential works only on the route of its kind: native on the native route, adapter on the compatibility route, peer on catch-up. Another route answers 403 wrong_credential_kind. |
| `cred-revocation` | A revoked credential is refused at once with 401 credential_revoked, is never retried by a client, and the data it already delivered stays. |
| `consent` | A source with no consent record, or with consent withdrawn, is refused with 403 consent_required or consent_withdrawn and nothing is stored. The record is a ConsentRecord, made before the source's first record is accepted. |
| `attribution` | The source of a record is the credential's source, set by the Backend. A client cannot name its own source. |
| `isolation` | A credential, a record and a catch-up belong to one Deployment. Another Deployment's credential is unknown, and nothing a Deployment stores reaches another. |
| `batch-bound` | A native batch holds at most 200 observations, a compatibility batch at most 50, a body at most 262144 bytes. One over is 413 and nothing in it is stored. |
| `batch-shape` | An empty batch is 400 empty_batch; a body that is not the route's shape is 400 bad_request. |
| `partial-acceptance` | Each item is judged alone. A rejected item is reported with its reason and never retried; the others are stored; the answer is 200. |
| `durable-ack` | A 200 answer means every accepted and duplicate item is committed. A request that cannot be committed is 503 storage_unavailable, retryable, with nothing stored, and the same batch is accepted once storage is back. |
| `backpressure` | An overloaded Backend answers 429 rate_limited with a wait, retryable, and stores nothing. |
| `dedup` | An observation identifier stored once is stored once: a repeat, a retry or a send to another peer is a duplicate, and peers converge on one record. |
| `offline-replay` | An observation captured long ago is accepted while it is inside retention, which is at most 365 days; one outside retention is rejected expired; one from the future beyond the skew is rejected time_in_future. |
| `no-content` | No message content, packet, path, hop or relay field is accepted or stored. The native route rejects the item; the compatibility route ignores the field and never stores it. |
| `native-strict` | A native item has exactly the documented fields, a well formed identifier, a position and a time. An unknown field, a bad identifier or an altitude without a reference rejects the item. |
| `adapter-envelope` | The compatibility route takes {"data": [...]} and nothing else; an item with an unsupported type is ignored and the request still succeeds. |
| `adapter-stable-id` | An item forwarded without an identifier gets one derived from its source, type, time, position (six decimals, a tie to the even digit), radio preset text and identifying field, so a repeat of the same item is a duplicate and a different item is not. |
| `adapter-fields` | Fields the mapping does not read are ignored and listed; fields it reads and does not keep (the encrypted ping tag, the ping counter, the auto mode) are dropped and listed; neither is stored. |
| `evidence` | TX, RX, DISC and TRACE are coverage evidence. A DEFER is a deferred ping and a SCOPES is a repeater report: stored, marked, never coverage. |
| `heard-repeats` | heard_repeats is parsed to repeaters with their short identifiers kept as prefixes with their length in bytes, an echo with no SNR kept without one, None kept as nothing heard. The short identifier is never resolved to a node. |
| `altitude` | An altitude is stored only with its vertical reference, msl or ellipsoid. Without one it is dropped and the item kept. |
| `measurements` | Radio preset, power, antenna and noise floor are parsed and kept when well formed; null is absent; a malformed value rejects the item; an RSSI of 0 is not a reading. |
| `discovery` | A discovery stores the node, its type and its key; the key must begin with the short identifier; a failed discovery stores that nothing answered. A trace stores its node and readings. |
| `scopes` | A scope answer keeps at most 33 names as sent, each an asterisk or 1 to 30 bytes not starting with a hash sign. |
| `attribution-fields` | The app's zone code is kept as optional attribution when well formed and dropped when not. Its contact key is dropped unless the source has opted in, and kept (upper-case, when well formed) only then. |
| `fed-credential` | Catch-up needs a peer credential of the same Deployment. |
| `fed-chunked` | A catch-up page holds at most the requested number of events (1 to 500); has_more is true until the log is read; a reader can stop and resume from next_cursor. |
| `fed-cursor` | A cursor that is not a cursor is 400 bad_cursor; one from a log that was rebuilt is 410 cursor_expired; reading again from the start applies nothing twice. |
| `fed-convergence` | Peers of one Deployment that have applied the same events hold the same eligible records, whatever the order, with repeats; the reading is by events, never by copying a database. |
| `fed-tombstone` | A deleted record is never sent again and never stored again, even when a peer that has not heard of the deletion sends it, or the tombstone arrives before the record. |
| `fed-source-retire` | Deleting a source retires it for good on every peer: its records go, and no later record of it is accepted. |
| `fed-retention` | A record older than the Deployment's retention is neither sent nor accepted. |
| `fed-conflict` | Two peers that hold different content under one identifier, native or derived, keep the one with the smaller digest of its RFC 8785 canonical form, so they agree. |
| `retention-max` | A Deployment's retention may be shortened below 365 days and is never longer: a setting above 365 is treated as 365. |
| `tombstone-retention` | A tombstone or source retirement is kept for the Deployment's retention plus 30 days, then forgotten; a copy of the record that old is refused as expired, so nothing comes back. |
| `contact-opt-in` | The contact key is dropped at ingestion, on both routes, unless the source has opted in; a dropped contact key is listed in dropped_fields and never stored. |
| `cred-scope` | A user may create an ingestion credential for their own source, a fleet owner for a source of their fleet, an Instance Admin for any source and alone for a global one. |
| `consent-record` | A source is accepted only once a consent record for it exists: who gave it, when, the notice they saw, and that it covers storage in this Deployment only. |
| `read-access` | Raw records are read by the source's owner in full and by the owner of the source's fleet in a coarsened view: positions rounded to three decimals (within 100 m), time cut to the hour, no altitude, contact key, observation identifier or source identifier. No one else reads them, an Instance Admin included. |

## 12. Not defined here, and not verified

- **Revocation and consent propagation.** The bound on how long a peer may keep honouring a revoked credential or withdrawn consent belongs to the application-state federation.
- **Token format, and minting other than a user's own.** Who may create a credential is decided (section 10); the formats are not defined, and the cases use handles. A user's own app obtains a `native` credential through the Reader API ("Native coverage credentials", `reader-api/v1`); how a fleet owner or an Instance Admin creates one for a fleet or global source is not defined.
- **The reading surface** for raw records is not defined; the rules and the consent record are. The interface by which a user's own app gives and withdraws consent is the Reader API's; for a fleet or global source it is not defined.
- **Peer authentication on the wire.** The peer credential stands for mutually authenticated instance keys (ADR-018); the proof is the federation contract's.
- **Reader endpoint behaviour.** How the native client discovers and prefers endpoints is the Reader endpoint contract's (ADR-023).
- **Not run against a live app.** The forwarded fixtures are built from the pinned guide and code; none was produced by running the third-party app, and the fake Deployment is not a Backend. Whether a current release forwards every field as the pinned source does is not established.
- **The third party's server contract** (section 5.1) was not available.
- **Coordinates are stored at the precision sent.** Only a fleet owner's read is coarsened (section 10); the reading surface itself is not defined.
- **Aggregation, tiling and publication** are other contracts.
- **Group commit and the storage layout are not checked by a case** (sections 4.1 and 7.7). The fake Deployment writes each request on its own and has no files. A case needs new steps in the fake and its validator: requests held in one group, a failed group write, and a file past retention. These are follow-ups.
- **Finding an identifier across time-split files** (section 7.7): whether a small identifier index is kept beside the files is not settled.
- **The group values** (1 second, 5,000 items) are draft values, not measured.
