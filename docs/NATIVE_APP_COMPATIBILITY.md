# Native app compatibility

The contracts a native MECON client uses, the version it pins, how far each has got, and what is missing for a client that is not a browser. The native client is the [mecon-app](https://git.deimos.dk/hoejriis/mecon-app) repository. Its implementation, import and distribution are tracked there. This page records only the Backend side of the boundary.

The app's pins are read from the pin files and the README of that repository on 2026-12-24 (its `main` then); the Backend rows are checked against this repository's `main` at `5263082` and the latest release, v0.9.51 (tagged 2026-12-24). The levels are those of the [contract inventory](CONTRACT_INVENTORY.md#three-levels-of-done-never-mixed), and the status columns repeat the [migration status](MIGRATION_STATUS.md): re-check there before relying on a figure here.

## Five things kept apart

A row below separates five statements that are easy to run together. None implies the next.

1. **The app's pin:** the contract version and commit the app vendors. A pin is not evidence that any Backend serves that draft.
2. **The published contract:** the version in `contracts/<name>/v1/` on `main`.
3. **The implemented adapter:** code in this repository that serves the contract, and what it was run against.
4. **The deployment:** a running Backend serving it. "Not recorded" means this repository states nothing.
5. **Acceptance:** the app, signed in to a real Backend, doing the thing. None is recorded for any row.

## Matrix

| Contract | App phase that uses it | 1. The app's pin (2026-12-24) | 2. Published (2026-12-24) | 3. Implemented here | 4. Deployment | 5. Acceptance |
|---|---|---|---|---|---|---|
| [`reader-api/v1`](../contracts/reader-api/v1/openapi.yaml) | Endpoint and session, identities and history, events, contact and channel writes, offline leases, native coverage credentials | `1.0.0-draft.26` at commit `7f791fa0`, the commit of release v0.9.49. The app's adapter vendors `openapi.yaml`, `fixtures/` and the native and lease cases with a SHA-256 per file, and its tests fail when a vendored file no longer matches. The pin is one draft behind: draft.27 adds the report of a message or a contact, which the app does not use. | Draft.27, 335 cases, including 29 native coverage credential cases, 3 packet hash cases and 11 report cases | The facade in `reader-backend/` serves the draft over the two internal contracts. The public core serves sign-in, sessions, devices and events, and (since v0.9.35) the native coverage credentials. The chat, contact and channel extensions, Web Push and the reports have no public core behind them (the facade forwards them, and in this repository only fakes and stubs serve them). | The facade serves the production Reader's API since 2026-12-18, in front of the hosted Backend, which stays the core; the public core is not deployed, so the native coverage credentials are not served in production. The app test endpoint (the facade over a stub core and a synthetic world) serves draft.22's routes, including the coverage credentials, in v0.9.35; it is a test world, not a Backend. | None. The app's own README (2026-12-24) records its Backend journeys as run in its CI against the app test endpoint, simulated only: the one owner test recorded, of an early TestFlight build, covered Companion pairing, reconnect and channel read, and signing in to a real Backend has not been accepted. |
| [`session-lookup/v1`](../contracts/session-lookup/v1/openapi.yaml) | Internal (facade to core); never reached by a client | Not pinned | Draft.12 | Served by the public core, which since v0.9.51 reports the `fleet` and `admin` role facts | No | None |
| [`endpoint-discovery/v1`](../contracts/endpoint-discovery/v1/README.md) | Endpoint configuration | `1.0.0-draft.3` at commit `931f5af8`. The app's client is implemented, and the app can join a Deployment from an invitation; it is tested against fake endpoints, the contract's published wire vectors (real Ed25519 signatures) and, in the app's CI, this repository's app test endpoint | Draft.3 | The public core, the facade and the web Reader implement the catalogue, identity answer, grants and session exchange (v0.9.43); the Proxy is not built | No | None: not verified on a real device against a production Backend |
| [`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md) | Mobile packet observation and coverage | `1.0.0-draft.2` at commit `c17227f`. The app queues passive and active records in an encrypted on-device outbox; its upload client, with batching, retry and a durable outbox, is implemented and simulated; with consent and a Backend that offers `coverage_sources`, the app obtains its credential, and nothing has been uploaded to a real Backend (app README, 2026-12-24). | Draft.2, 41 cases | `coverage/` implements the native upload and compatibility routes, durable acknowledgment, federation catch-up, group commit and scheduled maintenance (released in v0.9.20). Since v0.9.35 its authority reads the public core's credential and consent records on every upload and fails closed with 503. | No: nothing records the core and the coverage service running together | None |

The app's reproducible fixtures are the vendored Reader API set above. The adapter's contract tests run them on Linux and macOS in the app's CI, and its Backend journey runs against the app test endpoint over loopback TLS.

The native coverage credential routes are off by default in the core (`[coverage_sources] enabled`) and in the facade (the session lookup must report the `coverage_sources` capability as available; otherwise the routes answer 404 after the session). Source: release v0.9.35, 2026-12-12.

## Gaps for a non-browser client

The first five rows were found by the app's Reader API adapter against draft.16 and have not been re-measured against draft.26, the app's current pin (a typed sign-in confirmation code arrived in draft.19 and changes the sign-in flow, not the rows). The last three are the explicit native gaps asked for by name: credentials, endpoint wire details and push.

| Gap | Contract | Status (2026-12-24, except where a row says otherwise) |
|---|---|---|
| No compatibility check before sign-in: `contract_version` and the capabilities are only in `GET /session`. | Reader API | Contract work to do |
| A lost `approved` answer during sign-in loses the sign-in: later polls read `delivered`. | Reader API | Contract work to do; not re-checked against the confirmation code of draft.19 |
| No rule for unknown values of the closed enums, and no closed list of error codes; the `Retry-After` date form is not covered. | Reader API | Contract work to do |
| The SSE `id:` field is not tied to `event_id`; no snapshot names the events cursor it matches; no minimum event retention or `retry:` value. | Reader API | Contract work to do |
| No fixture for `Identity`, for `Session` with the optional capabilities, or for an SSE wire transcript; no case for revocation or reconnect on a live stream. | Reader API | Contract work to do |
| **Credentials.** A native client authenticates as a browser: a cookie, a CSRF token, the web Reader's claimed origin, and magic-link sign-in by polling. | Reader API, endpoint discovery | Decided by the owner on 2026-12-08: the browser model stays, with no new credential kind; documenting it for native clients is contract work to do. |
| **Credentials, coverage upload.** The Backend can issue a `native` coverage credential (draft.22), but it is off by default, no deployment runs the core and the coverage service together, and the app's upload client is implemented and simulated only (app README, 2026-12-24). A credential cannot be issued to the app on any real Backend today. | Reader API, coverage ingestion | Implemented and released since v0.9.35 (2026-12-12); live upload, revoke and refusal checks on a throwaway stack are still to do. Account deletion does not yet call the coverage deletion. |
| **Endpoint wire details.** The API root is not discoverable from a Backend address, and the wire a native client would follow is specified in endpoint discovery draft.3: the signed catalogue at `/.well-known/mecon/endpoints/v1/catalogue`, the identity answer, and per-endpoint sessions with a one-use grant exchange. The core and the facade implement these (v0.9.43, not deployed). The app implements the client side, simulated only (see the matrix); no Proxy exists, and the Proxy's tunnel protocol is not chosen. | Endpoint discovery, Proxy | Implemented in part, not deployed; the Proxy is specified as a draft only |
| **Push.** Background delivery is Web Push only; there is no native push registration, and events carry no content. | Reader API | Decided by the owner (first on 2026-12-08; settled as content-free push at the review of 2026-12-17): the Backend pushes through the platform's push service, and the payload carries the conversation ID only, with no message text, no sender and no unread count. The app then fetches what it needs over the Reader API. The Backend holds the platform's push credential. Not in any published contract and not built on either side: the registration of a native push token and the sender are planned Backend work, and the app has no push notifications (app README, 2026-12-24). |

What a native client must keep is unchanged: standalone MeshCore operation with no Backend, explicit send safety, identity authorization and account isolation. Mobile packet observation goes through a scoped ingestion interface, never an internal capture port.

## Delivery and the broker

From broker contract draft.3, a device publishes `resp` and `ev` at QoS 0, as the firmware does (its MQTT library has no QoS 1 publish; decided 2026-12-17; released in v0.9.44), and a Connector at QoS 1 by default. A broker acknowledgement proves only the first hop, never delivery to a Backend, and no delivery guarantee is stated or implied for a message or a command; answers are matched by a correlation id and a requester retries on a timeout. A native client must not read an acknowledgement as delivery. Source: broker contract draft.3, 2026-12-17.

Generated documentation, links and screenshots are tracked separately and are not covered here.
