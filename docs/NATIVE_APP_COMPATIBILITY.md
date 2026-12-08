# Native app compatibility

The contracts a native MECON client uses, the version it pins, how far each has got, and what is missing for a client that is not a browser. The native client is the [mecon-app](https://github.com/hoejriis/mecon-app) repository. Its implementation, import and distribution are tracked there. This page records only the Backend side of the boundary.

Measured on 2026-12-08 against `main` at `626dcb97`. The levels are those of the [contract inventory](CONTRACT_INVENTORY.md#three-levels-of-done-never-mixed), and the status columns repeat the [migration status](MIGRATION_STATUS.md): re-check there before relying on a figure here.

## Matrix

| Contract | App phase that uses it | Version the app pins | Published | Implemented | Verified in a deployment |
|---|---|---|---|---|---|
| [`reader-api/v1`](../contracts/reader-api/v1/openapi.yaml) | Endpoint and session, identities and history, events | `1.0.0-draft.16` at `626dcb97`. The app's adapter vendors `openapi.yaml` and `fixtures/` with a SHA-256 per file, and its tests fail when a vendored file no longer matches. | Yes, draft.16, 272 cases | Facade in `reader-backend/`, run against fakes and a stub only; no public core | No public deployment. The reference Backend was replayed at draft.12, not at draft.13–16. |
| [`endpoint-discovery/v1`](../contracts/endpoint-discovery/v1/README.md) | Endpoint configuration | Not yet pinned | Yes, draft.1 | Not built (interface only) | No |
| [`coverage-ingestion/v1`](../contracts/coverage-ingestion/v1/README.md) | Mobile packet observation and coverage (design not started in the app) | Not yet pinned | Yes, draft.2 | Implemented in `coverage/` (released in v0.9.20): the native upload and compatibility routes, durable acknowledgment, federation catch-up, group commit and scheduled store maintenance | Not run in a deployment yet |

The app's reproducible fixtures are the vendored Reader API set above. The adapter's contract tests run them on Linux and macOS in the app's CI.

The Backend's internal contracts (`session-lookup/v1`, `reader-core/v1`) are never reached by a client, and are not listed.

## Gaps for a non-browser client

Found by the app's Reader API adapter against draft.16. Each is open in this repository's issue tracker.

| Gap | Contract | Status |
|---|---|---|
| No compatibility check before sign-in: `contract_version` and the capabilities are only in `GET /session`. | Reader API | Contract work to do |
| A lost `approved` answer during sign-in loses the sign-in: later polls read `delivered`. | Reader API | Contract work to do |
| No rule for unknown values of the closed enums, and no closed list of error codes; the `Retry-After` date form is not covered. | Reader API | Contract work to do |
| The SSE `id:` field is not tied to `event_id`; no snapshot names the events cursor it matches; no minimum event retention or `retry:` value. | Reader API | Contract work to do |
| No fixture for `Identity`, for `Session` with the optional capabilities, or for an SSE wire transcript; no case for revocation or reconnect on a live stream. | Reader API | Contract work to do |
| A native client authenticates as a browser: a cookie, a CSRF token, the web Reader's claimed origin, and magic-link sign-in by polling. | Reader API, endpoint discovery | Decided by the owner on 2026-12-08: the browser model stays, with no new credential kind; documenting it for native clients is contract work to do |
| Background delivery is Web Push only; there is no native push registration, and events carry no content. | Reader API | Decided by the owner on 2026-12-08: native platform push carrying only a conversation id and a count, with the Backend holding the platform's push credential; contract work to do |
| The API root is not discoverable from a Backend address. | Endpoint discovery | Specified by the signed catalogue at `/.well-known/mecon/endpoints/v1/catalogue`; not built |

What a native client must keep is unchanged: standalone MeshCore operation with no Backend, explicit send safety, identity authorization and account isolation. Mobile packet observation goes through a scoped ingestion interface, never an internal capture port.
