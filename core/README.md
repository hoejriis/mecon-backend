# mecon-core

The public Backend core: a Starlette and uvicorn process (Python 3.11 or later) with its storage, migrations,
integrity checks, backup, config and internal health routes, and the `identity` module: invitation-only accounts,
magic-link sign-in, sessions and their revocation. The `devices` module holds fleets, fleet roles, device records and
their assignment to accounts, managed by operator commands (see [Devices and access](#devices-and-access)); the
`messaging` module holds the event log and the message history (see [Message history](#message-history)); the `tokens` module holds access tokens (see [Access tokens](#access-tokens));
the `coverage_sources` module holds the sources, native credentials and consent records of the Reader API's native
coverage credentials (see [Coverage sources](#coverage-sources));
the `jobs` module holds the job store of the job lifecycle contract and the device dispatcher of the device dispatch
contract with the broker transport of its `direct` route (see [Jobs](#jobs)); the `custody`
module keeps a delegated Companion identity key sealed at rest (see [Identity custody](#identity-custody)).
The capability resolver (`mecon_core.access`) decides what a caller may do. What the core serves, and which config table
each route needs, is the one table under [Routes](#routes). Nothing in the core receives messages yet.

**Status.** Implemented and tested in this repository's CI. It serves no production user and has not run a job on a real device; go-live is stated in the [repository README](../README.md#what-is-in-production-what-is-rehearsed-and-what-go-live-means). A rehearsal instance (test devices only, no host port or public route, no identity or broker-admin section, no device rows in its database, no job sent) runs on the production host; the deployment record has the evidence.

## Modules

The core is one process with twelve modules, each a subpackage of `mecon_core`:
`messaging`, `identity`, `devices`, `observations`, `federation`, `operations`, `tokens`, `coverage_sources`, `jobs`,
`custody`, `leases` and `diagnostics`.

- Each module has one public interface, `mecon_core.<module>.api`, and its own migration steps in
  `mecon_core.<module>.migrations`.
- A module may import anything of its own, but of another module only its `api`. The framework (everything outside
  the modules) is held to the same rule. `tests/test_boundary.py` reads every import in the source and fails the build
  on a violation; it also checks that the check itself catches each kind of violation.
- The same holds for SQL: a string in the source names another module's tables only through that module's views
  (`<module>_v_*`). Migration steps are exempt, since their keys, triggers and views are what `depends_on` declares
  (the devices triggers write `messaging_events` and read `identity_accounts`). `tests/test_boundary.py` checks this
  too, against the names the modules' steps create.
- `operations` holds the instance record and the import map of `import-backend` (see
  [Importing the Backend export](#importing-the-backend-export)). Its `instance_id` (`ins_` and 32 hex digits) is created at the first start
  and kept across restarts. It also holds the Admin API state's one revision, which every change made through the
  Admin API raises, and the numbering of its actions (`act-<n>`, never given twice); neither ever goes down.
- `identity` holds accounts, login requests, sessions, the revocation feed and its own key (see
  [Identity](#identity)), and, from step 3, the native push tokens bound to its sessions (see
  [Native push tokens](#native-push-tokens)), from step 4, the pushes that wait for the sender (see
  [The native push sender](#the-native-push-sender)), and, from step 5, when each account first signed in (see
  [Message history](#message-history)).
- `devices` holds fleets, fleet roles, device records, assignments and their audit log (see
  [Devices and access](#devices-and-access)).
- `messaging` holds the event log, `messaging_events` (step 2 adds each device status's holder at write time), and
  serves it as reader-core `readEvents` (see
  [The reader-core operations](#the-reader-core-operations)); and the message history (step 3: conversations, messages
  and read marks), served as the four conversation operations (see [Message history](#message-history)); the send
  attempts (step 4, see [Sends](#sends)); and the messaging identities (step 5), served as `listIdentities` (see
  [Messaging identities](#messaging-identities)).
- `tokens` holds agent, bridge and connector tokens and their audit log (see [Access tokens](#access-tokens)). Its
  steps depend on identity and devices: its triggers on their audit logs revoke tokens in the transaction of the
  change.
- `coverage_sources` holds a person's coverage sources, their native credentials (as sha256 only), their consent
  records and the keys that replay an issuing request (see [Coverage sources](#coverage-sources)). Its step depends on
  identity: its trigger on the identity audit log revokes an account's credentials in the transaction of the disable (deleting the account's sources is `retire_account`, called by no trigger).
- `jobs` holds jobs, their attempts, controls and events, each device's job numbers, and the dispatcher's requests,
  deliveries and multi-gateway sends (see [Jobs](#jobs)). It depends on no other module: a caller and a device are
  opaque ids to it, and the facts a route needs come through a port.
- `federation` holds the Deployment this peer is the authority of: its id and genesis public key, its roots by epoch
  and every authority set the root signed, all public (see [The Deployment authority](#the-deployment-authority)).
- `diagnostics` holds the batches of content-free records an app sends about itself, for 14 days (see
  [App diagnostics](#app-diagnostics)). Its step depends on identity: the batches go with their account.
- `custody` holds the custody record of each identity, its copy wrapped under a key-encryption key, the key
  generations, the identity jobs, the use counts and the custody audit log (see [Identity custody](#identity-custody)).
  It depends on the devices step: its own trigger on the assignments table ends custody with an assignment. The devices
  facts it reads at run time come through `devices.api`.
- `leases` holds the public half of each key that signs offline leases, never a lease or a private key (see
  [Offline leases](#offline-leases)). It depends on no other module's tables.
- `observations` holds the public observation sources the Instance Admin registers (step 1): a unique name, a contact
  kept only on opt-in, the state `active`, `paused` or `retired` (retiring is final, and a retired source keeps its
  name while its marker lasts), and the keys that replay a registration, scoped to the actor that sent them. Its store
  states a source's health (`ok`, `stale` after more than 3600 seconds without a sighting, `unknown`, `inactive`). Its
  audit log (step 2) records each registration, pause, resume and retirement by action, subject and actor, never a
  value, and is never changed. Three core operations serve it to the facade: `POST /observations/sources/list`
  (`listSources`), `POST /observations/sources/create` (`createSource`) and `POST /observations/sources/action`
  (`runAction` for `source.pause` and `source.resume`; `source.retire` is `preview_required`), behind the
  `sources.read` and `sources.write` capabilities. A registration and an action each raise the Admin API revision,
  and an action answers its action id, audit entry id and that revision; its `Idempotency-Key` replays the first
  answer marked `replayed`. Their resource is the instance: only an account whose Instance Admin flag is set on
  the call reaches them, any other (a Fleet Owner included) is 403 `forbidden`, and no agent token reaches them.
- `operations` holds the Deployment's retention settings (step 4): `retention.observations_days` and
  `retention.coverage_days`. Until an administrator sets one it is the contract's default, 90 days for observations and
  365 for coverage, and its `source` says so. **Nothing reads them yet: `capture`, `processing` and `coverage` still
  delete by their own configuration, so a value set here changes no deletion** (Issue #143, later parts). Three core operations serve them to the facade, with the same Instance Admin check as the sources
  (`retention.read`, `retention.write`): `POST /operations/retention` (admin-api `getRetention`: configured, effective,
  which is never above 365, and `source`), `POST /operations/settings/preview` (settings-scopes `previewChanges`) and
  `POST /operations/settings/apply` (`applyChanges`). Lowering a value needs the confirmation token of its preview. A
  preview is good for 300 seconds, for one apply, and until any retention setting changes; its token is kept only as a
  hash. Each applied change writes one audit entry with key names and never a value. The other writable keys of the
  contract's deployment scope answer 501 `not_enabled`. A change here does not move the Admin API revision.

## Storage

- **Files.** The modules share one file, `<data_dir>/core.sqlite3`. A module may declare its own file instead
  (`ModuleSpec(file=...)`), which gets its own `schema_migrations` table and its own writer. No transaction spans two
  files. No module declares its own file yet.
- **Settings.** Every connection uses `journal_mode=WAL`, `synchronous=FULL`, `foreign_keys=ON`, `secure_delete=ON` (a
  removed value is overwritten in the file) and a busy timeout (`busy_timeout_ms`, 5000 by default).
- **Writers.** Each file has one writer: one write connection on its own thread, behind a bounded queue
  (`writer_queue`, 1000 jobs by default). A job runs inside one `BEGIN IMMEDIATE` ... `COMMIT`, and its caller gets
  the answer only after the commit has returned. When the queue is full, a new job is refused at once and nothing of
  it is done. The HTTP answer is then 503 `{"code": "core_unavailable", "retryable": true}` with `Retry-After: 1`.
- **Reads** use their own connections, opened `query_only`.
- **One process per data directory.** `serve` and `migrate` hold an exclusive lock on `<data_dir>/core.lock`. A second
  one is refused. `check` and `backup` read only, and run beside a serving process.

## Migrations

Each module has numbered steps 1..n, each with an `up` and a `down` script. Each step runs in its own transaction and
is recorded in its file's `schema_migrations` table: module, version, checksum and time. The checksum is a sha256
over the version and both scripts (and a step's rebuild mark, when set).

A step that rebuilds a table (SQLite's table rebuild: a new table, the rows copied by column name, the old one dropped,
the new one renamed, its indexes and triggers made again) is marked `Step(rebuild=True)`. The runner turns
`foreign_keys` off and `legacy_alter_table` on before that step's transaction and back on and off after it, and refuses
the step, rolling it back, when `PRAGMA foreign_key_check` finds any row. Jobs step 5 is one.

A start (and every `migrate`) is refused, with the reason, when:

- an applied step's checksum differs from the code's: the step was edited after it ran;
- the database is newer than the code: a step above the code's head, or steps of a module the code does not have;
- a module's applied steps have a gap.

`mecon-core migrate up|down` takes an online backup into `backup_dir` first, unless no file holds an applied step
yet. A fresh database has nothing to lose. With `migrate_on_start = true` (the default), a start applies pending steps
the same way, backup first. With `false`, the core starts behind its head and `/readyz` says so.

A module may depend on others (`ModuleSpec(depends_on=...)`) when its steps put keys, triggers or views on their
tables: `devices` depends on `identity` and `messaging`. A module goes up only once each module it depends on is above
step 0, and `migrate down` of a module to step 0 is refused while a module that depends on it is above step 0.

A test checks that up, down and up again leave the same schema, for the real modules and for a test module with a
foreign key, an index and a trigger.

## Integrity

- At every start: `PRAGMA quick_check`, then `PRAGMA foreign_key_check`, on every file. A failure (or a file SQLite
  cannot read) refuses the start, says which check failed, and writes nothing.
- `mecon-core check` runs the full `PRAGMA integrity_check` and `foreign_key_check`, and the migration guard, on every
  file, then each module's own consistency check: `devices` reports a fleet with no owner.

## Backup

- `mecon-core backup <dir>` copies every file with SQLite's online backup API, while the service runs. Each copy:
  - is turned into a single file (rollback journal, no `-wal` beside it);
  - is checked with `integrity_check` and `foreign_key_check`;
  - is synced to disk, and gets a `<name>.sha256` file in `sha256sum` format.

  The set goes into a new directory `mecon-core-<UTC time>` under `<dir>`. It is written as `.partial` and renamed
  only when every copy has passed. `SHA256SUMS` is written last and names every copy and the sealed root: one digest
  over the whole set, which `sha256sum -c` reads too. It finds a damaged, missing or exchanged file. It is not a
  signature: keep the set where only trusted hands can change it. `<dir>` can be the deployment's export directory, which is synced off the host.
- **A backup carries one secret.** With `[deployment]`, the set also holds `root-seal.json` (mode 600, with its
  `.sha256`): the Deployment's root key sealed to the recovery key (see
  [The Deployment authority](#the-deployment-authority)). Only the recovery file with its passphrase opens it. The
  backup holds no other key: no manager key, no genesis key, no session or credential value. A core with
  `[deployment]` whose root key file fails its checks, or is not the Deployment's current root, makes no backup.
  Neither does a core whose data directory holds a Deployment while its config has no `[deployment]`
  (`root_not_held`): a backup without the root could move no device in a recovery. The exception is an imported
  Deployment, for which no seal can be made at all: it is copied without one.
  `mecon-core deployment open-sealed-root <backup> <recovery file>` checks that the seal opens (the passphrase is asked
  at the terminal) and prints the root's public key only. The backups `migrate` takes first carry no seal.
- **Write-only arguments of an open job are in a backup.** A job that has not ended holds its write-only values (they
  are still to be delivered), and the copy carries them as the file does; a job that has ended carries none (see
  [Device-management operations and write-only arguments](#device-management-operations-and-write-only-arguments)).
- `mecon-core restore-check <file>` checks a copy without changing it:
  - the sha256 file, when there is one, must match;
  - a scratch copy must pass the full integrity check;
  - its migration state must be one this code accepts.

  Given a backup's directory it checks the whole set: exactly the files `SHA256SUMS` names, with those digests, and
  every database copy as above. A backup made before `SHA256SUMS` existed is checked file by file. It prints a report and exits 1 with the reason when the copy fails.

## Config

A TOML file, named by `--config`, else `$MECON_CORE_CONFIG`, else `/etc/mecon-core/config.toml`. See
[`config.example.toml`](config.example.toml).

```toml
config_version = 1

[storage]
data_dir = "/data"            # required
backup_dir = "/data/backups"  # default <data_dir>/backups
writer_queue = 1000
busy_timeout_ms = 5000
migrate_on_start = true

[http]
host = "127.0.0.1"
port = 8080
health_probe_interval_s = 5   # /healthz commits its write probe at most once per interval

[log]
level = "info"                # debug, info, warn or error
```

- `config_version` must be 1.
- Unknown keys are refused, at the top level and in each table, and so are values of the wrong type or out of bounds.
- `mecon-core --check-config` exits 0, or 1 with the reason.
- **The log.** `serve` writes one JSON object per line on stderr: `ts`, `level`, `logger` and `msg`, then the fields of
  the event, such as `broker`, `job`, `request`, `hold` or `device`
  (`{"ts":1700000000.123,"level":"info","logger":"mecon_core.jobs.broker","msg":"broker b1 attached","broker":"b1"}`).
  `[log] level` sets the lowest level of the core's own lines; libraries write from `warn` up whatever it is. A field
  named like a credential is written as `<refused>`. A refusal to start (`start refused: ...`) is plain text.
- **The access line.** Every HTTP request writes one line (`"logger":"mecon_core.access"`) when its answer ends: `method`,
  `route` (the route's template, `null` when none matched), `status`, `duration_ms`, `account` and `request_id`. `account`
  is the account a lookup resolved or the caller the facade named, else `null`. The id is the `X-Request-Id` the facade
  sent, or one made here; the response carries it. The path, the query string, the bodies and the other headers are never
  in the line. `/healthz` and `/readyz` write theirs at `debug` unless they fail. The gateway WebSocket writes none.
- **The last log events.** `serve` also keeps its newest events from info up in memory (`[log] ring_events`, 2000 by
  default, at most 20000), and `POST /admin/events` answers them to the facade for an Instance Admin, or its agent token
  with the area `admin` and no fleet. They are the lines above without tracebacks (only the exception's class), with a
  message cut to 500 characters, and without any library's lines. An event is kept only when `[log] level` lets it be
  written. A device's presence is logged when it changes between online and offline, and a job at each state it enters,
  once the change is committed. A device that goes silent writes no line: nothing arrives that says so.
- A secret is named only by the path of a file holding it, in a key ending in `_file`, never by value. A test checks
  that no config key could take a secret's value.
- The optional `[identity]` table turns sign-in on (see [Identity](#identity)). Without it the core serves no identity
  route.
- The optional `[coverage_sources]` table (`enabled = true` or `false`) turns the native coverage credentials on or
  off (see [Coverage sources](#coverage-sources)). Without it the capability is not reported and the routes answer 404.
- The optional `[assignment_offers]` table (`enabled = true` or `false`) serves the offered account's half of the device
  offers (see [Device offers](#device-offers)). Turn it on only behind a facade of session lookup draft 14 or later: an
  older one refuses every lookup that names the capability.
- The optional `[native_push]` table (`enabled = true` or `false`) turns the APNs sender on or off (see
  [The native push sender](#the-native-push-sender)). Without it nothing is queued or sent.
- The optional `[fleet_receivers]` table (`token_file`, `owner_account_id`) serves `GET /fleet-receivers` to the public
  map feed (see [Fleet receivers](#fleet-receivers)). Without it the route is not served (404).
- The optional `[broker]` table attaches the jobs module's broker worker (see
  [The broker transport](#the-broker-transport)). Without it nothing of the worker is built.
- The optional `[broker_admin]` table gives the core a broker administration port (see
  [Broker administration](#broker-administration)). Without it the core administers no broker.
- The optional `[signer]` table names the manager key that signs device requests (see
  [The device-request signer](#the-device-request-signer)). `[broker]` needs it: without it a core with `[broker]`
  refuses to start.
- The optional `[deployment]` table makes this peer its Deployment's authority (see
  [The Deployment authority](#the-deployment-authority)). It needs `[signer]`, whose `deployment_id` must be
  `[deployment]`'s without `dep_`.
- The optional `[endpoints]` table serves the signed endpoint catalogue and identity answer (see
  [Endpoint discovery](#endpoint-discovery)). It needs `[deployment]` and `[identity]`.
- The optional `[enrolment]` table turns device enrolment on (see [Enrolment](#enrolment)). It needs `[deployment]` and
  `[identity]`. Without it the enrolment routes answer 404.
- The optional `[device_jobs]` table (`peer_id`) serves the device-management job operations (see
  [Delivery over a hold or a broker](#delivery-over-a-hold-or-a-broker)). It needs `[identity]` and `[broker]`. Without
  it their routes answer 404.
- The optional `[custody]` table (`kek_dir`) turns identity custody on (see [Identity custody](#identity-custody)). It
  needs `[endpoints]` (the instance key) and `[deployment]`, and `kek_dir` must not be inside `data_dir`.

- The optional `[leases]` table (`signing_key_file`) issues offline leases (see [Offline leases](#offline-leases)). It
  needs `[identity]`. Without it both lease operations answer 404.

## Health

These routes are internal, and all but `/reader/health` are unauthenticated. Never put them on the Proxy allowlist. The default `host` is
`127.0.0.1`. In a container the process listens on `0.0.0.0` (`config.example.toml`), so publish the port on a private
address only: `-p <private-ip>:8080:8080`, never `-p 8080:8080`, which binds every host interface.

- `GET /healthz`: 200 `{"status": "ok"}` when the process answers and a write probe commits through every file's
  writer. The probe runs at most once per `health_probe_interval_s` (`[http]`, 5 by default); a request inside the
  interval gets the last outcome, so the route costs a read. A probe that cannot be queued or committed within 5 s
  gives 503 `core_unavailable`.
- `GET /readyz`: 200 `{"status": "ready"}` when:
  - every module is at its head;
  - the start's integrity check passed;
  - every writer queue is below its bound.

  Otherwise 503 `{"status": "not_ready", "reasons": [...]}`, each reason a short phrase (`migrations behind head`,
  `integrity check not passed`, `writer queue full`) that names no module and no queue.

- `GET /version`: the running build, `{"service": "mecon-core", "version", "commit", "built_at"}`, from `VERSION`,
  `REVISION` and `BUILT_AT`, which the image build sets. A run from source answers `null` for all three.
- `GET /reader/health` (with `[identity]`): reader-core's `getHealth`, behind the service token. `{"status", "commit"}`
  with status `ok`, or `degraded` while `/readyz` is not ready; 503 `core_unavailable` when the write probe fails.

The bodies of `/healthz` and `/readyz` carry no instance id and no version. `mecon-core status` prints them (instance id, app and config
version, each module's schema version, the modules behind their head) from the data directory; it needs no running
service.

## Routes

Every HTTP route and WebSocket the core can serve. Other documents link here instead of listing them, and
`tests/test_readme_routes.py` compares the table with the app. The routes are internal: the facade calls them with its
service token, except where a note below says otherwise, and no client is given the core's address.

| Route | Operation | Contract | Served with |
|---|---|---|---|
| `GET /healthz` | - | internal | always |
| `GET /readyz` | - | internal | always |
| `GET /version` | - | internal | always |
| `GET /reader/health` | `getHealth` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[identity]` |
| `POST /lookup` | `lookupCaller` | [session-lookup](../contracts/session-lookup/v1/openapi.yaml) | `[identity]` |
| `GET /revocations` | `streamRevocations` | [session-lookup](../contracts/session-lookup/v1/openapi.yaml) | `[identity]` |
| `POST /reader/login/start` | `startLogin` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[identity]` |
| `POST /reader/login/poll` | `pollLogin` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[identity]` |
| `POST /reader/login/approve` | `approveLogin` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[identity]` |
| `POST /reader/login/confirm` | `confirmLogin` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[identity]` |
| `POST /reader/logout` | `logout` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[identity]` |
| `POST /reader/devices/list` | `listDevices` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[identity]` |
| `POST /reader/events/read` | `readEvents` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[identity]` |
| `POST /reader/conversations/list` | `listConversations` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[identity]` |
| `POST /reader/conversations/get` | `getConversation` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[identity]` |
| `POST /reader/conversations/mark-read` | `markConversationRead` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[identity]` |
| `POST /reader/messages/list` | `listMessages` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[identity]` |
| `POST /reader/identities/list` | `listIdentities` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[identity]` |
| `POST /reader/send-attempts/create` | `createSendAttempt` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | nothing yet |
| `POST /reader/send-attempts/get` | `getSendAttempt` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | nothing yet |
| `POST /reader/assignment-offers/list` | `listAssignmentOffers` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[assignment_offers]` |
| `POST /reader/assignment-offers/decline` | `declineAssignmentOffer` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[assignment_offers]` |
| `POST /reader/leases/create` | `createLease` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[leases]` |
| `POST /reader/leases/keys` | `listLeaseKeys` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[leases]` |
| `POST /reader/endpoint-discovery/catalogue` | `endpointCatalogue` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[endpoints]` |
| `POST /reader/endpoint-discovery/identity` | `endpointIdentity` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[endpoints]` |
| `POST /reader/endpoint-discovery/grant` | `issueEndpointGrant` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[endpoints]` |
| `POST /reader/endpoint-discovery/exchange` | `acceptEndpointGrant` | [reader-core](../contracts/reader-core/v1/openapi.yaml) | `[endpoints]` |
| `POST /tokens/mint` | `mintToken` | [access-tokens](../contracts/access-tokens/v1/README.md) | `[identity]` |
| `POST /tokens/list` | `listTokens` | [access-tokens](../contracts/access-tokens/v1/README.md) | `[identity]` |
| `POST /tokens/revoke` | `revokeToken` | [access-tokens](../contracts/access-tokens/v1/README.md) | `[identity]` |
| `POST /coverage-sources/list` | `listCoverageSources` | [reader-api](../contracts/reader-api/v1/openapi.yaml) | `[coverage_sources]` |
| `POST /coverage-sources/create` | `createCoverageSource` | [reader-api](../contracts/reader-api/v1/openapi.yaml) | `[coverage_sources]` |
| `POST /coverage-sources/get` | `getCoverageSource` | [reader-api](../contracts/reader-api/v1/openapi.yaml) | `[coverage_sources]` |
| `POST /coverage-sources/consent` | `recordCoverageConsent` | [reader-api](../contracts/reader-api/v1/openapi.yaml) | `[coverage_sources]` |
| `POST /coverage-sources/withdraw` | `withdrawCoverageConsent` | [reader-api](../contracts/reader-api/v1/openapi.yaml) | `[coverage_sources]` |
| `POST /coverage-sources/rotate` | `rotateCoverageCredential` | [reader-api](../contracts/reader-api/v1/openapi.yaml) | `[coverage_sources]` |
| `POST /coverage-sources/revoke` | `revokeCoverageCredential` | [reader-api](../contracts/reader-api/v1/openapi.yaml) | `[coverage_sources]` |
| `POST /push-native/put` | `registerNativePush` | [reader-api](../contracts/reader-api/v1/openapi.yaml) | `[identity]` |
| `POST /push-native/delete` | `deregisterNativePush` | [reader-api](../contracts/reader-api/v1/openapi.yaml) | `[identity]` |
| `POST /diagnostics/submit` | `submitDiagnostics` | [reader-api](../contracts/reader-api/v1/openapi.yaml) | `[identity]` |
| `POST /device-management/fleets/list` | `listFleets` | [device-management](../contracts/device-management/v1/README.md) | `[identity]` |
| `POST /device-management/fleets/accounts` | `listFleetAccounts` | [device-management](../contracts/device-management/v1/README.md) | `[identity]` |
| `POST /device-management/fleets/devices` | `listFleetDevices` | [device-management](../contracts/device-management/v1/README.md) | `[identity]` |
| `POST /device-management/devices/read` | `getDevice` | [device-management](../contracts/device-management/v1/README.md) | `[identity]` |
| `POST /device-management/capabilities` | `getCapabilities` | [device-management](../contracts/device-management/v1/README.md) | `[identity]` |
| `POST /device-management/offers/list` | `listDeviceAssignmentOffers` | [device-management](../contracts/device-management/v1/README.md) | `[identity]` |
| `POST /device-management/jobs/list` | `listJobs` | [device-management](../contracts/device-management/v1/README.md) | `[identity]` |
| `POST /device-management/jobs/read` | `getJob` | [device-management](../contracts/device-management/v1/README.md) | `[identity]` |
| `POST /device-management/previews/create` | `previewOperation` | [device-management](../contracts/device-management/v1/README.md) | `[device_jobs]` |
| `POST /device-management/previews/apply` | `applyPreview` | [device-management](../contracts/device-management/v1/README.md) | `[device_jobs]` |
| `POST /device-management/jobs/cancel` | `cancelJob` | [device-management](../contracts/device-management/v1/README.md) | `[device_jobs]` |
| `POST /device-management/enrolments/create` | `createEnrolment` | [device-management](../contracts/device-management/v1/README.md) | `[enrolment]` |
| `POST /device-management/enrolments/list` | `listEnrolments` | [device-management](../contracts/device-management/v1/README.md) | `[enrolment]` |
| `POST /device-management/enrolments/read` | `getEnrolment` | [device-management](../contracts/device-management/v1/README.md) | `[enrolment]` |
| `POST /device-management/enrolments/bind` | `bindEnrolment` | [device-management](../contracts/device-management/v1/README.md) | `[enrolment]` |
| `POST /device-management/enrolments/confirm` | `confirmEnrolment` | [device-management](../contracts/device-management/v1/README.md) | `[enrolment]` |
| `POST /device-management/enrolments/cancel` | `cancelJob` | [device-management](../contracts/device-management/v1/README.md) | `[enrolment]` |
| `POST /observations/sources/list` | `listSources` | [admin-api](../contracts/admin-api/v1/README.md) | `[identity]` |
| `POST /observations/sources/create` | `createSource` | [admin-api](../contracts/admin-api/v1/README.md) | `[identity]` |
| `POST /observations/sources/action` | `runAction` | [admin-api](../contracts/admin-api/v1/README.md) | `[identity]` |
| `POST /operations/retention` | `getRetention` | [admin-api](../contracts/admin-api/v1/README.md) | `[identity]` |
| `POST /jobs/brokers/status` | `getBrokerStatus` | [admin-api](../contracts/admin-api/v1/README.md) | `[identity]` |
| `POST /admin/events` | `readEvents` | [admin-api](../contracts/admin-api/v1/README.md) | `[identity]` |
| `POST /operations/settings/preview` | `previewChanges` | [settings-scopes](../contracts/settings-scopes/v1/README.md) | `[identity]` |
| `POST /operations/settings/apply` | `applyChanges` | [settings-scopes](../contracts/settings-scopes/v1/README.md) | `[identity]` |
| `POST /custody/exports/accept` | - | [identity-custody](../contracts/identity-custody/v1/README.md) | `[custody]` |
| `POST /custody/status/read` | - | internal | `[custody]` |
| `WS /gateway/ws` | - | [connector-hold](../contracts/connector-hold/v1/README.md) | `[broker]` |
| `GET /fleet-receivers` | `getFleetReceivers` | [fleet-receivers](../contracts/fleet-receivers/v1/openapi.yaml) | `[fleet_receivers]` |

- **Served with** is the config table that turns a route on (see [Config](#config)); without it the route answers 404.
  The tables have needs of their own: all but `[broker]` and `[fleet_receivers]` need `[identity]`.
- **Nothing yet:** the two send operations are built and tested, but no config serves them (see [Sends](#sends)).
- **The caller travels in the body.** The coverage, native push and diagnostics operations are the Reader API's own, and
  the facade calls them here in an internal form that names the caller.
- **Served in part:** `previewChanges` and `applyChanges` for the retention keys, and `runAction` for `source.pause` and
  `source.resume`.
- **Other credentials:** `/fleet-receivers` has a service token of its own, `/gateway/ws` takes the token of the device's
  holder (see [Delivery over a hold or a broker](#delivery-over-a-hold-or-a-broker)), and `/healthz`, `/readyz` and
  `/version` take none.
- **Not served at all:** contacts, channels, reports, Web Push subscriptions, observation reads and federation between
  Backends.

## File modes

The process sets `umask 077` at its start, before the first connection, so SQLite's main file, `-wal` and `-shm` and
the backup's `.sha256` sidecar are `0600`. `data_dir` is created `0700`; an existing `data_dir` or `backup_dir` is
tightened to `0700`, and a start (`serve`, `migrate`) is refused, with the reason, when one stays accessible to its
group or to others (for example, owned by another user). The image's `/data` is `0700`.

## Identity

Accounts exist only by invitation. A person signs in with a single-use link mailed to the account's address and a
code the link's page shows, typed into the Reader that asked; the Reader then holds a session cookie whose value the
core keeps only as a hash. The facade in `reader-backend/` reaches the core over two internal contracts, both behind
the service token:

- [`session-lookup/v1`](../contracts/session-lookup/v1/openapi.yaml): `POST /lookup` resolves a session credential to
  its caller, and `GET /revocations` is the server-sent event feed of ended sessions.
- [`reader-core/v1`](../contracts/reader-core/v1/openapi.yaml): `POST /reader/login/start`, `/reader/login/poll`,
  `/reader/login/approve` (draft), `/reader/login/confirm` (draft) and `/reader/logout`.

Like the health routes, these are internal: publish them on the private network only, never through the Proxy.

### Config

```toml
[identity]
origins = ["https://reader.example.org"]          # the Reader origins allowed to start, confirm and write
public_base_url = "https://reader.example.org/api/reader/v1"   # links are <this>/login/link#token=...
token_file = "/run/secrets/core-service-token"   # the service token the facade sends; 32 bytes or more
hmac_key_file = "/run/secrets/core-identity-key" # the key of the CSRF tokens and the codes; 32 bytes or more

[identity.smtp]                                   # optional: without it no mail is sent
host = "smtp.example.org"
port = 587
sender = "MECON <signin@example.org>"
username = "signin"                               # optional
password_file = "/run/secrets/smtp-password"     # optional; read at each send
tls = "starttls"                                  # starttls (default), implicit, or none (loopback relay only)
```

- An origin and the base URL must be `https`; plain `http` is allowed only on a loopback host, for local tests.
- Every `*_file` is read the same way: it must be a regular file with no group or other permission (mode 600 or 400),
  and one trailing newline is stripped. A refusal names the config key, never the path or the value. The service
  token and the HMAC key are read once at start, and the start is refused when either is missing, too open or
  shorter than 32 bytes; the SMTP password is read at each send. A secret docker or orchestrator mounts must be given
  mode 0400 or 0600 for the core's user.

### Sign-in

- **Start.** `startLogin` records a request for every well-formed address and answers the same 202 whether or not an
  account exists, so the answer says nothing about which addresses have accounts. Only an active account's request
  gets a link, mailed when SMTP is configured. The request id holds 128 random bits, apart from the link's token, and
  carries its start time, so an unknown id reads `pending` until it would have expired, like a real one.
- **Link.** A link holds a 256-bit approve token, in the URL fragment (no server or access log sees it); the core
  stores only its sha256. Opening the link shows a page that approves nothing; the page's form posts the token, and
  the facade sends it to `approveLogin`, with the Origin rule below. An unknown, used or expired token, or one whose
  account cannot use it, gets one answer: 404 `not_found`. What a confirmed link does depends on its kind:
  - a mailed **sign-in link** (15 minutes) approves the waiting request and answers its **confirmation code** (8
    characters from `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, made at that moment) and the request's start time, which the
    page shows. Nobody is signed in. The mail never carries the code.
  - a mailed **invitation** (7 days) makes the invited account active. Nobody is signed in: the person then signs in
    by the normal flow.
  - a printed **bearer link** (15 minutes: the first admin, a recovery, an invitation without mail) signs the
    confirming browser in (activating an invited account first). Whoever confirms it first is that account, which is
    why the commands only print it to a terminal or a new mode-600 file and never mail it.
- **Code.** `confirmLogin` takes the request id and the code as typed (trimmed and upper-cased, compared in constant
  time against its HMAC, which is bound to the request id). The right code answers the session, once; the request
  then reads `delivered`. A wrong code answers 422 `code_rejected` with `attempts_left`; the fifth wrong code ends the
  request (its polls read `expired`, and even the right code is then 404). Before the link is confirmed the answer is
  409 `not_approved` and no attempt is counted.
- **Poll.** `pollLogin` answers `pending`, `approved`, `delivered` or `expired`. No poll carries a session.
- **Origin rule.** Start, link confirmation and every write lookup need the request's `Origin` (one trailing `/`
  ignored) on `origins`, or `Sec-Fetch-Site: same-origin`.
- Without SMTP, sign-in is mediated by the operator: there are no mailed links, so `invite` and `recover` print
  bearer links.

### Sessions and revocation

- A session credential is 256 random bits, stored as its sha256. It lives 30 days from sign-in; there is no renewal
  and no idle expiry, so a Reader signs in again after 30 days.
- A session's `session_ref`, which the caller and the revocation feed carry, is 128 random bits of its own, not the
  stored hash.
- The CSRF token of a session is an HMAC-SHA256 of the session id under a key derived from `hmac_key_file`. It is
  derived on each lookup and never stored. A write lookup needs it, compared in constant time. The code HMAC uses a
  second key derived from the same file; neither key is in the database.
- The lookup judges the session first (unknown, ended, account not active (an invited or disabled account reads
  `revoked`), expired), then a write's Origin, then its CSRF token, and answers the caller's fields. Its
  `capabilities` come from the capability resolver (see [Devices and access](#devices-and-access)); today `devices` and
  `events` read `available` for every live caller, `fleet` reads `available` for an account that owns a fleet (an
  empty one included), `admin` for an Instance Admin, and every other area `unavailable`.
  `break_glass` is always `false`: nothing sets it.
- A lookup with `credential_kind: agent_token` (session lookup draft 9) judges an agent token instead of a session:
  see [Access tokens](#access-tokens). Without `credential_kind`, or with `cookie`, the lookup is the session's.
- Logout, recovery and every change of an account's Instance Admin flag or state end sessions: a trigger on the
  accounts table ends every live session of an account whose flag or state changes, whatever made the change. The
  sweep (every 60 s) ends expired ones. Each ended session, expired ones included, becomes a row on the revocation
  feed. The feed starts with `subscribed`, sends each later row, and a heartbeat every 15 s. Feed rows are pruned
  after 7 days (the newest is always kept, so the feed's sequence never goes back), ended sessions after 30 days and
  login requests a day after they expired.
- The service token is compared in constant time; a missing or wrong one is 401 on every identity route.

### Accounts

- An account is `invited`, `active` or `disabled`. Disabling records `disabled_at` and `delete_after` (30 days on),
  and ends every device assignment the account holds, by the system (see [Devices and access](#devices-and-access)).
  Deleting the account's data on that date is not built yet: nothing is deleted today.
- The last active Instance Admin cannot be disabled.

### Limits

In-memory, fixed-window, at most 10,000 keys each. When a new key finds a table full, keys whose window has passed go
first; if it is still full, the new key is refused (fail closed), so a flood of new keys cannot reset anyone's count.
A client address is counted as itself for IPv4 and by its /64 for IPv6. Over a limit the answer is 429
`rate_limited` with `retry_after_s`; a mail cap only holds the mail back, and the start still answers 202.

| What | Key | Limit |
|---|---|---|
| Login starts | client address | 10 per 10 minutes |
| Login polls | client address | 120 per minute |
| Login polls | request id | 600 per 15 minutes |
| Link confirmations | client address | 30 per 10 minutes |
| Code confirmations | client address | 30 per 10 minutes (and 5 codes per request) |
| Login mails | account | 3 per 15 minutes |
| Login mails | client address | 10 per hour |
| Login mails | the instance | 200 per hour, persisted across restarts; logged at warning when it trips |

The client address is the facade's: behind the Proxy the facade must list it in its trusted proxies, or every browser
shares the Proxy's address and one limit. Mails go through a bounded queue on their own thread; a full queue drops
the mail and counts it. A mail never holds up an answer.

### Operator commands

```sh
mecon-core [--config PATH] bootstrap-admin ADDRESS [--name NAME] [--print-link-to-file PATH]
mecon-core [--config PATH] invite ADDRESS [--admin] [--name NAME] [--print-link-to-file PATH]
mecon-core [--config PATH] recover ACCOUNT --address ADDRESS [--confirm CURRENT] [--print-link-to-file PATH]
mecon-core [--config PATH] disable ACCOUNT
```

- `bootstrap-admin` makes the first Instance Admin of an instance with no account and prints its bearer link with its
  expiry. The "no account yet" check and the insert are one `BEGIN IMMEDIATE` transaction, so two runs (or one beside
  a serving process) cannot both pass. A lost bootstrap link is replaced with `recover ACCOUNT --address ADDRESS
  --confirm ADDRESS` on that account.
- `invite` mails an invitation when SMTP is configured; without SMTP, or when the mail fails, it prints a bearer link
  instead. An address whose account is still `invited` (an invitation that expired or was lost) may be invited
  again; the earlier link stops working.
- `recover` ends every session of the account, voids its links and moves its sign-in to the new address. Without SMTP
  it prints a bearer link. With SMTP it tells the old address of the change, and mails the new one a new invitation
  (an invited account) or a notice to sign in by the normal flow (an active one). An Instance Admin's recovery needs
  `--confirm` with its current address.
- `disable` ends every session and voids every link of the account at once, and ends its device assignments.
- `ACCOUNT` is an account id or its current address.
- Every change writes an audit entry (actor `local operator`, the account id, masked addresses such as
  `a***@example.org`, the time) in the same transaction, so a change whose entry cannot be written does not happen.
- A printed link goes to stdout only when stdout is a terminal, and only after the transaction that made it has
  committed. With stdout not a terminal (a pipe, a CI log, a service journal) the command is refused before it changes
  anything, unless `--print-link-to-file` names a new file: it is created mode 600 (an existing file is refused) and
  receives the link. Messages go to stderr. These are the only places a link token is ever printed: no log line,
  answer or error carries a credential, a CSRF token, a code or a link token.
- A command runs on its own connection beside a serving process. When the database is behind the code's head it
  migrates first if no process holds the data directory, else it is refused.

## Devices and access

The `devices` module holds who may use which device. Fleets, roles, devices and assignments are made with the
operator commands below. The capability resolver, `mecon_core.access`, reads them for a caller. The core serves the
caller's own devices and events over reader-core (see [The reader-core operations](#the-reader-core-operations)),
enrolment, the two reads of a device and of a fleet's devices, the removal, revocation, report of loss and move of a device,
and the offer of a device to an account from the device-management API (see [Enrolment](#enrolment),
[Device reads](#device-reads), [Device lifecycle](#device-lifecycle) and [Device offers](#device-offers)); the rest of the device-management API is not built yet, so its capabilities are
`unavailable`.

- **Fleets** have owners and members (`devices_fleet_roles`). A fleet is created with its first owner in the same
  transaction, and the database refuses to remove or demote its last owner (`last_owner`). Co-owners are equal.
- **Devices** are records: a fleet, a role (`companion` or `repeater`), a label and a lifecycle. A device added
  by `device add` has no node key, is not enrolled and cannot be reached. An enrolled device also has its identity
  (`devices_identities`, step 3): see [Enrolment](#enrolment).
- **Assignments** give a Companion to one account. The database holds the rules, below any code path:
  - one live assignment per device and five per account, by two partial unique indexes: an assignment takes the
    lowest free slot (1 to 5) of its account in its own `INSERT`, and with five live ones the slot is NULL and refused;
  - a trigger names the reason a new assignment is refused: `device_revoked`, `unsupported` (not a Companion),
    `user_not_in_fleet` (no role in the device's fleet, or a disabled account; an invited member may be assigned),
    `device_assigned`, `assignment_limit`;
  - an assignment is history: it cannot be deleted, only its end can be written, and only once. A reassignment is an
    unassignment, then a new assignment;
  - a role row whose account holds a device of that fleet cannot be removed (`member_assigned`) until the device is
    unassigned.
- **Disabling an account** ends every live assignment it holds, in the same transaction, with the actor `system` and
  the reason `account_disabled`. Enabling it again restores none.
- **Audit.** Every fleet creation, role grant, change and removal, device registration, assignment start and end
  writes one `devices_audit` entry: actor (an account id, `local operator` or `system`), action, fleet, device,
  subject account, assignment, enrolment and job (step 3), and time. No label, address or name. Assignment entries are written by triggers, the
  others by the command, always in the same transaction: a change whose entry cannot be written does not happen.
- **Events.** Each assignment start and end, and each role change or removal, writes an `authorization_changed` row
  for the account to `messaging_events`, and an assignment start or end raises the device's `revision`. Nothing in the
  core writes a `device_status` event yet (that comes with enrolment); `devices.api.record_device_status` writes one,
  with the device's assignee at that moment as its holder, and the tests use it.
- **Views.** `devices_v_principals` (who is the `assigned_user`, `fleet_owner` or `fleet_member` of each device, for
  active accounts only; an owner is not a device's assigned user unless an assignment says so) and
  `devices_v_fleet_principals` are the module's public SQL, which the resolver reads.
- **Presence.** `devices_presence` (step 2) keeps the last live status the Backend received for each device, by the
  broker contract's presence rule: who sent it (the device's own status, republished every 300 s, or a Connector's,
  sent on connect and change), the broker and the receipt time. A device is online when that status said so and, for
  its own status, arrived at most 600 s ago; with no status it is offline. A status older than the one held, and an
  offline from another broker than the one the device was last online on, are ignored. A retained copy is never
  recorded. Nothing in the core receives a status yet (that comes with the broker transport), so every device is
  offline until then; `devices.api.record_presence` records one, and the tests use it.

### Enrolment

`devices.enrolment` serves the enrolment of contracts/device-management/v1 (`createEnrolment`, `bindEnrolment`,
`confirmEnrolment`, `getEnrolment`, `listEnrolments`, and `cancelJob` for an enrolment's job), as core operations the facade calls:

    POST /device-management/enrolments/create   {caller, fleet_id, idempotency_key, request}
    POST /device-management/enrolments/read     {caller, enrolment_id}
    POST /device-management/enrolments/list     {caller}
    POST /device-management/enrolments/bind     {caller, enrolment_id, request}
    POST /device-management/enrolments/confirm  {caller, enrolment_id, request}
    POST /device-management/enrolments/cancel   {caller, job_id}

They are served when enrolment is on, and only then: without the `[enrolment]` table every one of them answers 404.
The table gives the app its `Enrolments` (this peer's id and the Deployment's record that every provisioning carries):

```toml
[enrolment]
peer_id = "peer-a"                  # required; 1 to 64 letters, digits, "_" or "-": this peer on the jobs it owns
deployment_name = "Home"            # required; 1 to 64 bytes: the name every provisioning carries
broker_host = "broker.example.org"  # required; a host name or IPv4 literal, host:port at most 64 characters
broker_port = 8883                  # required
broker_tls = true                   # default true; false is refused (devices would log in in clear)
broker_profile = 1                  # default 1; the device's profile slot, 0 to 255
broker_role = "primary"             # default "primary"
broker_fingerprint = "..."          # exactly one of broker_fingerprint (1 to 128 characters)
broker_ca = "..."                   # and broker_ca (base64 DER, at most 1920 characters): the broker's anchor
```

- It needs `[deployment]` and `[identity]`: the rest of the record (`dak`, the authority epoch, the authority set and
  its signature) is the set this peer holds, read at the start, and the routes are called with the facade's service
  token. Without either the config is refused. A new authority revision reaches the record only on a restart.
- The values are public: the table holds no secret, and a broker's own user name and password are not part of it.
- **`mecon-core enrolment status`** reads the config only and prints `{"enrolment": "on", "peer_id": ..., "deployment_id":
  ...}` with exit status 0, or `{"enrolment": "off"}` with exit status 1. It does not start the service or open a
  database; `--check-config` still checks the file.
- Creating the device's broker client is not part of enrolment.

- **Who.** A Fleet Owner of the fleet opens an enrolment (the resolver decides: no relation is `not_found`, a relation
  without owning it `forbidden`), for a Companion of one account of the fleet (their own by default) or for a
  Repeater. Only the account it names (the enrolee, while still of the fleet) binds and confirms it; anyone else, the
  opener included, is `not_found`. The opener, every owner of the fleet and the enrolee read it. The opener cancels it
  before the bind. If the opener no longer owns the fleet, or is disabled, the next bind or confirmation voids it:
  its job is `refused` on authority and the answer is `forbidden`.
- **The nonce** is 128 bits from the operating system's CSPRNG, drawn for that enrolment alone. Only the enrolee's
  read carries it, and only while the enrolment is `open` and its opener still owns the fleet; a replay of the create
  carries it to its caller while the enrolment is open. It is spent by the one bind that uses it: the schema refuses
  an enrolment that leaves `open` going back, and a `bound` one ends only as `completed` or `failed`.
- **The bind** verifies the device's Ed25519 binding: the node key's signature over `MECON-DEVID-v1`, 0x00, the
  device id (16 bytes), the node key (32 bytes) and this enrolment's nonce. Another key, nonce or device id is
  `binding_invalid`. One device id, one enrolled key: a node key already enrolled or bound, or a device id another
  key holds, is `already_enrolled`; two partial unique indexes keep two bound enrolments from holding one id or one
  key. A first provisioning goes over USB only (`cable_required`). The answer carries the provisioning: the broker
  profile and its anchor as typed steps, then `deployment.provision` with its exact text.
- **The confirmation** verifies the device's signed read-back with the bound node key: the firmware's result
  envelope, its trailing `usig` stripped and checked over `MECON-UPLINK-v1`, 0x00, `result`, 0x00 and the bytes as
  received; then `status` `ok` and a `result` that says `provisioned` for this Deployment, revision 1 and (for
  `deployment.provision`) this device's id and key. Anything else is `proof_invalid`. The device then joins the
  fleet, a Companion is assigned to the enrolee, and `devices_identities` keeps, once and unchangeable: the device's
  own id on the broker topics (`device_uid`, 32 lowercase hex), its node key (64 lowercase hex) and the binding proof
  (the nonce and the signature), each id and each key unique across the Deployment.
- **Expiry.** An open enrolment past its time (900 s, or less if asked) is `expired`; a bound one not confirmed
  within 900 s of the bind ends `failed` with its job `unknown`.
- **The jobs module** reads the stored identity: `DeviceTopicIds` (every enrolled `active` device's own id on the
  topics), `DeviceVerifier` (a `resp` envelope opened with the device's enrolled key) and the `Reach` port's
  `node_key`.
- **Not in this slice:** contests of a device id another key claims (the claim is refused and nothing is opened),
  the local unlock secret, the federated assignment event.
- **Tests.** `tests/test_devices_enrolment_cases.py` replays the contract's 39 enrolment cases (`cases/enrol.json`)
  through the routes, all but one; `enr-33` (the unlock secret) is skipped, and so are the steps
  of operations the replay does not map (`readAudit`, capabilities, a device's read and the
  reference's own peeks). `tests/test_devices_enrolment.py` checks the firmware's public vectors, the schema's
  guarantees below the code and the jobs ports. `tests/test_enrolment_enabled.py` checks the `[enrolment]` table, that
  the routes answer 404 without it, a made-up device enrolled end to end (open, bind, confirm) through an app built from
  a config file, that a second confirmation is refused and stores nothing more, and `enrolment status`.

### Device reads

`devices.reads` serves `getDevice` and `listFleetDevices` of contracts/device-management/v1, as core operations the
facade calls (`devices/reads.py`, always served beside `listDevices`):

    POST /device-management/devices/read    {caller, device_id}
    POST /device-management/fleets/devices  {caller, fleet_id, cursor?, limit?}

- **Who.** The resolver decides (`device.read`: the device's assigned user or a Fleet Owner of its fleet;
  `fleet.inventory`: a Fleet Owner of the fleet). A caller with no relation, another fleet's owner, a device or fleet
  that does not exist: `not_found`. A relation without the right (a member of the fleet who is not the device's
  assignee, an Instance Admin who does not own the fleet): `forbidden`. An agent token needs the `fleet` area and, when
  it names a fleet, reads only that fleet. A Device User reads their own device and nothing of the fleet's list.
- **What the core holds.** A device's fleet, role, lifecycle, record revision, assignee, what the device said of
  itself when it enrolled and the last live status it received. These are answered as held: `hardware` and
  `firmware_version` are the device's own unsigned words, each named in `reported` (with `capabilities`), and `presence` is online by the presence rule (a revoked or lost device is never
  online; `since` is the time of the last status held, since the core does not record when a state began, or the time
  the device's record was made when it never sent one) and `last_heard_at` is the time of that status, or null. What
  the core was never told is null and never estimated: `health`, `update`, `name`, `battery`, `uptime` and `packets`. For a device that never
  enrolled `reported` is empty, `firmware_version` null and `hardware` the placeholder `unknown` (the contract requires
  a name). `needs_recovery` is `false`, `identity_sync` `none`. A device whose role is `room_server` or `unknown` is shown
  with that role, which the contract's `Role` does not list.
- **Pages.** The inventory is in device id order (by code unit) after `cursor`, which is the last id of the page before;
  `limit` is 1 to 200 (50 by default). A `limit` or `cursor` out of bounds is 422 `invalid_value`, answered only to an
  owner of the fleet. A device added between two pages is on the page its id falls on, none twice and none left out.
- **Never in an item:** message content, a key or a secret, a location or a device of another fleet; an item is
  built from the members above and nothing else.
- **Tests.** `tests/test_devices_reads_cases.py` replays the contract's cases that read a device or a fleet's devices
  (`acc-01` to `acc-04`, `inv-01` to `inv-09`, `cap-05`: 14 cases) through the routes, comparing the members this core
  holds and an expected null, and checks the rest on its own terms. The route walker does not walk these routes.

### Device lifecycle

`device.remove`, `device.revoke` and `device.report_lost` are previewed and applied through the same
`POST /dm/v1/devices/{device}/previews` and `…/apply` as the job operations, with the body `{"operation": …}` and
nothing else. They carry no job: the apply answer is `202` with `preview_id`, `device_rev`, `audit_id` and
`job: null`. Only an owner of the device's fleet acts; an Instance Admin, a member and an assignee act on none.

- **Preview.** Its `change` names the lifecycle before and after, the assigned user before and after and the user whose
  authorization ends; a removal also names the fleet before and after (`null`). A device that is `revoked` is
  previewed only for `device.remove` and `device.report_lost`, any other operation is refused `device_revoked`; a
  `lost` device is previewed for removal only.
- **Apply.** It needs the confirmation of the preview, and a preview that is stale, expired or consumed is refused,
  as for every operation. Everything happens in one write transaction: the device's open jobs that nothing has sent
  end `refused` with `nothing_ran` (one `job_refused` entry each), its bridge, connector and other device tokens
  end (`enrolment_revoked`, for a removal `device_retired`), the assignment ends, a created broker login is marked
  `removal_pending` (deleted from the broker right after the commit, see
  [Broker administration](#broker-administration)), the
  lifecycle becomes `revoked` (revocation), `lost` (report of loss) or, for a removal, `revoked` with the device out
  of its fleet and out of every view and read, and one audit entry names the operation, the assignee, the
  preview and the audit ids only. A failure at any step rolls the whole change back, so a repeat is safe. A job that
  was already sent is left to end `unknown` at its abandon deadline.
- **Removed.** A removed row, its identity and history are kept, the device is in no fleet, no inventory page, no
  principals view and no read, and every operation on it is `not_found`. Enrolling it again is a new enrolment.
  A removed or non-active device is no longer opened by the device-request verifier.
- **Replay.** A replayed apply of these operations, and any key used for a preview of a removed device, is answered
  with the first answer before the device or the caller's right is looked at.
- **Custody.** The custody of the device's identity key ends in the same transaction, naming the change (see
  [Identity custody](#identity-custody)).
- **Offers.** A pending [offer](#device-offers) of the device is withdrawn in the same transaction, with its own
  `offer_withdrawn` entry after the change's. The offers of a revoked or lost device stay readable.
- **Not held.** This core holds no contests, so there is none to end; the audit has no contest member.
- **Tests.** `tests/test_device_lifecycle.py` covers each operation, the cascade, the repeat after a failure at each
  step and the answers for a removed device; `tests/test_device_lifecycle_cases.py` replays the contract's lifecycle
  cases as far as this core serves them (cases that update, assign, read a health or involve two peers stop at
  the first step the core does not carry). The hand mutants are the `dl-*` ones in `scripts/mutation-jobs.py`.

### Device move

A Fleet Owner moves a device to another fleet they own with `{"operation": "device.move", "fleet_id": …}`, previewed and
applied through the same routes as every change. It is in force at the apply, which answers `202` with `job: null`.

- **The destination** is looked up as any fleet is, at the preview and again at the apply: `not_found` for one the caller
  has no relation to, `forbidden` for one they do not own (an Instance Admin included), `invalid_value` for the fleet the
  device is in. An agent token that names a fleet moves nothing out of it.
- **Busy.** A device with any job that has not ended is `device_busy`.
- **The assignee** stays when they are an active owner or member of the destination; one who left it since the preview is
  `user_not_in_fleet`. **Not built yet:** a move that would end the assignment, which needs the unassignment's identity job
  (Issues #500 and #501). It is refused `not_enabled` and changes nothing; the owner unassigns the device first.
- **What it changes.** The device's fleet and its revision. Its credentials, presence and ended jobs stay. A pending
  [offer](#device-offers) is withdrawn in the same transaction, with its entry in the fleet the device left. No token is
  revoked: one that names the fleet left, or whose minter does not hold the device in the destination, fails the live
  check at its next use, as `contracts/access-tokens/v1` says.
- **Audit.** One `device_moved` entry names both fleets (`fleet_id`, `from_fleet_id`) and is in the log of each. What came
  before stays with the fleet the device left.
- **Tests.** `tests/test_device_move.py`, and the contract's cases `lc-01`, `lc-02`, `lc-04` and `lc-14` whole and `lc-06`
  in part in `tests/test_device_lifecycle_cases.py`. The hand mutants are the `mv-*` ones in `scripts/mutation-jobs.py`.

### Device offers

A Fleet Owner offers a device to an account of its fleet, or to an email address, with `device.offer`, previewed and applied through the same
routes as every change, and reads a device's offers with `listDeviceAssignmentOffers`:

    POST /device-management/offers/list  {caller, device_id}

- **The request** is `{"operation": "device.offer", "account_id": …}` with an optional `expires_in_s` (300 to 604800
  seconds, 604800 when absent), or `address` in place of `account_id`.
- **Refused where an assignment would be**, at the preview and again at the apply: `unsupported` (not a Companion),
  `user_not_in_fleet`, `device_assigned` and `assignment_limit`.
- **The apply** answers `202` with `job: null` and the `offer` (`aoff-<n>`, `pending`). It assigns nothing, makes no job
  and leaves the device's revision and credentials as they are. The audit has one `offer_made` entry, ids only.
- **One pending offer per device.** The preview names the pending offer it would withdraw. The apply withdraws that one
  in the same transaction, with an `offer_withdrawn` entry that names the newer offer. A pending offer made since the
  preview makes it `stale_preview`. An audit that cannot be written refuses the apply and keeps the older offer.
- **An offer to an address** needs no account and no membership. The address is trimmed and lower-cased as the identity
  module does it, and nothing says whether it has an account: the preview (`offer_address`), the apply and the offers
  (`offered_to`, never an `account_id`), the refusals and the device's audit (the offer's id, never the address) are the same.
  - When it has none, the apply makes an `invited` account and its 7-day invitation in the same transaction, and mails the
    link once that has committed. An address that is still `invited` is invited again: its earlier links stop working, and
    the name and the Instance Admin flag an operator gave it stay. An active or a disabled account gets no mail.
  - A mail that fails or is dropped changes no answer; the owner offers again to send another.
  - Without `[identity.smtp]` every address is `not_enabled`.
  - An owner makes at most 50 such offers a day, and each counts in the instance-wide mail cap (200 an hour), whatever the
    address. Past either the apply is `unavailable`, retryable, and nothing is made.
  - The invitation is in the identity audit, which only an operator on the host reads: the account's id, no address.
  - **Known limit:** inviting takes a few more writes than not inviting, so the apply's time is not strictly the same.
- **Expiry is the clock's.** A pending offer reads `expired` from the second it expires, with no sweep and no audit entry.
- **The list** has every offer of the device, newest first, for a Fleet Owner of its fleet only. The offers of a revoked
  or lost device stay readable.
- **Withdrawal.** Any owner of the fleet withdraws a pending offer with `device.offer_withdraw` and its `offer_id`,
  previewed and applied, with one `offer_withdrawn` entry. An offer that is not the device's is `not_found`; one no longer
  pending is `offer_expired`, `offer_answered` or `offer_withdrawn`, at the preview and again at the apply.
- **The offered account** lists the open offers made to it and declines one, while `[assignment_offers]` is on
  (`devices/offer_answers.py`, reader-core draft 22):

      POST /reader/assignment-offers/list     {caller}
      POST /reader/assignment-offers/decline  {caller, offer_id, idempotency_key}

  - The list has the caller's own `pending` offers only, newest first. It names the offerer by display name, or `a fleet
    owner` when the account has none; never by address or account id.
  - A decline makes the offer `declined` and writes one `offer_declined` entry. It assigns nothing, and asks nothing of the
    offerer or of who holds the device.
  - Refusals, in order: `not_found` (another account's offer too, for its offerer as well), `conflict` (the key was used
    for another request), `offer_expired`, `offer_answered`, `offer_withdrawn`. A refusal records nothing, so its key may
    be used again. The same request under its key gets the first answer again.
  - No agent token reaches either operation.
  - The session lookup reports `assignment_offers: unavailable` even when the table is on, because `available` promises
    the accept too (Issue #491).
- **Not built yet:** the accept (Issue #491), the answer to an offer made to an address (Issue #496), and the withdrawal when the account leaves the fleet (Issue #494).
- **Tests.** `tests/test_device_offers.py`, `tests/test_device_offer_address.py`, and the contract's cases `off-01`,
  `off-02`, `off-03`, `off-05`, `off-07`, `off-17`, `off-22` and `off-27`
  in `tests/test_devices_enrolment_cases.py`; `tests/test_offer_answers.py` for the offered account. The hand mutants are
  the `of-*`, `oa-*`, `ow-*`, `oe-*` and `an-*` ones in `scripts/mutation-jobs.py`.

### Broker administration

A broker administration port lets the core create, read and delete a device's broker login and role through
Mosquitto's dynamic-security plugin (`devices/broker_admin.py`). `DynsecAdmin` encodes each call as one JSON document
published on `$CONTROL/dynamic-security/v1` and reads the answer from `$CONTROL/dynamic-security/v1/response`; the wire
is a `Transport` (`PahoTransport`: one short session per request with the administrator login, its password read from
`credential_file` at every request).

```toml
[broker_admin]                  # optional; without it the core administers no broker
url = "mqtts://broker-a.example.org:8883"
login = "core-admin"            # the administrator login, never the Backend's own
credential_file = "/run/secrets/broker_admin_credential"
writer = false                  # the default; true only on the one core that writes broker administration
```

- **One writer.** Only one Backend may write broker administration at a time, and the hand-over is a deliberate
  switch: `writer = true` on exactly one core. A core without it refuses every write (`create_device`,
  `delete_device`) with `AdminWriterRefused`, code `not_admin_writer`, before anything is sent. Reads stay allowed.
- **Scope.** A device's role holds only its own topics, derived from `contracts/broker/v1` (`roles.device`): it
  publishes `mecon/<device_id>/resp`, `/status`, `/probe` and `/ev/+`, and it subscribes `mecon/<device_id>/req` and
  `/probe` (a subscribed topic is granted as `subscribeLiteral` and `publishClientReceive`), with no wildcard device
  level. The client's id equals its login, `mecon-<node8>` (the first 4 bytes of the node key as 8 hex digits). Keep
  the plugin's default ACL access denied, so that a client holds only what its role grants.
- **Create, read, delete.** `create_device` refuses (`already_exists`) when the client or the role exists, and undoes
  what it made on a part-way failure; `delete_device` removes the client and the role (`not_found` when neither
  exists); `get_device` returns the client and its role, or None.
- **The password** is sent once, inside the `createClient` command. It is never logged (commands are logged redacted),
  never in a refusal, never returned by a read-back (a fixed allowlist of fields) and never stored by the core.
- **The device lifecycle.** With `[broker_admin]` configured and `Enrolments.broker_enrolment` set (`create_app` sets
  it from the config, given the enrolment path's `device_password(device_uid, node_key)` supplier), a completed
  enrolment creates the device's login and role after the enrolment has committed. A refusal there is logged by name
  and does not undo the enrolment. `DeviceEnrolment.removed` deletes them; a revocation, report of loss or
  removal (see [Device lifecycle](#device-lifecycle)) marks the login `removal_pending` and, once that has committed,
  removes it as below.
- **Repairing a login.** An enrolment is stored first and its broker client created after it, so a stop between the
  two leaves an enrolled, active device with no login. The core records each login it created or found in
  `devices_broker_logins` (state `created`). `mecon-core broker ensure-client DEVICE` repairs one device: it reads the
  broker back, creates the client when it is missing (deleting a leftover role of a create that stopped half-way) and
  does nothing when the client exists with the device's own role, recording the login either way and writing an audit
  entry (`broker_client_created`) only when it created one. Enrolment runs the same step, so the normal path and the
  repair are one code path. The command connects to the broker with its own MQTT client id (`<login>-cli`), so it can
  run beside the serving core; a broker that pins the admin's client id refuses it, and the service is stopped first
  then. The command has no source for a login password, so it refuses to create a client
  (`no_password_source`) and only records one that exists; it also needs `[broker_admin]` (`no_broker_admin`) and, to
  write, `writer = true` (`broker_refused`, naming `not_admin_writer`). It refuses an unknown device (`not_found`), one
  that was never enrolled (`not_enrolled`), one that is not active (`device_revoked`), and a login that another device's
  node key shares or that the broker holds with other roles (`client_id_collision`, naming the other device or the
  roles); nothing is created or recorded then. `mecon-core broker sweep` prints how many active enrolled devices have
  no login on record; the service logs the same count once at start (`broker sweep: N enrolled device(s) without a
  broker login`). Both only count: nothing is fixed by itself.
- **Removing a login.** A revoked or removed device's login and role are deleted from the broker in two steps, so a
  revocation never waits on the broker. The operation that revokes or removes a device calls
  `broker_ops.mark_login_removal` inside its own write transaction: a login in state `created` becomes
  `removal_pending` (the login stays on its row), and a device with no login or a `removed` one has nothing to do.
  After the commit the app calls `broker_ops.retire_login` in a task of its own, so the answer does not wait for the
  broker (or, for several, `remove_pending_logins`), which deletes the
  client and role (already gone on the broker counts as done) and writes state `removed` with an audit entry
  (`broker_login_removed`) in one write. A broker that is down leaves the login `removal_pending` and the call returns
  `removal_pending`, never an error. Only the broker's own "not found" answers count as already gone; any other refusal
  leaves the login pending. A retry round takes the pending logins least recently tried first (a failed attempt moves
  its row to the back) and stops at the first broker it cannot reach. The serving core, with `[broker_admin]` and enrolment configured, retries every
  pending login right after its start and then every 300 s (`MECON_BROKER_RETRY_S` overrides), logging `broker login
  removal: N removed, M pending` when either is not zero; the same retry also picks up a `created` login whose device is
  no longer active (a revocation that landed during a repair). `mecon-core broker retry-removals` runs one retry and
  prints `N removed, M pending`; `mecon-core broker remove-login DEVICE` does the whole removal for one device (the
  operator's path) and prints `removed`, `removal pending` or `none`; an active
  device is refused (`device_active`), since deleting its login would lock a live device out. Both need
  `[broker_admin]` (`no_broker_admin`) and `writer = true` (else `broker_refused: not_admin_writer`); the periodic
  retry runs only on the core that has `writer = true`. `device_facts` reports the state as `broker_login` (None,
  `created`, `removal_pending` or `removed`).
- **Tests.** `tests/test_broker_admin.py` runs the port against a fake transport (encoding, scope against the contract
  file, the guard, the password); `tests/test_broker_admin_mosquitto.py` runs it against a real Mosquitto with the
  plugin and is skipped without `mosquitto`, `mosquitto_ctrl` and the plugin library. Its mutants are `ba1` to `ba23`
  (`python scripts/mutation.py ba1 ba2 ...`); `tests/test_broker_ops.py` covers the repair and the sweep (mutants `bo1`
  to `bo23`), and `tests/test_broker_removal.py` the removal.

### The capability resolver

`mecon_core.access` is the one place the core decides what a caller may do. It is framework code: of the modules it
imports only `identity.api` and `tokens.api`, and it reads the devices module only through its two views.

- **The table.** `CAPABILITIES` gives each capability its resource kind (device, fleet, account, enrolment), the
  principals allowed to use it, whether it can return content (message text, keys or another person's private data)
  and whether the core serves it. The reader rows are `devices.list` and `events.device_status` (the device's
  `assigned_user` only) and `events.read` (the caller's own account). The device-management rows are its profile's
  allowlist, principal for principal; a test compares them. No row allows `fleet_member`, which is a relation and
  never a permission, and no content row allows a Fleet Owner, a member or an Instance Admin. Each row also names
  the session-lookup area an agent token must hold to use it (none for `tokens.manage`: no token reaches it) and
  whether it writes. The three reader rows, `tokens.manage` (the caller's own account) and the three enrolment rows
  (`enrolment.create`, `enrolment.complete`, `enrolment.read`) and the two device-read rows (`device.read`,
  `fleet.inventory`) are served, and `jobs.read` and `brokers.read` (this core's own rows); no other device-management row
  is.
- **`authorize(conn, caller, capability, resource_id)`**, on every call, in this order:
  1. the session: it must exist, belong to `user_id`, be neither ended nor expired, and its account must be
     `active`. Read from the tables each time, so a session that ended after the facade's lookup is refused
     (`session_ended`). A `session_ref` that is a token id (`tok-<n>`) names an agent token instead: it must be live
     now and minted by `user_id` (see [Access tokens](#access-tokens)); the caller is then its minter, narrowed to
     the token's areas (`forbidden` outside them), to writes only with `write` access, and to its fleet when it names
     one (`not_found` outside it, and every list scope bound to that fleet);
  2. the capability: an unknown name, or one the core does not serve, is `unavailable`;
  3. the caller's principals toward the resource, read from the views: the assignee (a live assignment of an active
     account), a fleet's owners and members, and `instance_admin` from the account's flag, read now. A principal the
     row allows: allowed. A relation without permission: `forbidden`. No relation, or no such resource: `not_found`.

  A row that allows no one refuses everyone, and a read error is 503 `core_unavailable`, never an allow. Nothing is
  cached: a reassignment, a demotion or a removed role applies from the next call. A change of the admin flag or the
  account's state ends the session (see [Identity](#identity)).
- **Lists** are scoped in SQL: `scope()` gives the subquery of ids the caller reaches through the allowed
  principals, which a list joins in its own query. A Fleet Owner's device list holds only the devices assigned to
  them; an Instance Admin's holds none they are not assigned.
- **Cursors** are opaque: base64url of the list name and the last key the caller was shown, and an HMAC-SHA256 over
  the list name, the caller's account id and that payload, under a third key derived from `identity.hmac_key_file`.
  Another list's cursor, another account's cursor, a changed one or one over 512 characters is 422 `invalid`, never
  the first page. A cursor works across the account's sessions.
- **`/lookup`'s `capabilities`** come from `areas()`. A capability area is `available` only when the core serves
  its capability and the resolver allows it for the account: `devices` and `events` are `available` for every live
  caller (one with no device gets an empty list); `messaging`, `send` and `observations` have none yet. `fleet` and
  `admin` are role facts of the account, not served capabilities, read on each call with no cache: `fleet` is
  `available` when the account holds the owner role on at least one fleet (an empty fleet counts, since the role
  lives in the fleet-role table, not in a device), `admin` when the account is an Instance Admin now. They are
  independent of each other, advisory only and grant nothing; every operation is authorized on its own. An account
  that is not active gets every area `unavailable`. The lookup of an agent token reports `fleet` and `admin` only when
  the token holds that area (as its minter's role, read now), `forbidden` otherwise, so a token never reports an
  area it was not minted with.
- **Routes.** A caller-scoped route is declared with `core_operation`, which checks, in order, the service token
  (401), the body and its `caller` (422), the operation's own first check if it has one (the tokens routes' refusal
  of a bearer), whether the core can answer (503), then calls `authorize`; for an agent token it then counts the
  token's per-minute limit (429 `rate_limited` with `Retry-After`) and records the use (`last_used_at`, and for a
  write capability the audit entry, before the operation runs), and passes the decision to the operation. reader-core's answers: `session_ended` is 403; `not_found`, `forbidden` and
  `unavailable` are the same 404 `{"code":"not_found","retryable":false}`, so no call is an existence oracle. A test
  walks the app's routes: each is a `core_operation` or on the fixed list of routes that are not caller-scoped
  (health, `/lookup`, `/revocations`, sign-in and sign-out). Another test checks that only `access.py` makes an
  allow decision.

### The reader-core operations

These, the [message history](#message-history) and the [messaging identities](#messaging-identities) operations are `core_operation`s, so the service token, the body,
the core's availability and the caller's session are checked first, in that order, as reader-core says.

- **`listDevices`** (`POST /reader/devices/list`, capability `devices.list`): the devices assigned to the caller now.
  The list joins `scope()` in its own query and is paged by device id: a page holds `limit` (1 to 200, default 50)
  devices whenever that many remain in scope, and `next_cursor` is a signed cursor holding the last id shown, or null
  on the last page. A cursor from another list or another account, or a changed one, is 422 `invalid`. A Fleet
  Owner lists only the devices assigned to them, an Instance Admin none they are not assigned. A reassignment applies
  from the next call; a cursor from before it is used only as a position inside the current scope, so it shows
  nothing of a device the caller no longer holds. `reachability` and `last_seen` are the last live status the core
  received for the device, read on the call: `online`; `stale` once a device that said online itself has been silent
  for more than 600 seconds; `offline`; `unknown` (and a null `last_seen`) when no live status ever came. A revoked or
  lost device is never online. `firmware_version` is what the device reported when it enrolled, or null, and
  `enrolment_state` whether it did. The core is told no battery level: `battery_pct` is null, `capability_evidence`
  empty, and `observed_at` is when the device's record last changed.
- **`readEvents`** (`POST /reader/events/read`, capability `events.read`): the event log after a cursor, filtered
  in the read's query. A row reaches the caller when its audience is the caller's account (`authorization_changed`),
  or when it is a device's `device_status` (capability `events.device_status`) and the caller held the device both
  when the row was recorded and when it is read. The holder at write time is recorded with the row (`holder_id`,
  messaging step 2: a time column cannot tell two assignments in one second apart); the holder at read time is the
  caller's live assignment then. So a former assignee's older cursor replays nothing about the device, a new
  assignee reading from a cursor of before the move gets no status of the former assignee's period, and a status of
  a device no one held reaches no one. Cursors and
  event ids are global positions, `evc_<n>`: a null cursor starts from now; one this core never issued, or one whose
  rows have been pruned, is 410 `cursor_expired`. The read is a long poll of up to `wait_s` (at most 25 s): every
  0.5 s a round re-checks the session (an ended session is 403 `session_ended`) and the caller's scope, and the
  answer comes as soon as a round finds an event. A batch holds one envelope per kind and resource, the newest, and
  its `cursor` is past everything the batch covers. Rows are kept 7 days (pruned once a minute; the newest row is
  always kept, so positions never restart).
- A reassignment (an unassignment, then an assignment) sends `authorization_changed` to the former and to the new
  assignee, written by the assignment triggers, and to nobody else. The core ends no session for it: scope is read
  from the tables on every call.

### Message history

The core serves reader-core `listConversations`, `getConversation`, `markConversationRead` and `listMessages`
(`POST /reader/conversations/list`, `/get`, `/mark-read` and `/reader/messages/list`). Messages enter through
`messaging.api.record_message`, in the caller's write transaction. **Nothing in the core receives messages yet**, so a
running core's history is empty.

- **Scope.** A conversation records its device and the account that held the device when the messages were recorded.
  Each query requires both: the caller is that account, and the device is assigned to them now (capability
  `messaging.read`, the assignee only; a Fleet Owner and an Instance Admin read no one else's). A user a device was
  taken from reads nothing of it, a new holder gets nothing of the former holder's history, and a conversation that is
  missing or not the caller's is the same 404. Conversation ids are therefore per caller. A message for a device no one
  holds is not recorded.
- **Order.** Messages are ordered by the order the core recorded them in, newest first; conversations by their newest
  message's time. Lists are paged with signed cursors (`limit` 1 to 200, default 50); a cursor of another list, account
  or conversation is 422 `invalid`.
- **Read marks.** `markConversationRead` (capability `messaging.mark_read`; an agent token needs `write` access) moves
  the account's mark up to a message of the conversation, never back; an `up_to` that is not one of its messages is 422
  `validation_failed`. `unread_count` counts every message above the mark. With no mark, the messages recorded before
  the account first signed in are read (the initial read mark; `identity` keeps that first sign-in after the session is
  gone). The count is capped at 999, with `unread_count_capped: true` above it.
- A conversation is one device identity with one contact or channel. `record_message` with a packet hash the
  conversation already holds records nothing new.
- Not built: no `message` or `conversation` event is emitted, history has no retention, and `/lookup` still reports
  `messaging` as `unavailable`, since contacts and channels are not served.

### Messaging identities

The core serves reader-core `listIdentities` (`POST /reader/identities/list`, capability `messaging.read`), the whole
list. Identities enter through `messaging.api.record_identity`, in the caller's write transaction. **Nothing in the core
records identities yet**, so a running core's list is empty.

- **Scope.** An identity belongs to one account and is listed to that account alone, the one recorded first first. Its
  `device_id` names the Companion that carries it only while the caller holds that Companion; otherwise it is null. So an
  account a Companion was taken from keeps its identity with no device, and the new holder gets nothing of it. An agent
  token bound to a fleet gets only the identities a Companion of that fleet carries.
- **Sending.** A Companion carries at most one identity that may send (a partial unique index); a newer one takes the
  older one's place. Any other identity on it only receives. `can_send` is true only when the identity may send, the
  caller holds its Companion and the caller's `send` area is `available`; a running core serves no send yet, so it is
  false for every identity.
- The core stores the public key and answers its first 8 hex digits. It never stores a private key here (see
  [Identity custody](#identity-custody) for the sealed copy).
- The members of the chat extensions (`primary`, `send_authorization`, `paths`) are absent until the core serves those.

### Sends

reader-core `createSendAttempt` and `getSendAttempt` (`POST /reader/send-attempts/create` and `/get`; capabilities
`messaging.send` and `messaging.send_read`, the assignee only, and the `send` area for an agent token, with `write`
access to create). **A running core does not serve them yet**, so both paths answer 404: the core holds no directory of
identities, contacts or channels, no radio profile and no operator's send switch, and builds no radio packet.
`create_app(..., sends=messaging.api.SendPorts(directory, packets))` serves them with those supplied through two ports:

- `SendDirectory`: the sending switch, an identity (whose it is, which Companion carries it, whether it may send),
  whether an account can address a contact or channel, and the radio budget.
- `SendPacketPort`: the device command that transmits an accepted send. It is stored in the job, so it never holds key
  material.

The account's own attempt under the `client_attempt_id` is answered first, before every check below: 200 with the attempt
held for the same request, 409 `conflict` for another. So a repeat of an accepted send is never refused because sending
was switched off or its device, identity or target went away since.

A new attempt is checked in the contract's order and, in one write transaction, recorded: 404 `not_found` (an identity that is
not the caller's, or a target the caller cannot address), 403 `sending_disabled`, 403 `identity_device_absent` (no
Companion carries it: none at all, one the caller no longer holds, or a revoked or lost one) or `identity_receive_only`,
422 `scope_not_available` (the core offers no region scope, so any `scope_id`), then 422 `over_budget` (UTF-8 bytes).
`client_attempt_id` is per account.

A new attempt is `queued`, hands one job to the job store (caller: the account; idempotency key: the attempt id, so one
attempt has at most one job) and, to a channel, makes the conversation, which is listed before it holds a message. If any
part fails nothing is recorded. `getSendAttempt` answers only the account that made the attempt while it still holds the
device, and otherwise the same 404 as for a missing one.

The status moves only along `queued` → `duty_held` → `transmitted` → `timed_out` → `acked`, where a step may be skipped,
any status before `acked` may end `unknown`, a send not yet transmitted may end `failed`, and `acked` is for a contact
only; the schema holds the same table. A later worker reports through `messaging.api.record_send_status`. **Nothing in
the core calls it yet**, so an attempt stays `queued`. Also not built: `attempt_status` events, send options, local
send reports and a send rate limit (`throttled`). `tests/test_sends.py` holds these rules (mutants `sa1` to `sa21`), and
the published send cases are replayed in `reader-backend/tests/test_core_interop.py`, which answers their identity,
contact and channel lists from the test's directory.

### An operator's reads

What a tool with an agent token (or a session) reads of the Deployment's work, each a `core_operation` with one area:

    POST /device-management/jobs/list         {caller, device_id?}     listJobs         fleet
    POST /device-management/jobs/read         {caller, job_id}         getJob           fleet
    POST /device-management/enrolments/list   {caller}                 listEnrolments   fleet
    POST /device-management/enrolments/read   {caller, enrolment_id}   getEnrolment     fleet
    POST /jobs/brokers/status                 {caller}                 getBrokerStatus  admin

- **The area.** A token without the route's area is `forbidden`, whatever else it holds; `admin` does not stand in for
  `fleet`. A token that names a fleet reads the jobs and enrolments of that fleet only, and never the broker status.
- **Jobs.** The caller's own jobs and those of the enrolments the caller opened or is named by. Every core serves the two
  reads, over what is stored: they open no job store, because opening one is a boot that ends the leases of the broker
  worker's. The previews, the apply and the cancel are still served only to an app given a `DeviceJobs`, which no
  configuration does. A job written straight to the job store, not through a preview, has no caller's record and is in no
  list.
- **Enrolments.** `listEnrolments` lists exactly what `getEnrolment` answers the caller, oldest first, with no nonce in it.
  Both need the `[enrolment]` table.
- **The broker status** (contracts/admin-api/v1, `jobs.broker_status`; capability `brokers.read`, an Instance Admin's
  alone) is what this core's own broker sessions say: each broker of `[broker]` as `broker-1` (the primary), `broker-2`
  and so on, with its `host:port` as the label, whether a session is up, when it began, how many topics it is subscribed
  to, how many devices are online on it, unknown and offline, and the messages dropped since the start by reason. A core
  without `[broker]` lists none. It holds no login, credential or device id.
- **Tests.** `tests/test_token_reads.py`: every route against every area, the fleet bound, the nonce, the job store left
  alone, and each figure of the status.

### Fleet reads

Three more device-management operations (contracts/device-management/v1), each a `core_operation` of the module
`mecon_core.fleets` (`reads.read_routes`); its queries are in the devices module (`devices/fleet_reads.py`), which
alone reads its tables. An answer is `{code, retryable}` on a refusal, as for enrolment: a session that ended is 401
`unauthenticated`, no relation 404 `not_found`, a relation without the right 403 `forbidden`. Who may see what is the
resolver's decision on the profile's rows (`fleets.list`, `fleet.accounts`, `device.read`), never made in the route,
and the reads write nothing and audit nothing.

- **`listFleets`** (`POST /device-management/fleets/list`, `{caller}`): the fleets the caller owns, by name and then id,
  each with its id, name, device count, owner count (enabled owners) and `health_policy` (no fleet has a policy of
  its own yet: every fleet shows the default, 86400 s). An account that owns none (a member, a Device User, an
  Instance Admin who owns nothing, a stranger) is answered an empty list, not a refusal; being a member or an
  Instance Admin adds no fleet. A fleet with no owner is listed to nobody, since nobody owns it, and the core logs a
  warning with its id when it answers (`mecon-core check` reports it too). A token without the `fleet` area is
  answered the same empty list, not a refusal (it owns nothing it may show).
- **`listFleetAccounts`** (`POST /device-management/fleets/accounts`, `{caller, fleet_id}`): a Fleet Owner of the
  fleet reads the enabled owners and members, each once, as `user_id` and `display_name` and nothing else (no
  address, no role, no device), by name and then id; an account with no display name, or whose stored name is its own
  address (what the identity module keeps when none is given), is shown by its id: an address is never shown. A member and
  an Instance Admin who does not own the fleet are 403 `forbidden`; no relation, or no such fleet, is 404
  `not_found`. So an Instance Admin who owns nothing is shown no fleet and none of its members: only what the
  admin's own fleets hold.
- **`getCapabilities`** (`POST /device-management/capabilities`, `{caller, device_id?}`): the devices the caller is
  the assignee of or a Fleet Owner toward, by device id, each with the principals held (`assigned_user`,
  `fleet_owner`, `instance_admin`), its `fleet_id` and `role`, and the operations of the profile's allowlist that
  those principals allow, in the profile's order (a Device User's are `device.read` and `health.read`; the
  enrolment operations and the fleet reads belong to no device). Each is `allowed` (an operation that writes is not
  `allowed` to an agent token of read access, the resolver's own rule) and either `available` or `unsupported` with a
  reason. An operation this core does not serve (its capability row is not `served`: today every one but `device.read`)
  is `unsupported` with the reason "This Backend does not serve this operation yet." and stays `allowed` (the
  caller's principals allow it), whatever the device could do; of the rest, the operation does not apply to the device's role (assignment and offers are a
  Companion's; region and power settings a Repeater's), its credentials are revoked or lost (the Backend's own reads,
  and a removal, stay available; an assignee is none), no release can be shown newer than a version it never
  reported, or it did not advertise the capability (the `hello` it enrolled with: `health.read`, `diagnostics.read`,
  `logs.read`, `update.ota` or `update.serial_dfu`, `config.apply`, `region.set`, `power.saving`, `reboot`,
  `cli.run`, `stream.logs`). A device that advertised nothing, or was never enrolled by a `hello`, is unsupported
  for each of them. With `device_id` the answer is for that device: no relation, an unknown device or one of another
  fleet is 404, as is a caller that holds no principal toward it and is neither a member of its fleet nor an Instance
  Admin (the former assignee of a revoked device, as the list leaves it out); a relation that grants no operation (a
  member of its fleet; an Instance Admin who does not own it, who holds `instance_admin` and no operation) is an
  entry with none. The answer also names the caller (`user_id`, `is_admin`, `owned_fleets`) and the features of this
  version: a feature is `available` when this core serves one of the operations it stands on (the enrolment feature
  only while the enrolment routes are mounted, which `create_app` tells the reads) and `not_enabled` with the same
  reason when it serves none; `downgrade` is `not_enabled`. A device whose role the contract does not name
  (`room_server`, `unknown`) is not listed, and asked for by `device_id` is a 200 with no device; `needs_recovery` is
  false, since the core holds no recovery state yet; and a contested device is not known, for the same reason.

An agent token reads these only with the `fleet` area, and a token that names a fleet sees that fleet alone (an
account that owns no fleet, or a token without the area, is answered the empty list). The contract's own cases for
the three reads (`cases/fleets.json`, `cases/discovery.json`) are replayed in `tests/test_fleet_reads_cases.py`; the
cases of other operations that ask these reads after a change the core does not serve yet are not. Where a case
expects an operation `available` (or unsupported for a device's own reason) that this core does not serve, or a
feature `available` that it does not serve, that one assertion is skipped, not the rest of the case (cap-01, cap-02,
cap-03 and cap-05; named in the test file): the core answers what is true, not what the case says.

### Fleet receivers

`GET /fleet-receivers` ([`fleet-receivers/v1`](../contracts/fleet-receivers/v1/openapi.yaml)) answers the public map
feed's one question: which receivers are in the instance owner's fleets (`own`) and which are in any fleet (`fleeted`).

- **Its own token.** `[fleet_receivers] token_file` (mode 600, at least 32 bytes) is accepted for this route and nothing
  else. The core refuses to start when it holds the facade's token. Without `Authorization: Bearer`, or with a wrong
  token, the answer is 401 `service_unauthorized` and nothing is read.
- **The owner.** `[fleet_receivers] owner_account_id` names the instance's owner. `own` is every receiver of a fleet
  that account owns (the `owner` role, not `member`). An owner that is not an enabled account is answered 503
  `core_unavailable`, never empty sets, so the feed publishes nothing.
- **Receivers.** A receiver is an enrolled device, named by its node key in lower case. Every enrolled device is in
  `fleeted`, whatever its lifecycle: a revoked or lost one stays, since leaving it out would make its hearings count as a
  fleet-less receiver's, which the public map lists. A device removed from its fleet stays in `fleeted` for the same
  reason and leaves `own`. A device that never enrolled has no key and is in neither set.
  The core stores no Companion key yet, so a gateway is listed under its node key only.
- **Whole sets and versions.** Both sets are built at each request and sent whole. Over 10,000 keys in a set, or over
  2 MiB in all, is 503 `too_many`, never a shortened list. `version` (a hash of both sets) is the quoted `ETag`, and a
  matching `If-None-Match` is 304. Every answer is `Cache-Control: no-store`.
- **Tests.** `tests/test_fleet_receivers_cases.py` replays the contract's 15 cases on a real core. Its mutants
  `frx1`-`frx12` are guarded.

### Isolation and the route walker

The tests hold the access rules in a world of two fleets: north (an owner who holds no device; members alice, who
holds devices, and dora and bram, who hold none) and south (an owner who holds no device; carol, who holds one), an
Instance Admin in no fleet and a stranger in no fleet. Every account's address, display name and id, and every
device's id and label, is a planted private value (a canary) that belongs to that account, to the device's assignee,
or to no one for a device no one holds.

- **Isolation** (`tests/test_isolation.py`): each caller lists only the devices assigned to them and receives only
  their own devices' `device_status`; a missing device and a device the caller has a relation to but no permission on
  (an owner or member of its fleet, the Instance Admin) get the same 404, byte for byte; a reassignment moves the
  list on the next call, an older list cursor and an older event cursor give the former holder nothing of the device,
  the new holder reading from a cursor of before the move gets no status of the former holder's period, a status of
  a device no one held reaches no one, and only the two assignees get `authorization_changed`; disabling an account ends its sessions at once, its devices
  are unassigned with the actor `system`, and no one else gains them. The same is run through the facade over HTTP and
  server-sent events (`reader-backend/tests/test_core_isolation.py`): `GET /devices`, `GET /events` with both
  assignees' streams open during a reassignment, a reconnect with an older `Last-Event-ID`, and a disable that ends
  an open stream with `session_revoked`.
- **The route walker** (`tests/walker.py`, `tests/test_walker.py`) reads the app's route table and classifies each
  route: a `core_operation` by its operation name, any other route by its path. It calls every route as each caller
  (the Instance Admin, both owners, the members, the device users and the stranger): health and the revocation feed
  once, `/lookup` with the caller's own credential, the sign-in routes through a whole sign-in, `listDevices` with
  every page followed, `readEvents` from now and from the start of the log, and sign-out last. It fails when an
  answer or an event holds a canary that is not the caller's (in clear or inside a base64url value such as a cursor),
  when a route was never called, when a `core_operation` answered no caller 200, and when a route exists that it
  cannot classify. A new operation is therefore walked from its first commit, and its author adds its class and its
  requests to the walker before it can pass. Today's routes and their classes: `/healthz` and `/readyz` (health),
  `/revocations` (the service feed), `/lookup` (session lookup), the four sign-in routes, `listDevices` (a list),
  `readEvents` (events), `createSendAttempt` and `getSendAttempt` (sends, walked with the ports supplied: a planted
  attempt of each held device, tried by every caller), `/reader/logout` (sign-out), and `mintToken`, `listTokens` and `revokeToken` (tokens: each
  device holder has minted a bridge token for each device it holds before the walk; the walker mints an agent token
  and a bridge token for each device the caller holds, lists, revokes its last mint and tries every other person's
  token id; for mint and revoke, a success answered to any caller meets the rule that some caller is answered 200).
- **No export route exists.** A future export is a `core_operation` like any other list, and the walker covers it.
- No Admin API exists yet; when it comes its routes are `core_operation`s, walked the same way. The capability table
  test (no content row allows a Fleet Owner, a member or an Instance Admin) is also checked for every capability a
  walked route uses.

### Operator commands

```sh
mecon-core [--config PATH] fleet create NAME --owner ACCOUNT          # prints the fleet id
mecon-core [--config PATH] fleet grant FLEET ACCOUNT --role owner|member
mecon-core [--config PATH] fleet remove FLEET ACCOUNT
mecon-core [--config PATH] device add FLEET --role companion|repeater --label LABEL   # prints the device id
mecon-core [--config PATH] assign DEVICE ACCOUNT                      # prints the assignment id
mecon-core [--config PATH] broker ensure-client DEVICE                # see Broker administration
mecon-core [--config PATH] broker sweep                               # counts enrolled devices without a login
mecon-core [--config PATH] unassign DEVICE
mecon-core [--config PATH] access audit [--fleet FLEET | --device DEVICE]
```

- Like the identity commands, each runs one `BEGIN IMMEDIATE` transaction on its own connection, beside a serving
  process or without one, with its audit entry (actor `local operator`) in it. A refusal goes to stderr with its
  code, for example `assign refused: the device is assigned already; unassign it first (device_assigned)`, and exits
  1 with nothing changed. A change whose audit entry cannot be written is refused as `unavailable`.
- `ACCOUNT` is an account id or its current address; fleets and devices are named by their ids. Names and labels are
  1 to 64 characters.
- `access audit` prints the entries as JSON lines: ids and times only.
- They are local commands, not routes: they do not go through any authorization of a caller.

## Access tokens

The `tokens` module implements the access-tokens contract (`contracts/access-tokens/v1`) in the core: three classes
of token, each minted by a person at a browser session, never by a token.

| Class | Bound to | Who mints it | Default lifetime | Cap |
|---|---|---|---|---|
| `agent` | areas and an access (`read` or `write`), optionally a fleet | an Instance Admin | 30 days | 365 days |
| `bridge` | one device | its assigned user, an owner of its fleet, an Instance Admin | 24 hours | 7 days |
| `connector` | one device | an owner of its fleet, an Instance Admin | 90 days | 365 days |

- **Mint, list, revoke** are core operations (`POST /tokens/mint`, `/tokens/list`, `/tokens/revoke`, capability
  `tokens.manage`) the facade calls for a browser session. Checks come in the contract's order: a presented bearer
  (`bearer_presented`) or a caller that is itself a token is 403 `token_cannot_mint` before anything else; then the
  session (401 `unauthenticated` when it ended or its account is not enabled); then the class, who may mint it, the
  binding and label (422 `invalid_value`; a device the caller may not know is 404 `not_found`, one it knows but may
  not hold as the class needs is 403 `forbidden`), the fleet (404 `not_found`, or 422 `fleet_mismatch` when the
  device is not in it), the rate limit, and the expiry. A lifetime under 60 seconds or over the class's cap is 422
  `invalid_expiry`, and a rate limit outside 1 to 600 a minute is 422 `invalid_value`: refused, never clamped.
- **The secret** is `mtk_` and 256 random bits in hex, returned once by the mint. Only its sha256 is stored; the
  database refuses any other value in that column. A list shows the token's record, never its secret or hash.
- **On a throwaway test stack only**, `mecon-core token mint --account ADMIN --area AREA` mints an agent token with no
  browser session and prints its secret. It is refused, before the config or the data directory is read, unless the
  process runs with `MECON_TEST_STACK=1`; only [`deploy/throwaway`](../deploy/throwaway/README.md) sets that
  (`scripts/test_throwaway_flag.py` fails on any other file that names it). Who may mint, the binding, the lifetime and the audit entry are the mint's own.
- **The list and the revoke by id are the minter's only**, whoever the caller is, an Instance Admin and a fleet owner
  included. Anyone else's token id is 404 `not_found`, like one that does not exist, and the token is untouched. An
  owner or an Instance Admin cuts off another person's device token through the device or the person (the
  revocations below), never by its id. A revocation is final: the database refuses to change it. A revoked token
  stays in its minter's list. A bridge or connector token revoked because its minter lost access
  (`minter_lost_role`, `fleet_transferred`) shows `binding` `{"device_id": null}` in a list or revoke answer, so a
  former holder or owner no longer sees a device id that now answers to someone else; its class, label, fleet,
  reason and times are kept, and the stored row and the audit keep the id. Any other reason keeps the device id.
- **Every use is checked live**, against the tables on that call, with no cache: not revoked, before `expires_at`
  (not at it), and its binding holds now. An agent token's minter must be enabled and an Instance Admin. A device
  token's device must exist, be `active` (the core's stand-in for enrolled and not retired) and be in the token's
  fleet when it names one, and its minter must still hold it as the class needs.
- **Session lookup** with `credential_kind: agent_token` (draft 9): a token that is not a live agent token (unknown,
  expired, revoked, unbound, or a bridge or connector secret) is 403 `unknown`; a `write` lookup with a `read` token
  is 403 `out_of_scope`. There is no Origin or CSRF check, and no CSRF token is answered. The Caller is the minting
  account with `credential: agent_token`, the token id as its `session_ref` and every area outside the token
  `forbidden`. Each later core operation carrying that `session_ref` re-checks the token (see
  [The capability resolver](#the-capability-resolver)).
- **Bridge and connector tokens** are verified by `tokens.api.verify_device_token(secret, purpose, device_id)`:
  `hold` takes a bridge or connector token of that device, `dfu` a connector token of the job's device. The hold
  socket (`/gateway/ws`, served with `[broker]`; see [Jobs](#jobs)) calls it; the DFU package fetch is not built yet.
- **Rate and last use.** An agent token has a limit of 120 calls a minute unless its mint names one (at most 600),
  counted by clock minute on each core operation it calls; over it is 429 `rate_limited` with the seconds to the next
  minute. `last_used_at` moves at most once a minute.
- **Audit.** Every mint and revoke writes a `tokens_audit` entry in the same transaction: the actor, the token id,
  class, binding, fleet, expiry, and for a revoke the reason; never the secret or its hash. A write made with an agent
  token records the token id beside its account, and the area, before the write runs.
- **Revocations that follow a change**, each in the transaction of the change, one audit entry per token:
  - an account disabled (its `identity_audit` entry): every token it minted, `account_disabled`, with the disabler as
    the actor;
  - a fleet role removed, or an owner demoted (its `devices_audit` entry): the bridge and connector tokens the
    person minted for that fleet's devices, `minter_lost_role`, whoever the minter is;
  - an assignment ended, a reassignment's end included (its `devices_audit` entry): the bridge and connector tokens
    the former assignee minted for that device only, `minter_lost_role` (an assignment ended by a disable is left to
    the disable's own revocation, `account_disabled`);
  - an enrolment revoked or a device retired: every token of the device, `enrolment_revoked` or `device_retired`;
  - a fleet transferred: every bridge and connector token of the fleet's devices, whoever minted it,
    `fleet_transferred`.

  The first three are triggers on the audit logs. Agent tokens are touched only by the disable. The core has no enrolment, retirement or transfer yet, so the last
  two are `tokens.api.end_for_device` and `tokens.api.end_for_fleet_transfer`, for the code that will make those
  changes to call in its own transaction.
- **The revocation feed.** A revoked agent token's id goes on the identity revocation feed as `revoked`; an expired
  one goes on it once as `expired`, put there by the minute's sweep.

## Coverage sources

The `coverage_sources` module serves the Reader API's native coverage credentials (draft 22, "Native coverage
credentials"): a signed-in person's own coverage sources, the `native` credential each uploads with, and the consent
records that let the Deployment keep what a source uploads. A source is always the person's own (`scope: user`); the
module holds no fleet or global source.

- **Switch.** `[coverage_sources] enabled = true` serves the operations and reports `coverage_sources: available` in
  the session lookup; `false` reports `unavailable` and every operation answers 404 `not_found`, as a core with no
  such table does not report the capability at all. The lookup of an agent token reports it `forbidden` unless the
  token's areas include `observations`.
- **Operations.** Seven core operations, each `POST`ed by the facade with the caller's reference, behind the service
  token, never on the Proxy allowlist: `/coverage-sources/list`, `/create`, `/get`, `/consent`, `/withdraw`, `/rotate`
  and `/revoke`, for `listCoverageSources`, `createCoverageSource`, `getCoverageSource`, `recordCoverageConsent`,
  `withdrawCoverageConsent`, `rotateCoverageCredential` and `revokeCoverageCredential`. The request is `{caller, ...}`
  with the `Idempotency-Key` as `key`, the JSON body as `body` and the path members as sent; the answer is the Reader
  API's body with its status (200, or 201 where something is issued), or `{code, retryable}`. The routes are not part
  of any published contract: the facade (`reader-backend/`, `HttpCoverageCore`) is their one caller.
- **Order of checks** (the contract's `native-order`): the capability (404), the session (403 `session_ended`), the
  caller's kind (an agent token on a write is 403 `forbidden`: the two capability rows, `coverage_sources.read` with
  the `observations` area and `coverage_sources.write` with none, say so), the `Idempotency-Key` where required
  (422), the source (404 for a source that is not the caller's, whoever the caller is, an Instance Admin included),
  the body (422), the key's replay (200 without the value) or conflict (409), then the state (409 `source_retired`,
  `consent_not_recorded`). Every operation, its checks included, runs in one write transaction, so a refusal records
  nothing.
- **Credentials.** The value (`mcv_` and 43 URL-safe characters) is made once, from `secrets`; only its SHA-256 is
  stored, and it is in no answer but the 201 that issues it. A replay of an issuing request answers the credential
  as it now stands, with no value. A source has at most one credential that is not revoked (a unique index); a
  rotation revokes the previous one in the transaction that issues the next. A revocation is final (a trigger refuses to
  change it) and effective at once; revoking again is 200. Signing out or losing a session revokes nothing.
- **Consent.** The newest consent record of a source is its consent. Recording consent while it is granted is 200 and
  the first notice stands; withdrawing without deletion stops uploads and keeps the source, and consent may then be
  recorded again; withdrawing with deletion retires the source for good and revokes its credentials.
- **Disable and deletion.** Disabling an account is not deleting it: it records `delete_after` 30 days on, and the core
  deletes nothing yet. The module's trigger on the identity audit log (`action = 'disable'`) therefore only revokes
  every live credential of the account's sources (reason `account_disabled`), in the transaction of the disable, so an
  upload is refused 401 `credential_revoked` at once. Consent is untouched, the sources stay `active` and no record is
  deleted (the coverage service's maintenance finds no retired source). `coverage_sources.api.retire_account` is the
  deletion: it withdraws consent with deletion, revokes the credentials and retires the sources, and answers how many it
  retired. No trigger calls it; the code that deletes an account at `delete_after`, which is not built, is to call it.
- **The coverage service's authority.** `coverage_sources_v_authority` is the module's public SQL: one row per
  credential with its hash, kind, revocation, expiry, its source's state and its source's newest consent. The coverage
  service (`coverage/`, `CoreAuthority`) opens the core's database file read only and reads that view on every upload,
  so a revocation, a rotation, a withdrawal or a retirement the core has committed is refused on the very next upload,
  with no copy to go stale. The view holds no value. It needs the coverage service to read the core's data volume
  (a read-only mount of the same file); if the two run on different hosts, an internal route would take its place.

Decisions the contract does not state: a rotation of a retired source is 409 `source_retired` (as is recording consent
for one); the `Idempotency-Key` of a rotation is scoped to the caller and names the source, so the same key for another
source is 409 `conflict`; a creation's body accepts only `label` (1 to 64 characters); a credential never expires
(`expires_at: null`) though the schema and the authority honour an expiry; a source retired by a withdrawal keeps its
records for the account's own list (the coverage service deletes the uploaded observations, not the core).

## App diagnostics

The core stores the content-free records an app sends about its own requests, phases, stalls and errors (Reader API
draft 29, `POST /diagnostics`). One operation of the facade's calls for a signed-in caller, behind the service token and
declared through `access.core_operation` with the capability `diagnostics.submit` (an account's own, no area: an agent
token has no session and is refused):

    POST /diagnostics/submit   submitDiagnostics   {caller, body}

- **Answers.** 200 `{accepted}` with the batch's size, and all of it stored or nothing: 422 `invalid`, 429 `throttled`
  with `retry_after_s`, 403 `session_ended` when the session ended before the write.
- **What is stored.** Exactly the contract's nine members, checked against its schema, with the account, the session
  reference and the time the batch arrived. An unknown member refuses the batch; no log line holds a record.
- **Bounds.** 1 to 200 records a batch; the facade bounds the bytes (64 KiB). A session has 30 accepted batches in any
  60 minutes, counted from the stored batches in the transaction that adds the next, so a restart forgets nothing.
- **Retention.** 14 days from the time the core received the batch, never by the app's own clock: the pruning of the
  running core deletes older ones, and an account's removal takes its own with it.
- **Size.** About 125 bytes a typical record with its indexes. The contract limits a session, not an account, so the
  limits alone allow 144,000 records a day from one session.
- **Reading.** No operation reads the records back yet (Issue #442).

## Native push tokens

The core stores the platform push token a signed-in app registers (Reader API draft 28, `PUT` and `DELETE
/push/native`), so the [sender](#the-native-push-sender) can push to it. This part is storage only: no message, sender
or conversation is stored beside the token. They live in the identity module (`identity_native_push`, step 3), because a
registration is bound to a session. Two operations of the facade's calls for a signed-in caller, behind the service
token and declared through `access.core_operation` with the capability `push_native.manage` (an account's own, no
area: an agent token has no session and is refused 404):

    POST /push-native/put      registerNativePush    {caller, body}
    POST /push-native/delete   deregisterNativePush  {caller, body}

`body` is the request's JSON as it arrived. The order of checks: the service token (401), the envelope (422
`malformed_request`), the capability (404 `not_found` while `identity.push_native` is off), the session (403
`session_ended`), then the body (422 `invalid`, then `unsupported_platform`, then `invalid_token_shape`), then the rules.
The capability is on whenever `[identity]` is configured; there is no configuration for it, and the session lookup
reports it `available` (`forbidden` to an agent token).

- **Installation.** The contract's body has no installation id, so an installation is the `platform`, `app_id` and
  `environment`: a session holds one token per installation. A different token for the same installation replaces the
  earlier one (200); the same token again changes nothing (200); a first one is 201.
- **One holder.** A token another account holds is 409 `conflict` and nothing moves. The same account's token held by
  its other session moves to the asking session. A deregistration removes the caller's own registration of the token;
  an unknown token and another account's token are the same answer (200 `{}`, which the facade turns into 204), so
  neither is an oracle.
- **Removal.** A trigger on `identity_sessions.ended_at` deletes the session's tokens, so logout, revocation, expiry
  and an account's disabling all remove them whatever code path ended the session; the account's row cascades. Nothing
  keeps a token for a session that has ended.
- **The token is never shown.** It is stored in clear (the sender reads it back) and is in no answer, no log line (the
  two log lines name the platform, `app_id` and `environment` only) and no audit entry.

### The native push sender

With `[native_push]` enabled, a new inbound message wakes the app through APNs (Issue #198). It is off by default.

```toml
[native_push]
enabled = true
app_ids = ["org.example.reader"]            # the app's own bundle ids; no other registration is pushed to
key_file = "/run/secrets/apns-key"          # the APNs provider key, the .p8 file
key_id_file = "/run/secrets/apns-key-id"    # its key id, 10 characters
team_id_file = "/run/secrets/apns-team-id"  # the team id, 10 characters
```

**Not wired yet.** The core does not receive messages (Issue #138), so nothing calls the sender's way in,
`identity.api.queue_native_push(conn, account_id, conversation_id, now)`. The code that records a new inbound message
calls it in the same transaction, with the account that may read the conversation. A packet heard again is not a new message.

- **The push.** The whole body is `{"aps":{"content-available":1},"conversation_id":"<id>"}`: a background push
  (`apns-push-type: background`, `apns-priority: 5`) with no alert, text, sender or count. The app fetches the
  conversation over the Reader API.
- **Who.** Each registration of the account whose session is live, checked when the push is queued and again just before
  it is sent. A registration for an `app_id` that is not in `app_ids` is never pushed to: anyone signed in can register one.
- **Coalescing.** A push waits 5 seconds, and the messages of one conversation that arrive meanwhile share it. A message
  that comes while its push is on the way gets another.
- **Limit.** An account gets at most 30 pushes in 10 minutes. The rest wait; they are not dropped.
- **Answers.** 410 removes the registration, unless it was made after the time APNs gives. No answer, 403, 429 and 5xx are
  tried again after 5 seconds, doubled each time to at most 10 minutes, and not before `Retry-After`. Any other refusal
  drops that push and keeps the registration. A push whose newest message is over an hour old is dropped.
- **It never holds up a message.** Queueing is one insert; a database error in it is logged and the message is stored. The
  sending runs beside the routes. Waiting pushes survive a restart (`identity_push_pending`, step 4); a push sent just before
  a crash may be sent twice.
- **Removal.** A waiting push goes with its registration, so a logout, a revocation or a disabled account cancels it.
- **The key.** The three files are read once at start with the checks of every secret file, and a bad one refuses the start.
  The provider token made from them is used for 50 minutes. No key, id, device token, account or conversation is in a log
  line; the HTTP client's own loggers are held at WARNING, because they log the URL, which holds the device token.
- **Network.** The core opens HTTPS (HTTP/2) connections to `api.push.apple.com` and `api.sandbox.push.apple.com`, port 443.
  It uses no proxy from the environment.

Tests run against a fake APNs server with a generated key. A push to a real device has not been made: it needs the
owner's key and a test install.

## Offline leases

The core signs the lease that lets a disconnected Reader go on for at most 7 days (Reader API, "Offline lease";
reader-core `createLease` and `listLeaseKeys`). `[leases] signing_key_file` names the key and turns it on.

    POST /reader/leases/create   createLease     {caller}
    POST /reader/leases/keys     listLeaseKeys   {caller}

- **What a lease says.** The core decides every field in one read, and a request can ask for nothing (422). It names the
  devices assigned to the caller that are not revoked or lost, the identities those devices carry with what each may
  do, and the caller's channels. It lasts 7 days, the contract's maximum.
- **Identities, channels and the send switch come through a port** (`leases.api.Directory`), because the core does not
  hold them yet (Issue #541). Until a directory is wired, a lease names the devices and **permits nothing**, so there is
  no reason to turn `[leases]` on before then.
- **Who gets one.** A live session of an active account, checked again in the read that builds the lease. An agent token
  gets neither a lease nor the keys (404).
- **A lease already issued cannot be ended.** A session that ends, a device taken away or a disabled account gets no new
  lease; the old one runs out by its own time, at most 7 days later. Only revoking its key voids it sooner, and only at
  a Reader that comes online and fetches the keys. The core stores no lease.
- **The key.** `mecon-core leases keygen FILE` makes it (mode 600, never replaced). It must not be another key's file.
  To replace it, name a new file and restart: the old key is listed as `retired` for 7 more days and then dropped.
- **Revoking.** `mecon-core leases revoke-key KEY_ID` takes effect at once in the running core: the key is no longer
  listed and signs nothing, and it can never come back. Every lease it signed is void. Then name a new file and restart.
- **When it cannot sign** (the file is missing or unusable, or the key is revoked) the core still starts and logs why.
  `createLease` answers 503 `lease_signing_unavailable`, and the keys are still listed. The same answer is given for a
  lease over the contract's 16,384 characters (more than about 250 channels).

## Jobs

The `jobs` module is the authoritative job store of `contracts/job-lifecycle/v1`: one caller's request that one
device run one typed command, from its committed acceptance to its outcome. It also holds the device dispatcher of
`contracts/device-dispatch/v1`: over which route each delivery of a signed request goes, and what the transports, the
gateways and the device report back. With `[device_jobs]` the core serves the device-management job operations over it (see
[Delivery over a hold or a broker](#delivery-over-a-hold-or-a-broker)). The `direct` route has two transports, the broker
(see [The broker transport](#the-broker-transport)) and a Connector's hold; with `[broker]`, the core serves the connector-hold
socket `/gateway/ws` of `contracts/connector-hold/v1` (`jobs.holdsocket`, behind a bridge or connector token; without
`[broker]` the path is 404): `jobs.api.JobStore` and `jobs.api.Dispatcher` run over one SQLite
connection, and the rest of the Backend reaches them through four ports,
`Clock` (UNIX seconds), `Authority` (the caller's right on the device, the device's fleet and its blocked flag, and the
device's role), `Signer` (the signed bytes of one request, opaque to the store) and `Reach` (the world a route needs:
each device's fleet, role, node key, enrolment state and own link, the Reader sessions and the node key each one's link
proved, and the gateways to try for a target, in order). An operation's `Answer.deliveries` is what a transport is
handed.

- **One transaction per operation.** Expiry and the abandon deadline are swept, the operation runs, the sweep runs
  again, and the jobs it touched are written back; `updated_at` moves when anything in the creator's view moved. An
  answer is returned only after the commit, so a created job is committed in `accepted`, and a delivery is counted
  before it is handed over.
- **Claim and lease.** A worker claims a job for 30 s and signs and delivers only while its lease is live. Opening the
  store is a boot: a lease taken before it is void, and nothing else in the persisted state changes.
- **Send safety.** An attempt's signed bytes are stored before its first delivery and never signed again; a
  re-delivery hands over the same bytes, at most every 60 s, only while no device answer has opened the job, and never
  after an answer that may mean it ran (`duplicate`, a `message.get` that found nothing). A job has at most one new
  attempt, after a `replay` to an attempt delivered exactly once, numbered above the device's mark. A job that nothing
  settled ends `unknown` 3600 s after its current attempt was signed, and a lost job or a device-reported unknown
  ends `unknown` too: never `failed`, never sent again. A result that does not correlate, or arrives for a terminal
  job or a replaced attempt, is ignored and counted.
- **Cancel and authority.** A cancel before dispatch ends the job at once; after dispatch it is recorded, and a signed
  `job.cancel` goes out only once the device has acknowledged the job in a cancellable state with no other request to
  it open. The authority is asked at create and before every signing and delivery; a refusal before the first
  delivery ends the job `refused`, before a re-delivery it halts re-delivery for good. Reads, lists and cancels are
  the creator's only; any other id is `not_found`.
- **In the schema.** Triggers refuse a move outside the transition table, any change to a terminal job's state or
  outcome, a change to an attempt's bytes, request id or job number, a delivery count that goes down, a job number
  that does not increase for its device, a third attempt, and a handover recorded as refused before transmission
  that is not the attempt's latest, or that a transport accepted or the device answered. A request handed to a second
  transport after one carried it is refused too.
- **A request with no job number.** `deployment.authority_update` (the Deployment's authority set and any root rotation
  statements, for a device that holds a record) is one plain request the authority key already signed. Only
  `JobStore.create_backend_job` makes it: no route calls it, and the user-facing create, the dispatcher's create and the
  device-management preview refuse it. The caller gives a builder for the request text (`federation.api`'s
  `authority_update_request`, over `statements_from` for the device's epoch and key); the store stores exactly that text
  as the attempt's bytes under the request id it chose, with no job number, never through the `Signer`, and hands the
  same bytes over on each re-delivery, over a `direct` or `reader_bridge` route only. Its answer correlates by request id
  and op, and the same answer twice is recorded once. A `failed` answer, or a refusal after more than one delivery, ends
  the job `unknown`: the device may have applied the set. `deployment.get`, the plain read of the device's Deployment
  record, is made the same way; it changes nothing, so a failed or refused one ended with nothing run. The schema (jobs
  steps 5 and 10) lets an attempt's and a request's job number be NULL for these two ops alone.
- **What starts them.** With `[deployment] deliver_updates = true` the broker worker looks at every active enrolled
  device each 30 seconds and makes at most five jobs a round, for devices their hold or a broker
  can reach now (`jobs/authority_delivery.py`). It reads a device whose record it does not hold, or whose last such job ended after the
  record was taken, so a read settles an `unknown` update; and it sends the held set to a device whose record is behind
  it. A device with no record of its own, one of another Deployment and one that needs the cable are named in the log and
  read again a day later. A job that did not help is repeated after an hour, then after twice as long, at most a day.
  Only the set `[signer] authority_revision` names is delivered: after `deployment` commands that issue a new one,
  restart the core with the new revision. The record is the devices module's (`devices_authority`, its step 9), written
  from an enrolment's read-back and from the answers.
- **The catalogue.** The device dispatch catalogue's ops and argument schemas are carried in
  `mecon_core/jobs/catalogue.py`, since the image has no `contracts/` tree; a test fails when it differs from the
  contract's file.

### The ports from the devices module

`jobs.api.open_store` and `jobs.api.open_dispatcher` build the store and the dispatcher with the `Authority` and
`Reach` ports read from the devices module (`jobs/device_ports.py`) on the same connection, inside each operation's
transaction: every check is the database's state at that moment, and nothing is cached between two deliveries.

- **Authority.** The caller has a right when it is the device's fleet owner or its assigned user now (active accounts
  only, through `devices_v_principals`), or the Backend itself (`jobs.api.BACKEND`) for its own jobs. A member with no
  assignment, an Instance Admin who does not own the fleet and anyone else have none. The right is read through the
  device's fleet as it is now, so a device moved to another fleet leaves its old owner's reach at the next delivery.
  A `revoked` or `lost` device is blocked for every caller, the Backend included.
- **Reach.** A device's fleet, role and owners and its assigned user come from its records; its state is `active`, or
  `revoked` for a `revoked` or `lost` record (this core has no contested record, and a removed device is unknown, as
  one not in the table is); `online` is the presence rule above. The gateway order is the other devices of the target's fleet in a
  random order; the route rules decide eligibility at each delivery.
- **Not yet real.** A device's node key is the one it proved at its enrolment, but no Reader session is linked to a
  device, so `reader_bridge` is never eligible. Only the broker transport records a status (see below), so without `[broker]`
  no device is online and every delivery waits `no_route`.

### The broker transport

The `direct` route over MQTT, following `contracts/broker/v1` (its topic and ACL tables and the Backend role, "A
Backend on more than one broker"). `jobs.api.BrokerService` attaches to every configured broker at once, with one login
and its own subscriptions on each, and runs a worker (`jobs/worker.py`) that delivers due jobs through the transport
(`jobs/broker.py`), one session per broker over paho-mqtt (`jobs/mqtt.py`).

```toml
[broker]                      # optional; without it no broker is attached and no job is delivered
urls = ["mqtts://broker-a.example.org:8883", "wss://broker-b.example.org/mqtt"]
login = "backend-a"           # this Backend's login and client id on every broker
credential_file = "/run/secrets/broker_credential"   # its password, mode 600; read at every connect, never logged
ca_file = "/etc/mecon-core/broker-ca.pem"            # optional; the system's trust anchors by default
keepalive_s = 30
poll_s = 1                    # how often the worker looks for due jobs
```

- **Transports.** `mqtts` (TLS over TCP, 8883 by default) and `wss` (secure WebSocket, 443) verify the certificate and
  host name, TLS 1.2 or later. Plain `mqtt` and `ws` are refused except on the loopback interface (the contract's
  closed test profile). A broker is named `host:port`; presence records it under that name.
- **What goes out.** A delivery's stored signed bytes, exactly as the store hands them over, on
  `mecon/<device_id>/req`, QoS 0, never retained. A request goes to exactly one broker: the one the device's latest
  live online status came on, while that status counts it online and the subscription on that broker has been
  continuous since. Otherwise it is not sent, and the reason is named: `presence_unknown` when the device was seen
  only through a retained online in the last 600 s, else `no_online_broker`. A job whose device no broker can reach is
  not delivered at all, so nothing is counted for it.
- **Never again by itself.** The worker's store runs with re-delivery of an unanswered request off
  (`Settings.redeliver_unanswered`): an unanswered request is read with a status read when quiet and otherwise ends
  `unknown` at the abandon deadline. The transport refuses a request id it has published unless the caller marks an
  explicit retry, which the worker does only after the device's plain `busy`. A publish whose acceptance had not come
  back when its broker dropped is logged as uncertain and never resent, on reconnect or on another broker.
- **A handover refused before it went out.** When the transport refuses a handover without publishing anything (the
  device's presence changed between the worker's route check and the send, the route is not `direct`, the device has
  no topic id, or the link refused the publish), the worker settles it with the store as never
  transmitted (`JobStore.handover_refused`). The delivery count stays; the refusal is recorded beside it and the route
  delivery is settled `ineligible`. An attempt whose every handover was refused counts as not yet delivered: a later
  round hands over the identical stored bytes once a broker sees the device online, or the job ends `refused`
  (nothing ran) at its expiry, not `unknown`, and a cancel ends it at once. A handover a transport accepted or a
  device answered is never settled so (a trigger refuses the record too); an
  earlier handover that went out does not stop a refused repeat from being settled, a publish lost in flight stays uncertain,
  and the transport's guard against publishing a request id twice is never read as "not sent": the bytes went out.
- **What comes in.** Per device id (a Backend login has no wildcard device level), `resp`, `status` and `ev/+` of the
  devices the `DeviceIds` port names. A live `status` is recorded by `devices.record_presence` (only its `online`
  member is read; one naming a `profile` is the firmware's own, republished every 300 s and stale after 600 s, one
  without is a Connector's, held until its offline). A retained copy is never a sighting: a retained online makes the
  device `unknown` for at most 600 s and nothing is sent to it. A late offline from a broker the device has left never
  overrides its online on another. A lost broker session ends the sightings on that broker only. `resp` and `ev`
  envelopes are opened by the `Verifier` port (the device's own signature) and handed to the store as a device answer
  or event, each envelope once whichever broker delivered it (an event by device, stream, epoch and seq; an answer by
  its exact bytes); anything that does not verify, an unknown device, a bad event name or a retained copy is dropped
  and counted.
- **Acceptance.** `transport_accepted` is recorded when the broker connection took the publish (for QoS 0, when the
  client wrote it to the broker's connection), and is never a device answer.
- **Storage.** Every store and presence write goes through the writer of the jobs module's file; the store's
  operations join the writer's transaction.
- **Envelopes.** The three `Envelopes` ports are `Signer`, `Verifier` and `DeviceIds`. The `Signer` is
  `jobs.api.DeviceSigner`, with the manager key of `[signer]` (see
  [The device-request signer](#the-device-request-signer)). `DeviceIds` (`jobs.api.DeviceTopicIds`) and `Verifier`
  (`jobs.api.DeviceVerifier`) read what each device proved at its enrolment: its own id on the topics, and its node
  key, with which a `resp` envelope's `usig` is verified. The verifier reads the envelope's members as the dispatch
  result (`id`, `job_id`, `status`, `error`, and `state`, `mark`, `epoch`, `outcome`, `duty_held`, `rf_count` and
  `data` from `result`): that mapping is this core's reading, as no contract here says where a firmware answer carries
  its job state or replay mark, and an event (`ev`) is not opened, as its signed bytes are not specified here. A core
  with `[broker]` and no `[signer]` refuses to start and says why. The broker tests use a clearly named test-only
  stand-in signer; `tests/test_jobs_signer.py` runs the real one.
- **Tests.** `tests/test_jobs_broker.py` runs the transport and the worker in process against fake brokers with the
  contract's ACL, retained and will semantics and an injected clock: the identical bytes, one broker, QoS 0 and not
  retained; acceptance never a device answer; a `resp` ending the job; a forged answer dropped; a retained online
  that is not a sighting; two brokers with a stale offline; online on both; presence stale after 600 s; a Connector's
  status; a lost broker; a disconnect with no automatic resend; the one retry after `busy`; a handover refused before
  it went out (deliverable again, identical bytes, no false `unknown`, never after an acceptance, an answer or a
  publish lost in flight); an event stream with
  duplicates; per-device subscriptions; no credential in any log line; and the worker off without `[broker]`.
  `tests/test_jobs_broker_mosquitto.py` runs one job end to end through a real mosquitto with the contract's ACLs
  (skipped without a `mosquitto` binary; CI installs it). `scripts/mutation-jobs.py` breaks the transport's rules one
  at a time too.

### Delivery over a hold or a broker

The worker sends each request over one transport:

- **The hold, when the device has an armed one** (`/gateway/ws`, after the agent's `iface_relay`), also when the device is
  on a broker too. While the hold waits for an earlier answer (at most 8 s) the next job waits; it does not turn to the
  broker.
- **The broker otherwise.**

A transport that refuses is never followed by the other in the same round. The job is settled as not transmitted, and
a later round chooses again. That covers a hold that ended before the frame was queued, one whose token no longer holds,
and a token check that failed. A frame that was queued may have reached the device, so it is not sent again: the job
ends by the device's answer, by a status read or at the abandon deadline.

- **The token is asked at every send**, not only every 10 s. A request to a revoked token's socket is not sent, and the
  socket is closed. A revoked or lost device is refused by the store before every delivery.
- **A repeat stays on its transport.** After a plain `busy` the identical bytes go out again at most every 60 s, only
  over the transport that first carried them: the broker, or that very hold. Which one is stored
  (`jobs_handovers`), and the schema refuses a second. When that hold is gone, the repeat waits and the job ends at its
  abandon deadline. A new job goes where the device is then.
- **A job ends `unknown` only when a frame may have left and was never answered.** A repeat refused before it was sent is
  tried again on the next minute. At the abandon deadline a job whose every sent frame was answered `busy` ends `refused`
  (`nothing_ran`), on the broker as on a hold, also when its hold is gone for good.
- **A held device is online while it is held.** Each round records it again when a broker status said otherwise, and a
  start ends the sightings a stopped core left behind.

### Delivery through a gateway

When the device's own link is down, a request the catalogue marks relayable goes through a gateway: an active, online
Companion of the same fleet that the core can reach itself (`jobs/relay.py`, contracts/device-dispatch/v1 section 7).
A device whose hold is busy or whose presence is unknown is waited for.

- **What is sent.** The stored signed bytes, unchanged, inside one `rf.request`. The core signs that request for the
  gateway, with a request id and a job number of the gateway's own, stored with the delivery (`jobs_relays`) before it
  is sent, once, over the gateway's hold or broker.
- **The gateway's answer is never the device's.** `ok` sets the transport acceptance. `busy` and a refusal say that
  nothing was transmitted, so the same bytes may go out again: after the gateway's wait (30 s when it names none), or
  through another gateway. An answer that says neither leaves the delivery open to its deadline (120 s).
- **Never sent twice.** Once a gateway took the bytes, or went away before it answered, the job is not sent again by any
  route.
- **Not yet:** the device's answer comes back on the gateway's `rf` stream, which this core does not open. A relayed job
  ends by a status read once the device's own link is back, or `unknown` at the abandon deadline.
- A cancel or a status read that a busy gateway did not take is not repeated: a later status read is a new one, and a
  lost cancel is not sent again.
- `tests/test_jobs_relay.py` runs these rules with a fake gateway, on a broker and on a hold.

`[device_jobs]` serves the job operations a manager uses:

```toml
[device_jobs]          # needs [identity] and [broker]
peer_id = "peer-a"     # this peer on the jobs it owns; the same as enrolment.peer_id when both are set
```

    POST /device-management/previews/create   previewOperation
    POST /device-management/previews/apply    applyPreview
    POST /device-management/jobs/read         getJob
    POST /device-management/jobs/list         listJobs
    POST /device-management/jobs/cancel       cancelJob

Only `device.reboot` is carried. It is confirmed by the device's return, not by its answer (`jobs/returns.py`):

- The device's signed acknowledgement moves the job to `running` and gives the boot counter it had. The firmware's empty
  answer to `device.reboot` is that acknowledgement.
- 15 s later, and then every 30 s, the worker sends the device a new signed `hello` request, over the hold or the broker,
  whichever reaches it then. An answer signed by that device with a higher boot counter ends the job `succeeded` with its
  reboot `confirmed`. A lower or equal counter is a reconnect: it is counted and changes nothing.
- A connector agent's own `iface_hello` is not signed, so it confirms nothing.
- A device never seen to return leaves the job `unknown` at the abandon deadline (an hour after the request was signed).

With `[enrolment]`, an enrolment's own jobs are read, listed and cancelled here too.
`tests/test_jobs_hold_delivery.py` runs a reboot from the HTTP request to the device's return over a real socket.

### The device-request signer

`jobs.api.DeviceSigner` signs each device request with this Backend's own **manager key**, following the firmware's
management authority contract (`docs/contract/AUTHORITY.md` in hoejriis/mecon-firmware, sections 2, 3.3, 7 and 8).
A device runs a request only from a manager that the Deployment's current authority set (signed by the Deployment
authority key) lists. A core with `[deployment]` holds that key and signs the set (see
[The Deployment authority](#the-deployment-authority)); otherwise the set comes from elsewhere.

```toml
[signer]                      # optional; [broker] needs it
manager_key_file = "/run/secrets/manager_key"   # the Ed25519 seed; mode 600, owned by the core's user, not a link
deployment_id = "<32 lowercase hex>"            # the Deployment the devices belong to
authority_revision = 1                          # the authority-set revision this manager signs under
```

- **What is signed.** The request travels as the exact `body` text of a wrapper,
  `{"mecon_auth":1,"issuer":"<instance_id>","sig":"<88 base64 characters>","body":"<text>"}`. The body is `v` (1), `id`
  (the request id), `op` and `args`, then `issuer`, `deployment_id`, `authority_revision`, `issued_at` (the core's
  clock), `target_public_key` (the device's node key, as its enrolment stored it) and `job_id`, and `channel_nonce` on
  a sensitive operation only, as compact UTF-8 JSON. The signature is Ed25519 over `MECON-DEVMSG-v1`, 0x00, `iface`,
  0x00 and the body's bytes. The firmware's public vector `iface_request` is reproduced byte for byte in the tests
  (`tests/fixtures/`, copied unchanged from the firmware). The vector's issuer id is not derived from its key, so that
  one test passes it through a private constructor parameter (`_issuer_for_vector`) that nothing else uses.
- **The instance id is derived, never configured.** It is the first 16 bytes of the SHA-256 of the manager key's
  Ed25519 public key (its 32 raw bytes), written as 32 lowercase hex digits (the join-recovery contract). There is no
  `instance_id` in `[signer]`; a config that still sets it is refused, naming `signer.instance_id`.
- **The job id** is the job store's per-device job number (`jobs_device_numbers`), stored in the same transaction as
  the signed bytes, so it increases strictly per device across restarts. After a `replay` refusal, the one new attempt
  the store allows is numbered above the refusal's `result.mark`, and so is every later request to the device. A retry
  of the same attempt resends its stored bytes and never signs again. The firmware's plain reads (`job.get`,
  `status.get` and the rest of its list) may go without a job id; every other operation needs one, from 1 to
  4294967294.
- **Refusals.** Nothing is signed, numbered or stored for a refused request, and nothing is truncated: a device with no
  node key on record (`unknown_device`; never signed with an empty key); an operation that needs a job id and has
  none (`job_id_required`) or one out of range (`job_id_out_of_range`, also once a device's numbers are used up); a
  sensitive operation (an identity key export, a BLE PIN read, a private stream and the rest of the contract's list),
  since this core has no source of the link's channel nonce yet (`no_channel_nonce`); `deployment.authority_update`,
  which the root signs and which goes to the device with no manager signature (`not_manager_signed`); and a wrapper
  over the 1,551 bytes a request over a broker may have (`too_large`). The broker worker logs the reason once per job and goes on
  with the next; such a job ends at its expiry.
- **Custody** (`mecon_core.keyfile`, shared with the root key). The key file holds the 32-byte seed as 64 lowercase
  hex characters and an optional newline. At start the core refuses it, naming `signer.manager_key_file` but never the path or the content, unless it is a regular
  file, not a symbolic link, owned by the user the core runs as, with no permission bit outside 0600 (0400 is
  accepted). It is read once; the key is never written to the database, a log, an exception, `repr` or an answer. A
  core with `[signer]` and no `[broker]` checks the file at start all the same.
- **One key per Backend instance**, never shared. `mecon-core signer keygen FILE` creates a new key file (mode 600;
  an existing file is never replaced) and prints only the public key and the instance id derived from it. A key
  whose id's first 6 bytes (by which a job names its issuer) equal those of any `--avoid` id is drawn again, at most
  16 tries, then the command fails and writes no file. The public key and instance id go into the authority set.

### The Deployment authority

A single core peer can be its Deployment's authority, as the [join-recovery contract](../contracts/join-recovery/v1/README.md) has it: its root key is
the firmware's Deployment authority key (DAK), and it signs the authority set the devices follow. The multi-peer
parts (a join, retiring a peer, a cold recovery, and the import of a sealed root on a new peer, which hands the root
over) are not built here.

```toml
[deployment]                  # optional; needs [signer]
root_key_file = "/run/secrets/root_key"   # the root's Ed25519 seed; mode 600, owned by the core's user, not a link
deployment_id = "dep_<32 lowercase hex>"  # as deployment create printed it
deliver_updates = false       # true: read what each device holds, and send the held set to every device behind it
```

- **Creating a Deployment.** `mecon-core deployment create ROOT_KEY_FILE RECOVERY_FILE` draws a genesis key and a
  root key. The Deployment id is `dep_` and the first 16 bytes of the SHA-256 of the genesis public key, in hex; the
  firmware's `deployment_id` is the same 32 digits without `dep_`. It asks twice, at the terminal, for a passphrase
  of at least 12 characters, never from an argument or the environment. It then writes two new files, neither
  replacing anything:
  - the recovery file: the genesis seed (the recovery key) wrapped by the passphrase. The key is Argon2id of the
    passphrase (64 MiB, 3 passes, 4 lanes, a random salt, all in the file), and the seal ChaCha20-Poly1305 with the
    Deployment id and genesis public key as associated data. Nothing keeps the passphrase or a check value: a wrong
    one is found only by the seal not opening;
  - the root key file, mode 600, like the manager key's.

  It records the Deployment and its first root (public keys only) in the data directory, and prints the Deployment
  id, the genesis and root public keys and the recovery file's path. The core never keeps the genesis key: move the
  recovery file off the host and keep the passphrase apart from it. Losing either loses any recovery. A data directory
  holds one Deployment; a second `create` is refused.
- **The start.** The root key file has the manager key's custody checks, naming `deployment.root_key_file`. The data
  directory's Deployment and current root must be the configured ones. The first start signs the first authority set
  and stores it. Every later start checks the held set: it verifies against its root, lists the manager key of
  `[signer]`, and has the revision `[signer]` signs under. Any mismatch refuses the start and says which.
- **The authority set** is the firmware's set text (its `AUTHORITY.md`, section 3.1), compact JSON in its field
  order, signed with the root over `MECON-AUTHSET-v1`, 0x00 and the text. The first set has epoch 1 and revision 1,
  and lists this peer's manager key under the instance id the signer derives, admitted at revision 1. The firmware's
  public vectors `authority_set_rev1` and `authority_set_rev2` are reproduced byte for byte in the tests. A signed set
  is stored once, as the exact bytes signed, and never changes: a device refuses a different text at a revision it
  holds. A new revision is signed by `deployment revoke-manager` and `deployment rotate-root` (see the next point).
- **Revocation and rotation** (`federation/rotation.py`). `mecon-core deployment revoke-manager MANAGER_ID` puts a
  manager in the revocation register and signs the next set (revision + 1) without it; a revoked key is never admitted
  again, and the set carries the newest 16 revoked. `mecon-core deployment rotate-root` draws a new root key: the OLD
  root signs a rotation statement (`MECON-DAKROT-v1`, 0x00, then the compact JSON of the firmware's section 3.2), the
  new root is stored at the next epoch (a chain holds at most 16 links) and signs the next set, all in one transaction.
  The old root also signs the endpoint catalogue's chain link to the new one, which is stored and printed as
  `root_chain_link`: the old root is gone afterwards, and nobody could sign it later (see
  [Endpoint discovery](#endpoint-discovery)).
  The new seed is written beside the root key file first and replaces it only after the commit; a stop in between
  makes the start refuse with `root_not_held`, and `deployment finish-rotation` moves the waiting file into place.
  `statements_from` gives the statements a device at an epoch needs, at most 8; a device further behind needs the cable.
  Tested in `tests/test_federation_rotation.py`; not run against a real device or in any deployment. What is not merged
  is the other half of a root handover: importing the sealed root from a backup into a new peer and signing the devices
  over to it (`deployment open-sealed-root` only checks that a seal opens).
- **Devices.** `federation.api.provisioning_record` builds the Deployment record of `devices.api.Enrolments` (the
  firmware id, `dak`, `authority_epoch`, `authority_set`, `authority_set_sig` as held, and the broker part) for a
  first provisioning by cable. `federation.api.authority_update_request` builds the plain
  `deployment.authority_update` request that brings an enrolled device to the held set: no wrapper, no manager
  signature, no job id. The broker worker delivers it as a job when `deliver_updates` is on (needs `[broker]`; see "What
  starts them" under the job store). It is off by default: the first start with it on reads every device that is online.
- **The sealed root.** `mecon-core backup` adds the root sealed to the recovery key (`mecon-jr-root-seal-v1`). The
  recipient is the X25519 form of the genesis key: the Montgomery u of its Ed25519 public key by the birational map
  of RFC 7748, computed with integers (a key that is not a curve point is refused). Its private side is the clamped
  SHA-512 scalar of the genesis seed. Each seal draws a fresh X25519 key, and an all-zero shared secret is refused.
  The key is HKDF-SHA256 with salt = the ephemeral then the recipient public key, and info = `MECON-JR-ROOTSEAL-v1`,
  0x00, the 16-byte Deployment id and the 4-byte big-endian epoch. The root's 32-byte seed is sealed with
  ChaCha20-Poly1305 under a zero nonce, with the info and the root public key as associated data.
- **Taking over a running Deployment** (a Backend that already runs one, the old peer, hands its root to this core by
  rotation; no private key moves). Two steps:
  1. `mecon-core deployment new-root ROOT_KEY_FILE` draws a new root seed into the new file (mode 600, exclusive
     create, no link followed, synced; an existing file is refused) and prints only its public key, 64 lowercase hex
     digits. It reads no config and touches no database. The old peer signs a rotation of its newest root to that
     key.
  2. `mecon-core deployment import-handover BUNDLE --expect-sha256 HEX [--member KEY ...]` takes the bundle, with `[deployment]` naming
     the new root key file and the old peer's Deployment id. `--expect-sha256` is the bundle's SHA-256 (64 lowercase hex digits) as the old peer gives it over a
     channel of its own: the revoked-keys register is not signed, so the digest is what binds it. The command prints
     the SHA-256 of the file it read (and nothing else of its contents), and the import compares it with the given one
     before it parses the bundle. It verifies everything first and then stores in one
     transaction; it prints the Deployment id, the root and the held set (public values only). Set `[signer]
     authority_revision` to the printed revision, make sure the held set lists this peer's manager (`--member` gives
     the next set's members; without it the old set's are kept) and restart the serving process.

  The bundle is one JSON object of at most 256 KiB, all public:

  ```json
  {"deployment_id": "<32 lowercase hex>",
   "genesis_public_key": "<64 lowercase hex>",
   "chain": [{"epoch": 1, "public_key_hex": "<64 hex>", "rotation_text": null, "rotation_sig": null},
             {"epoch": 2, "public_key_hex": "<64 hex>", "rotation_text": "<text>", "rotation_sig": "<base64>"}],
   "authority_set": "<the old peer's current set text>", "authority_set_sig": "<base64>",
   "revoked": [{"manager_id": "<32 hex>", "public_key": "<64 hex>", "revoked_at": 1790000000}],
   "handover": {"rotation_text": "<text>", "rotation_sig": "<base64>"}}
  ```

  `genesis_public_key` is the Deployment's genesis key, which for a running Deployment is its epoch 1 root (the first
  chain row's key); it is refused (`broken_chain`) when it is not. The Deployment id is **given**, not derived: the old
  peer's is random, every device pinned it at its first provisioning and it never changes, so the import never
  requires it to be the genesis key's hash. The store marks the Deployment as imported (`deployment show` prints
  `"id_given": true`); every check that holds a Deployment made here to the hash rule uses the stored id and genesis key
  for an imported one instead (the start, the endpoint catalogue, the backup's root seal), and what needs a genesis
  seed or a recovery file is refused by name: an imported Deployment's backup carries no `root-seal.json`, and sealing
  its root is refused `genesis_not_held`. `revoked` is the old peer's revocation register as the set carries it: exactly
  the set's `revoked` ids, in the same order (`revoked_at` in seconds). The set text has only the ids, so each
  id and key pair is taken from the bundle, as the genesis key is; keys are unique and none is also a member's. It is
  stored whole in the order given, at the old set's revision, and the next set carries the same ids (a later
  revocation here keeps the newest 16). **Instance ids are given, not derived**: the old peer's manager ids are random,
  the devices accept them as they are, and each member's `(instance_id, public_key)` pair is as the set's signature
  binds it. The import never derives an id from a key for them, and every set this core issues afterwards keeps a
  member's listed id (the collision and revocation checks use these ids); only a key new to the set, such as this
  core's own manager, gets the id derived from its key. `deployment revoke-manager` takes the id the held set lists
  and refuses this core's own manager by the id the set lists for its key (the derived id when the key is not listed).
  For a Deployment made here the two ids are the same, so nothing changes there. The chain's epochs are 1, 2, 3 and so on without a gap; each later row holds the
  statement its previous row's key signed to rotate to this row's key, and epoch 1 has none. `handover` rotates the
  newest chain key to the key `new-root` printed. The import refuses, storing nothing, with a named reason:
  `digest_required` (no `--expect-sha256`), `bad_digest` (not 64 lowercase hex digits), `digest_mismatch` (not the
  SHA-256 of the bytes read; checked before the bundle is parsed),
  `bad_bundle` (not this shape), `deployment_mismatch` (the configured Deployment is another one, or this data
  directory holds another), `chain_full` (more than 16 epochs with the
  handover), `broken_chain` (a genesis key that is not the epoch 1 root, a skipped epoch, a statement on epoch 1 or missing later, a repeated key, a statement that
  does not step from the previous epoch or rotates to another key than its row's), `bad_statement` (a signature that
  does not verify under the previous key over `MECON-DAKROT-v1`, 0x00 and the text, or a text that is not the six
  fields with `v` 1, an integer `issued_at` and at most 1,024 bytes), `foreign_deployment` (a statement of another
  Deployment), `not_our_root` (the handover is to a key the root key file does not hold), `bad_authority_set` (the
  set does not verify under the newest chain key, is of another Deployment or epoch, breaks the firmware's limits, or
  its `revoked` ids are not the bundle's register one to one, a revoked key is listed twice or is a member's) and
  `already_imported`.
  **A statement is verified and stored as the bytes received, never re-serialised**: peers write the same fields in
  different key orders (one signs compact JSON with sorted keys, this core puts `v` first), a signature holds only
  for the bytes it was made over, and the same JSON in the other order is refused. `statements_from` then returns the
  imported statements exactly as received, so a device up to 8 epochs behind gets them. The old peer's set is held at
  its epoch and the next set (revision one higher) is signed by the new root at the new epoch.
- **Commands.** `deployment show` prints the Deployment and the held set (public values only).
  `deployment open-sealed-root BACKUP RECOVERY_FILE` asks for the passphrase at the terminal and opens the seal. It
  checks that the seed is the root the seal names, and prints the Deployment id, the epoch and the root public key.
  A wrong backup, recovery file or passphrase is refused as `sealed_root_invalid`.

### Endpoint discovery

With `[endpoints]` the core serves the two reader-core operations of
[`endpoint-discovery/v1`](../contracts/endpoint-discovery/v1/README.md) (draft), which the Reader API facade calls
for `GET /.well-known/mecon/endpoints/v1/catalogue` and `.../identity`. Without the table (and with `[identity]`) the two paths are still routes:
each answers 401 `service_unauthorized` without the service token, then 404 `{"code":"not_found","retryable":false}`,
which the facade's adapter reads as "not configured".

```toml
[endpoints]                   # optional; needs [deployment] and [identity]
catalogue_file = "/etc/mecon-core/endpoints.json"   # the operator's catalogue spec (JSON; not a secret)
instance_key_file = "/run/secrets/instance_key"     # this instance's Ed25519 seed; mode 600, the core's user, not a link
instance_id = "instance-a"                          # this instance's id in the catalogue (1 to 64 of A-Za-z0-9_-)
```

The Deployment's root key is `[deployment] root_key_file`. The catalogue spec is the contract's catalogue document
without `contract`, `form` and `signature` (any of the three, or an unknown member, a repeated JSON member or a
non-integer number, is refused): `deployment_id`, `genesis_key`, `root_key`, `root_chain` (links `{from, to,
signature}`, signed beforehand by the key each leaves: the core never holds the genesis key), `version`, `issued_at`,
`expires_at`, `endpoints` (each `id`, `kind`, `instance_id`, `instance_key`, `origin`, `tls`, optional `rtt_hint_ms`)
and `revoked_instances`. A spec is at most 64 KiB. Raising `version` and re-issuing is the operator's: change the
file, then restart the core.

After `deployment rotate-root` the file need not change. The start adds the stored links that continue its
`root_chain`, takes the new `root_key`, and serves `version` plus one for each link added, so every client sees a newer
catalogue that it can follow from the root it holds. When you next change the file, add the printed links and the new
`root_key` yourself or leave both out, and in either case raise `version` above the one served last. A rotation made
before the core stored links has none: its link must be signed with the old root key. Without that key, the recovery
key can sign a link straight from the genesis key to the new root, but a client that holds the old root enrols again.

- **The start refuses** (`StartRefused`, naming the setting or member, never a key or a path) unless:
  `deployment_id` is `[deployment].deployment_id` and is `dep_` and the first 32 hex digits of the SHA-256 of the 32 raw
  genesis key bytes; the chain leads link by link from `genesis_key` to `root_key`, each link's signature by its `from`
  over the RFC 8785 text of `{"from","to"}` (at most 16 links; none when the genesis key is the root); the loaded root
  key is `root_key`; the limits hold (1 to 8 endpoints, ids once, the three kinds, `https` origins of a host and an
  optional port and nothing else, at most 4 pins, `version` of at least 1, `expires_at` after `issued_at` and within 30
  days of it); no endpoint is of a revoked instance and one `instance_id` has one key; at least one endpoint lists
  `instance_id`, and the public key of `instance_key_file` is the `instance_key` every endpoint of it lists (and is not
  the root key); and the public form lists at least one endpoint.
- **What is signed.** At start, once, two documents with the contract's field set, each over the RFC 8785 canonical text
  of the document without `signature`, with the root key (`RootKey.sign_catalogue`, which signs only the text of a JSON
  object, never an authority set), the signature as base64url without padding (86 characters): the **full** form
  (every endpoint) and the **public** form, which drops every endpoint with `pinned_spki` or whose host is an address
  literal (an IP address, or a name whose last label is all digits). Both are served as signed; `form` is the form
  asked, and the core decides nothing about who may have the full form (the facade asks for it only with a session of
  this instance). The RFC 8785 function is a port of the coverage package's (`federation/discovery.py`), with its own
  tests against the contract's `wire.json` vectors; the tests also rebuild the contract's full and public catalogues from
  the same seeds byte for byte.
- **Past `expires_at`** the catalogue is still served as signed: the contract has a client treat a stale catalogue as
  stale and keep using its endpoints, and a core that stopped answering would lock out clients that cannot tell why.
- **The identity answer** is signed afresh on every call (never cached) with the instance key over `contract`,
  `deployment_id`, `instance_id`, `host`, `nonce`, `authz_age_s`, `id_scope` and `catalogue_version`. `authz_age_s` is
  0 and `id_scope` is `instance`: this core has one peer, no convergence time to report and no promise that ids are
  stable across peers.
- **The host allowlist.** The core signs only for a host it serves: the lower-case host, without port, of the origin of
  each endpoint whose `instance_id` is this instance's (the full form's, address literals included). Any other `host` is
  refused with **404 `not_found`**, nothing signed, the same answer as a core with no discovery and reader-core's
  answer for something the caller may not have, so it names no host. Without the list a relay that forwards a client's
  challenge to this instance (`host_mismatch` in the contract) could have the genuine answer signed for the relay's own
  name. A `host` outside the request schema (a port, an upper-case letter) and a nonce outside it are 422
  `malformed_request`; a missing or wrong service token is 401 `service_unauthorized`, checked first.
- **Not built:** the `Mecon-Invite` header's full form for a bootstrap fetch, any other instance's `authz_age_s`, and
  the facade's public `GET` routes in front of these (the facade's). The reader-core cases for discovery
  (`contracts/reader-core/v1/cases/discovery.json`, all 13) are replayed against this core by
  `reader-backend/tests/test_core_interop.py`, through the case driver (`tests/interop_driver.py`): its
  `endpoint_discovery` switch picks, per request, an app of the same core with or without the discovery service, and
  its catalogue lists this instance's two hosts the cases probe (`reader.example.test` and `other.example.test`), as a
  real core refuses a host its catalogue does not list for this instance.

#### The session exchange

With `[endpoints]` the core also serves reader-core `issueEndpointGrant` and `acceptEndpointGrant`
(`endpoint_exchange.py`; the facade's `POST /api/endpoints/v1/grants` and `/exchange`). A grant is a credential that
mints a session, so every rule has a test that fails when it is broken and a mutant (`scripts/mutation.py`, `xg1` to
`xg42`). The routes without `[endpoints]` answer 404 `not_found`, after the service token.

- **Issue.** The caller is a session, never an agent token (404 `not_found`); the capability `endpoints.grant` has no
  area, so no agent token reaches it. The audience is an instance of the catalogue (this one too, for another origin of
  it), else 422 `invalid`. The grant is signed with this instance's key over the RFC 8785 form of
  `{iss, aud, user, jti, exp, session_exp, deployment_id}`: `jti` is 192 random bits, `exp` is 60 seconds on, and
  `session_exp` is the end of the caller's session, which for an exchanged session is the end it was given, so a chain
  of exchanges never outlives the first sign-in. Nothing is stored.
- **Accept, in this order**, each refusal creating and recording nothing: the Origin rule (the request's Origin, one
  trailing `/` removed, is on `[identity] origins`; no `Sec-Fetch-Site` alternative; 403 `origin_rejected`); the
  grant's `deployment_id` (403 `foreign_deployment`); the issuer is in the catalogue (403 `unknown_issuer`); the
  signature under that issuer's catalogue key (403 `bad_signature`); `aud` is this instance (403 `wrong_audience`);
  `exp` has not passed by more than 5 seconds, is not more than 65 seconds ahead, and `session_exp` has not passed (403
  `grant_expired`); then, in one write transaction, the `jti` of that issuer has not been accepted (409
  `grant_replayed`), the user is an active account here (403 `user_not_authorized`), the instance is not stale (403
  `authorization_stale`), and only then the `jti` is recorded and the session created. Nothing is logged: not the grant,
  its `jti` or the session.
- **The replay record** is the table `identity_grants_seen (issuer, jti, expires_at)` (identity migration 2), kept until
  `exp` plus the 5 second skew has strictly passed (the identity sweep deletes it then, never before). It survives
  a restart; two requests for one grant at once make one session.
- **The session** is an ordinary one, marked exchanged, ending at the earlier of the grant's `session_exp` and 12 hours
  after the exchange. The session lookup says `"exchanged": true` for it and denies a `write` lookup, after the Origin
  and CSRF checks, with `authorization_stale` while the instance is stale (the facade answers 403 and keeps the
  cookie); reads, streams and every other session are unaffected.
- **Stale** means the instance has peers (another instance in the catalogue) and has a convergence source that reports
  no convergence with any peer for more than 3600 seconds (or never). Federation publishes no convergence marker yet,
  so none is wired: today an instance is never stale, and the stale paths are driven by tests through the same hook.
- **User ids** are per instance (`id_scope` `instance`): a grant for a user whose id this instance does not know is
  refused 403 `user_not_authorized`. Cross-peer exchange works only where the ids match.

### Device dispatch

- **Requests and their facts.** Every signed request (a job store attempt or control, or one the dispatcher numbers
  and signs itself, such as the Backend's own `job.get`) has its own dispatch facts: the five dispositions, kept
  apart (broker acceptance is never a device answer), how it ended (`nothing_ran` or `device_final`), and one
  delivery per route used, with its route, time, deadline, relay answer, transport acceptance and settlement. A
  command is checked against the catalogue and the target's role before anything is numbered or signed.
- **Route choice, per delivery.** `direct` while the target's own link is up; else `reader_bridge` through a Reader
  session of the target's owner or assigned user whose link proved the target's node key; else, for an op the
  catalogue marks relayable, `lora_relay` through the caller's named gateway or the first gateway in the port's order
  that is of the target's fleet, active, online, of a relay role (Companions in the catalogue), not the target
  itself, out of its relay wait, within its hourly budget (6 by default) and has not refused this request.
  Eligibility is asked of the port at every delivery and every sweep. A named gateway is never replaced: when it is
  not eligible the delivery is refused `ineligible`. A gateway named for an op that is not relayable is refused
  `not_relayable` at create. With no route the delivery waits `no_route` and nothing is sent.
- **Never sent twice while uncertain.** While a delivery is open no other route is tried (`delivery_open`); the
  schema holds at most one open delivery per request. A delivery is settled by the target's own correlated answer
  from any route, by `relay_busy` or `relay_refused`, `ineligible` when its route turned ineligible before a transport
  took it, or `deadline_passed` at its deadline (60 s `direct` and `reader_bridge`, 120 s `lora_relay`). Only then
  may another delivery follow, and it hands over the identical stored bytes, request id and job number. A request is
  not delivered again once it ended or once any answer other than a plain `busy` arrived.
- **Relay answers are not device results.** `relay_accepted` sets the transport acceptance; `relay_busy` (with
  `wait_s`, honoured for every request through that gateway) and `relay_refused` settle the delivery. None of them
  sets the device answer or ends the request; a reply signed by the gateway, or naming another request id or job
  number, is ignored and counted.
- **The origin profile.** A multi-gateway send of a packet with fixed bytes is scheduled by the contract's origin
  rules (the Companion first, rounds after its 120 s or each window, a native ACK cancelling only Repeater origins,
  the send's lifetime); its state is kept in `jobs_origin_sends`.
- **With the job store.** Given a `Reach` port, `JobStore` routes its own attempts and controls by these rules inside
  its own transactions: a create may name a gateway (`via`), every handover names its route and delivery, a delivery
  the route rules hold back hands over and counts nothing (`waiting` or `route_refused`), a status read is signed only
  when a route can carry it, and `relay_answer` records a gateway's answer. Every lifecycle rule still applies on top,
  so a re-delivery needs both the lifecycle's cadence and a settled delivery. Without the port the store behaves as
  before and takes no gateway.
- **In the schema.** Step 2's triggers keep a request's device, command, gateway, job number and signed bytes fixed,
  job numbers increasing over attempts, controls and the dispatcher's own requests, and a delivery's route, time and
  deadline fixed with its relay answer, transport acceptance and settlement set once.
- **Tests.** `tests/test_jobs_dispatch_cases.py` replays the device dispatch fixtures I, J, L and M step by step
  against a SQLite file and checks that every document of K fails its schema; `scripts/mutation-jobs.py` breaks the
  route rules, the origin profile and the store's routing one at a time and requires the tests to fail for each.
- **Tests of the ports.** `tests/test_jobs_device_ports.py` runs the store with the real ports against a core with
  real fleets, roles, devices and assignments: each caller's right (owner, co-owner, assigned user, the Backend; not a
  member, another fleet's owner, an Instance Admin, a stranger, a disabled or unassigned user), a revoked or lost
  device and gateway, a device or a gateway moved to another fleet between two deliveries, a gateway of another fleet,
  a blocked device halting re-delivery, the presence rule, and one job from create through signing, delivery and the
  device's answer. `scripts/mutation-jobs.py` breaks the ports and the presence rule one at a time too.

### Device-management operations and write-only arguments

`jobs.dm` serves the contract's job routes over the job store (`previews/create`, `previews/apply`, `jobs/read`,
`jobs/list` and `jobs/cancel`, under `/device-management`). Every argument of every operation is classified in one
table, `jobs.dm_args.ARGUMENTS`: **plain**, or **write-only** (a console line, and the value of a broker credential or a
Wi-Fi secret in a change of settings). The table is closed by default:

- A request names only operations and arguments the table holds. Any other member is `invalid_value`, and nothing is
  kept. A change of settings names 1 to 16 distinct keys of the catalogue; a secret is never one of them.
- A read (an apply's answer and its replay, `getJob`, `listJobs`, `cancelJob`, the store's own view of a job) shows
  plain arguments and leaves a write-only one out: the member is omitted, so not even its length is shown (the contract
  names no marker; the audit names ids, and a console line's length in a member of its own). An argument the table does
  not name is left out of a read as well, and the signed bytes of a command that holds a write-only argument are not
  shown.
- No log line carries a write-only value; the apply's log line names the job with its plain arguments only.

`tests/test_jobs_dm_args.py` walks the table against `contracts/device-management/v1/openapi.yaml` (every operation of
its requests and every job operation, each argument, each member marked secret), so a change of the contract or of the
table that leaves them apart fails there. No operation that takes a write-only argument is carried yet.

**Storage.** An open job holds its write-only values, because they are to be delivered: in its command and request
body, its arguments, the signed bytes of its attempts and requests, and its preview's arguments until the apply. When
the job reaches any terminal state (`succeeded`, `failed`, `refused`, `cancelled`, `expired`, `unknown`), the same
transaction that ends it removes them from every one of those columns: the command, request body and arguments are
rewritten with the write-only members left out (plain arguments stay), and signed bytes that carried them become the
text `redacted`. The apply's first answer, the state, the outcome, the attempts' numbers and deliveries and the plain
arguments stay, so a replay of the apply still answers the first body. A preview that expires unused, or is consumed
by an apply, loses its arguments at the next operation (`jobs_dm_previews.scrubbed` marks it). When a job store is
opened, the same removal runs for every job already terminal and every preview already consumed or expired, so a
database written before the rule is cleaned at its next start; it can be repeated. Step 6 of the jobs migrations lets
a closed job's copies shrink and nothing else. The removal reaches the files as well: `secure_delete` overwrites the
freed bytes, and after the commit the write-ahead log, which keeps earlier versions of a page, is moved into the file
and cut to nothing. While a reader still uses the log it stays, and the next transaction of the writer tries again. The audit holds ids only, an apply's answer is the masked view, and a
control (`job.get`, `job.cancel`) names a job number: no other table ever held a value.

**A backup of an open job carries its write-only values.** The online backup copies the file as it is, so a job that
has not ended is in the copy with its arguments, as it is in the database (same mode, `0600`). They are not stripped,
because a restored copy has to deliver the job it held, and a command without its argument is a different command.
Every job that ended before the backup was taken is in it without them.

## Importing the Backend export

`mecon-core import-backend FILE --expect-format NAME [--dry-run]` reads the file the current Backend writes for this
core (JSON lines: a header, then accounts, fleets, fleet roles, device assignments and devices) and writes it into the
core's own tables through the identity, devices and operations interfaces. It adds no model of its own.

- **Validate first, write nothing on a failure.** The header must carry the format name given with `--expect-format`
  (the importer holds no format name of its own), version 1, a `counts` map equal to the records in the file, and a
  `schema` block. For each record type, `records[type].count` and `sha256` are recomputed over that type's lines (each
  JSON line with its newline, UTF-8, in file order). The `schema.fingerprint` cannot be recomputed from the file alone
  (the file does not carry the table and column list it was taken over); it is checked for its shape and kept in the
  import's audit entry, with `migrations`, `latest_migration` and the sha256 of the whole file. Every record is then
  checked against the core's own constraints (an address the core accepts, a fleet name of 1 to 64 characters, a
  device label of at most 64 characters or null, known roles and states, source keys of the form `<prefix>:<table>:<id>`, every reference resolving to a
  record in the file, no repeated key, address or fleet role, an assignment's `active` agreeing with `revoked_at`).
- **Refusal.** Any failure refuses the whole file: exit 1, nothing written, and every failing line on stderr as
  `line N: TYPE: REASON`. The reason is a fixed text; no address, label or other value of the file is ever printed.
  A truncated file (no final newline, a missing record, a wrong count or hash) is refused the same way.
- **One write transaction.** What the schema's rules refuse at write time also refuses the file, with its line named
  and every such record listed: above all an account's sixth live device (`assignment_limit`). The import never breaks
  the five-device limit, and never raises it.
- **Dry run.** `--dry-run` does both phases and rolls back; it prints the counts a real run would.
- **Report.** On stdout, JSON per record type: `in_file`, `imported`, `unchanged` and `skipped` (a count per reason);
  `imported + unchanged + skipped` equals `in_file` for every type. `user` also has `linked_existing`: accounts of the
  `unchanged` count that were there before the import, found by address.
- **Idempotent.** `operations_import_map` maps each imported record's `source_key` (kept as an opaque string; its
  prefix is never interpreted) to the core's id. A second run finds every record and writes nothing, not even an audit
  entry. The import only creates; it never changes a record the core holds, so a later export's changed values are not
  applied.
- **Audit.** Every imported account has an `identity_audit` entry (`account_imported`, actor `backend import`, naming the
  source key, never the address); fleets, roles, devices and assignments have their usual `devices_audit` entries (actor
  `backend import`; an assignment's, written by the schema's triggers, are at the time the source gave). A run that
  imported anything adds one `backend_import` entry with the counts, the file's format, schema block and sha256.

Run it on a copy of the data directory first, with `--dry-run`, then for real.

### Mapping choices

| Export | Core |
|---|---|
| `user` | An `active` account with its address; display name is the address; `administrator` is Instance Admin. It signs in by magic link to that address. No invitation is made and no mail is sent. An account with that address already is taken as it is and not changed. `created_at` is kept. `invited_by`, `test_expires_at` and `observations_withheld` have no place in the core and are dropped. |
| `user` with `is_test` | Skipped (`test_account`): the core has no test-account notion. |
| `fleet` | A fleet with its owner (the core never has a fleet without one). Skipped when `deleted_at` is set (`deleted_fleet`; the core has no soft delete) or when its owner was not imported (`owner_not_imported`). |
| `fleet_member` | The `owner` record is the fleet's owner role, made with the fleet; a `member` is a member role. Skipped when the fleet or the user was not imported. |
| `device` | A device record in the fleet: `active`, `revoked` when `enrolment_state` is `revoked`; `pending` and `active` both are `active`. Roles: `companion_gateway` is `companion`, `repeater_observer` is `repeater`, `room_server` and `unknown` as they are; a role not listed refuses the file. A null `device_id` is imported (the core makes its own id). Skipped when its fleet was not imported. |
| `unassigned_device` | Skipped (`no_fleet`): a core device always belongs to a fleet. |
| device label | A null or blank label takes the device's logical id when that fits in 64 characters, else `Unnamed device`; `fleet_since` may be null and is not kept. |
| `device_assignment` | History is kept: a revoked assignment is replayed (started, then ended as `unassigned` at `revoked_at`); an active one is a live assignment. A null user is skipped (`no_user`). Skipped, with the reason, when the device or user was not imported, the device is not a Companion (`device_not_companion`: the core assigns only Companions), the device was already revoked in the core (`device_revoked`), or the user holds no role in the device's fleet (`user_not_in_fleet`; the core gives a member role only for a live assignment). |

What the core has no place for is dropped, not stored: a device's node public key and its enrolment proof (the core
keeps a device's key only with the binding proof of its own enrolment), transport, interface and hardware fields,
firmware version, `is_test_board`, the logical `device_id`, and `owner_user` (the core's access follows fleet roles
and assignments). A device whose enrolment is `revoked` is revoked after its assignments are replayed; a live
assignment it has in the source stays as it is. The export's `schema` block is the exporting side's, not the core's.

## Identity custody

The core's side of contracts/identity-custody/v1 (draft): the Backend's delegated copy of a Companion's MeshCore
identity key, kept sealed at rest, and the acceptance of the Companion's export. Implemented and tested in this
repository; it has not run in any deployment, and the firmware that would make the export has not run the sealing.

With `[custody]` (`kek_dir`), and `[endpoints]` and `[deployment]`, the `custody` module is served. Without them nothing
of it is built and the module's tables stay empty.

### The record, the copy and the key-encryption key

- **The record** (`custody_records`) is the custody of one identity: the device, the assigned account, the
  assignment's stamp, whether the identity may send, its state (`pending`, `held`, `suspended`, `unavailable`,
  `ended`), the identity's public key (null while pending), the accepted job and the time of the last change. No column
  of any table can hold key material.
- **The copy** (`custody_wraps`) is the identity's 64-byte expanded key (the clamped scalar and the prefix) wrapped with
  ChaCha20-Poly1305 under the key-encryption key (KEK): a 12-byte nonce, an 80-byte ciphertext, and the KEK generation.
  The column takes exactly 80 bytes, so a plaintext does not fit; a trigger refuses a copy for a record that holds no
  key. The wrap's associated data names the identity, this instance and the generation, so a wrap cannot be moved to
  another identity or generation.
- **The KEK** is 32 random bytes in `<kek_dir>/kek-<n>.key`, in the key-file format (64 hex digits, mode 0600, owned by
  the running user, never a link), outside the data directory (the config refuses a `kek_dir` inside it) and so outside
  every backup of it. `custody kek-init` makes generation 1 and never replaces a file. A restart reads the KEK and needs
  no person.
- **A lost KEK** (the file is missing, refused by the key-file checks, or is another key) is a state, not an error: a
  copy it wrapped reads as `unavailable` (the status view's state; the reason `kek_lost` is on `Status.reason` and in
  the CLI's stderr), a new copy is refused `custody_unavailable`, and the rest of the core runs.
- **Rotation** (`custody kek-rotate`) makes the next generation and re-wraps every copy that opens, in one transaction;
  the old generation is retired and its file kept. A copy that cannot be opened (its generation is lost) stays as it is
  and is counted as `unreadable`. If the transaction fails, the new file is removed. `custody kek-destroy N` destroys a
  retired generation's file once the operator knows no retained backup needs it; it refuses the current generation and
  any generation a copy is still wrapped under. The core does not track which backup needs which generation: a backup
  is a copy of the database, so it holds the wraps and their generation numbers, and the operator keeps a KEK that a
  retained backup needs.
- **The status view** (`Custody.status`, and `POST /custody/status/read` with the capability `custody.status`: the
  device's assigned user, a Fleet Owner of its fleet, an Instance Admin; no agent token) is the contract's
  `custody_status`: the state, the identity's public-key fingerprint, the device, the user, the number of peers known to
  hold a copy and the limits of an end. It has no field that can carry key material.
- **The audit log** (`custody_audit`, `custody audit`) records ids, fingerprints and codes in the contract's audit form,
  and cannot be changed or deleted.
- **The identity job.** The core has no federated assignment record and no identity job in the job store yet. A device's
  live assignment is stamped `<instance id>:<n>` with `lamport` = `n`, the devices module's own increasing assignment
  sequence, and `custody job DEVICE` makes the identity job of that assignment: a pending record, the job number
  (`job-<n>`), this peer as the recipient and the stamp. Nothing dispatches the job to a Companion yet.

Not here: the federation of a copy to the other peers (so a held record counts one custodian, this peer) and cold
recovery. Nothing sends or receives messages yet, so nothing calls the use port outside the tests.

### Using a copy

`custody.api.UsePort` is what the messaging module gets. No method answers a key, or anything that could stand for one
(a shared secret stays inside):

| Method | Answers |
| --- | --- |
| `identity_of(conn, device_id)` | the identity id of the device's live assignment, or None |
| `decrypt(conn, identity_id, user_id, peer_public_key, sealed, now)` | the payload (still zero-padded), or None when it does not open |
| `encrypt(conn, identity_id, user_id, peer_public_key, data, now)` | `MAC \|\| ciphertext` for the peer |

`decrypt` is the contract's `decrypt` use; `encrypt` builds the sealed packet of its `send`. The port does not sign
(adverts): a constant-time signing path for the expanded key is not designed yet. The peer encryption is MeshCore's:
X25519 of the clamped scalar with the peer's key, AES-128-ECB, and the first 2 bytes of an HMAC-SHA256. It has not run
against the firmware. Private channel keys are not held, so channel messages are not decrypted.

Instead of a result, a method answers `UseRefused` with the first of these that holds, in the order of the contract's
profile: `identity_ended`, `custody_suspended`, `send_not_allowed`, `not_assigned_user`, `custody_unavailable`. (The
contract's reference model asks about the user before suspension and the send right; its cases do not tell the two
orders apart.) A use that succeeds is counted per identity, UTC day and use, so the methods run in the caller's write
transaction. The audit log shows each count as one `use_counted` entry, not one entry per use. An imported record
follows no assignment, so it cannot be used.

A send attempt keeps the identity id it was made for: after an end, or a new assignment, it is refused
`identity_ended` with nothing built.

### The end of custody

Custody ends with the assignment. A trigger on the assignments table does it in the statement that ends one, so every
path is covered in that path's own transaction: `unassign`, `disable` of the account (`system_unassign`), and a
device's removal, revocation or report of loss. Those last three also end custody explicitly, before the device
changes, so that the entry names them (`remove`, `revoke`, `report_lost`) and so that a record with no live assignment
(an imported one) ends too. A disabled account is how an account is removed here: the core deletes none.

An end deletes the wrap, marks the record `ended` and writes a `custody_ended` audit entry, together or not at all. The
database runs with `secure_delete`, so the deleted wrap is overwritten in the database file; the write-ahead log and
earlier backups can still hold it, wrapped under the KEK. The entry's actor is `system`, or `usr_` followed by the
account id, the form the contract's audit schema takes. The upgrade to custody step 4 ends the custody of assignments
that had ended before it.

### Accepting an export

`custody accept FILE` and `POST /custody/exports/accept` (the service token; the export's node-key signature is its
credential) take a Companion's export (`schemas/export.schema.json`) and run the checks of `ic-export-accept` in the
contract's order. The first that fails refuses, with nothing stored but its audit entry:

`malformed`, `foreign_deployment`, `wrong_recipient` (another instance id, or another key fingerprint than this
instance's), `unknown_device` (not enrolled), `device_revoked` (revoked or lost), `bad_signature` (the node key's Ed25519
signature over the domain `MECON-IC-EXPORT-v1`, a NUL and the export without its signature, in sorted-key compact JSON),
`unknown_job`, `stale_assignment` (the stamp is not the device's live assignment, or not the job's), an export delivered
again (answered as the first time), `replayed_nonce` (per device), `custody_unavailable` (no usable KEK; the seal is not
opened), `seal_failed`, `key_mismatch` and `custody_exists`.

- **The seal** is HPKE (RFC 9180) base mode with DHKEM(X25519, HKDF-SHA256), HKDF-SHA256 and ChaCha20-Poly1305, built
  here from `cryptography`'s primitives (the pinned release has no HPKE). The recipient key is the X25519 form of the
  instance key (`[endpoints] instance_key_file`). The `info` is the string `mecon-identity-custody/1`, then the
  Deployment id, the identity's public key text and the recipient's instance id, each after a `|`, the form the
  contract's reference writes (its text says only "followed by"). The tests run the construction against the RFC 9180
  A.2.1 vectors and against an independent node:crypto seal.
- **The key** must be 64 bytes with a clamped scalar that derives the stated public key (scalar times the base point).
  A sealed value of 16 to 128 bytes is opened and, if its plaintext is not 64 bytes, refused `key_mismatch` (the
  contract's case `exp-16`); other lengths are `malformed`.
- **A refusal** is the contract's `custody_refusal` (a code and nothing else). No refusal, audit entry or log line holds
  an export's sealed value, nonce or signature, or any key. A body that is not JSON is refused `malformed` and, naming
  no device, is not audited.
- `tests/test_custody_cases.py` replays the contract's `export` cases, and `tests/test_custody_use_cases.py` its `use`
  and `end` cases, against the core with real keys. Expectations of
  the federation of a copy (`custodian_count` above 1, `copy_sealed` entries) are left out of the replay; the test file
  says so.

### Importing identity secrets sealed to this core

For the production move, the current Backend re-wraps each Companion identity secret to a public key this core
supplies, so its own wrapping key never leaves it. `custody import-key-new` makes a one-off X25519 key pair, keeps the
private half wrapped under the custody KEK (`custody_import_keys`) and prints only the public key
(`{"import_public_key": ...}`). Only one import key is active at a time.

`custody import FILE` takes this JSON document (every key and sealed value is unpadded base64url):

```json
{"kind": "identity_import", "deployment_id": "dep_...", "import_public_key": "<the key printed above>",
 "rows": [{"identity_public_key": "<43 chars>", "device_id": "<optional>",
           "sealed": {"enc": "<43 chars>", "ciphertext": "<22 to 171 chars>"}}]}
```

A row's `sealed` is the custody seal (HPKE base mode, X25519/HKDF-SHA256/ChaCha20-Poly1305) of the identity's 64-byte
expanded key to the import key, with `info` = `mecon-identity-import/1|<deployment id>|<identity public key>`. The core
opens every row, checks that the opened key derives the listed public key, and only if every row passes stores each
secret as a custody record (held, wrapped under the KEK like any copy; one `custody_held` audit entry each, never a key)
in one transaction, then destroys the import key (its private half is removed from the row). A file that names another
key is refused `wrong_import_key`, another Deployment `foreign_deployment`, a destroyed key `import_key_destroyed` (so a
second run is refused), a malformed document `malformed`. If a row fails, nothing is stored, the key stays, and the
command prints each failing row by index with a code (`malformed`, `duplicate`, `custody_exists`, `open_failed`,
`key_mismatch`) and exits 1. An imported record has user `imported`, the row's `device_id` (or `imported-<hex>`) and a
synthesised assignment stamp `import:<n>`; it is not tied to a device assignment. `custody import-key-destroy` destroys
the active key without importing. A KEK rotation re-wraps the active import key, and a generation it still needs is not
destroyed. Nothing secret is printed or logged. Private channel keys are not imported: that is not built.

## Commands

```sh
mecon-core [--config PATH] serve                    # or: python -m mecon_core serve
mecon-core [--config PATH] --check-config
mecon-core [--config PATH] check
mecon-core [--config PATH] status                   # instance id, versions and migration state, no service needed
mecon-core [--config PATH] backup DIR
mecon-core restore-check FILE_OR_DIR
mecon-core [--config PATH] migrate up [--module M [--to N]]
mecon-core [--config PATH] migrate down --module M [--to N]   # one step down unless --to says otherwise
mecon-core [--config PATH] bootstrap-admin | invite | recover | disable ...   # see Identity
mecon-core [--config PATH] fleet | device | assign | unassign | access audit ...  # see Devices and access
mecon-core [--config PATH] import-backend FILE --expect-format NAME [--dry-run]   # see Importing the Backend export
mecon-core [--config PATH] signer keygen FILE [--avoid INSTANCE_ID ...]   # see The device-request signer
mecon-core [--config PATH] deployment create ROOT_KEY_FILE RECOVERY_FILE  # see The Deployment authority
mecon-core [--config PATH] deployment show
mecon-core [--config PATH] enrolment status         # whether device enrolment is on (exit 0) or off (exit 1)
mecon-core deployment new-root ROOT_KEY_FILE                               # see The Deployment authority
mecon-core [--config PATH] deployment import-handover BUNDLE --expect-sha256 HEX [--member KEY ...]
mecon-core [--config PATH] deployment revoke-manager MANAGER_ID   # see The Deployment authority
mecon-core [--config PATH] deployment rotate-root
mecon-core [--config PATH] deployment finish-rotation
mecon-core deployment open-sealed-root BACKUP RECOVERY_FILE
mecon-core [--config PATH] custody kek-init | kek-rotate | kek-destroy N | kek-status | job DEVICE | accept FILE | import-key-new | import FILE | import-key-destroy | status DEVICE | audit   # see Identity custody
mecon-core [--config PATH] leases keygen FILE | keys | revoke-key KEY_ID   # see Offline leases
```

Exit status: 0 done, 1 refused or failed (the reason is on stderr), 2 usage. Versions are per module, so `--to` needs
`--module`, and `down` always names its module. A SIGTERM stops the service cleanly: the writers finish their queued
jobs and the files are closed. Open revocation feeds are closed after at most 5 s.

## Running it

A release `vX.Y.Z` publishes the image as `<forge registry>/hoejriis/mecon-core:X.Y.Z`, and each change on `main`
that touches the core's image publishes `mecon-core:main-<12-char commit>`. The `core-image` workflow builds it with
kaniko, without a Docker daemon, and prints the digest in its run summary. Pin the image by digest. To build it
yourself, run from the repository root:
`docker build -f core/Dockerfile --target runtime -t mecon-core .`

It needs a config file at `/etc/mecon-core/config.toml`, mounted read-only. Without one it refuses to start. It runs
as an unprivileged user, with the database files on a volume at `/data`, and works with a read-only root filesystem.
Its health check calls `/healthz` on port 8080. Publish the port with `-p <private-ip>:8080:8080`.

## Tests

```sh
pip install --require-hashes --no-deps -r requirements-dev.lock
python -m pytest -q          # unit tests, migrations, backup, the module boundary, the real process
python scripts/mutation.py   # every mutant must make a test fail
MUTATION_TESTS="tests/test_tokens.py tests/test_access.py" python scripts/mutation.py at1 at2   # a targeted run
python scripts/mutation-jobs.py   # the jobs module's mutants, against its own tests
MUTATION_SHARD=2/6 python scripts/mutation-jobs.py   # one of the six jobs-mutation shards of a full run: every 6th selected mutant from the 2nd
python scripts/mutation.py --all-tests c1   # every mutant runs the whole selection (default: only the tests that reach its lines; MUTATION_ALL_TESTS=1 too)
MUTATION_TESTS=tests/test_coverage_sources.py python scripts/mutation.py cs1 cs2 cs3   # the coverage sources' mutants cs1 to cs16
MUTATION_TESTS=tests/test_jobs_signer.py python scripts/mutation.py sg1 sg2 sg3   # the signer's mutants sg1 to sg25
python scripts/mutation.py da1 da2 da3   # the Deployment authority's mutants da1 to da22, against their own tests
python scripts/mutation.py bi1 bi2 bi3   # the Backend import's mutants bi1 to bi31, against tests/test_backend_import.py
python scripts/mutation.py ic1 ic2 ic3   # identity custody: the copy at rest and the KEK (ic1 to ic20); the export (ie1 to ie41); the import of sealed identity secrets (im1 to im18)
python scripts/mutation.py ol1 ol2 ol3   # the offline leases' mutants ol1 to ol15, against their own tests
```

A mutant may name its own test files (the enrolment mutants do), and then runs only those.

- `tests/test_process.py` runs the real process:
  - a fresh directory starts, answers `/healthz` and `/readyz`, stops on SIGTERM, and starts again with the same
    instance id (read by `status`);
  - a SIGKILL while `/healthz` writes probes leaves a file that passes `check` and starts again;
  - a SIGKILL during a stream of writes keeps every acknowledged write, with no row half there;
  - a refused start exits 1 and says why.
- `tests/test_identity_acceptance.py` runs the real process with `[identity]` and the operator commands:
  - a new instance without SMTP: a bootstrap to a pipe is refused, one with `--print-link-to-file` writes a mode-600
    file whose bearer link signs the first admin in, once, and a second bootstrap is refused; an invitation's printed
    link activates the account and signs it in, once; a magic-link start answers 202 and stays `pending`, since no
    mail can be sent, and a code for it is `not_approved`;
  - logout and `disable` end sessions, which are refused at once and reported on a revocation feed open beside them;
    a repeated logout announces nothing;
  - recovery: the old sessions are refused, an earlier recovery link stops working, and the new link signs in; an
    Instance Admin's recovery needs `--confirm`;
  - with a loopback SMTP relay: a mailed invitation only activates; a mailed sign-in link's page answers the code,
    which the mail does not carry; no poll carries a session; a wrong code is counted; the right code, typed in lower
    case, releases the session once; a recovery tells the old address and ends the session.
- `tests/test_identity_login.py`, `test_identity_lookup.py` and `test_identity_cli.py` cover the rest of the module
  in process: every Denied reason, the CSRF and Origin rules, the limits, the mailer and the config.
- `tests/test_devices.py` and `test_devices_cli.py` cover the devices module: below the store, hand-written SQL
  for a second live assignment, a sixth, an assignment to a non-member, a change to an ended assignment and a delete
  each fail at the database, and the indexes and the slot hold even with the naming trigger dropped; the audit fails
  closed for every change, a disable included; the system unassignment; the last owner and members who hold
  devices; the views; the module dependencies on migration; each command and each of its refusals.
- `tests/test_access.py` covers the capability resolver: every capability against each principal (the assignee, an
  owner, an owner who is also the assignee, a member, an Instance Admin who owns no fleet, the other fleet's owner
  and member, a stranger, a disabled account), unknown and unserved capabilities, a row that allows no one, a read
  error, a session that ends between two calls or after its lookup, an admin-flag change, a demotion and a
  reassignment between two calls, the list scopes, cursor tampering and cross-list and cross-account cursors,
  `/lookup`'s capabilities and `break_glass` for each role, the role areas `fleet` and `admin` (a fleet owner with an
  empty fleet, an Instance Admin who owns no fleet, a device user, an account with no relation, a member who is not an
  owner, a role changed between two calls, a disabled account), and the route wrapper's order of checks.
- `tests/test_reader_ops.py` covers `listDevices` and `readEvents`: the order of the transport checks; each caller of
  a two-fleet world (an assignee, a Fleet Owner with no device, an owner who is also an assignee, members, the other
  fleet's owner and member, an Instance Admin) lists and reads only their own; with `limit` 1 every page is full while
  devices in scope remain and every cursor holds only the last key shown; cursors from another list or account; a
  reassignment on the next call and an old cursor; `device_status` to the assignee only; `authorization_changed` to
  the former and the new assignee only; an older cursor after a reassignment; coalescing; never-issued, pruned and
  aged-out cursors; the long poll answering early, waiting, re-reading the scope each round and ending on a session
  that ends during it.
- `tests/test_isolation.py` and `tests/test_walker.py` are the isolation suite and the route walker (see
  [Isolation and the route walker](#isolation-and-the-route-walker)); the walker's self-tests show it fails on a route
  it cannot classify, a route that leaks a label, an event route that leaks a device, a device id hidden in a cursor,
  and a scoped route that answers no one.
- `tests/test_tokens.py` covers the tokens module: each class's default and cap, refused never clamped, and the
  same bounds in the database; the secret stored as its hash only; the order of checks; who mints each class; the
  list and revoke by id (the minter's only); the agent token's lookup, its areas, `out_of_scope`, its fleet bound and its re-check on later
  operations; the rate limit by clock minute; `last_used_at`; the write audit; each cascade and its transaction (an
  assignment ended or moved included); the
  live checks of bridge and connector tokens (a connector whose minter lost the role without a cascade included);
  the revocation feed. `tests/test_tokens_cases.py` replays every case of `contracts/access-tokens/v1/cases` against
  the core, with the holds and frames the core does not serve yet emulated by the test.
- `tests/test_jobs_lifecycle_cases.py` replays every lifecycle fixture of `contracts/job-lifecycle/v1/fixtures`
  (A to J) step by step against the job store on a SQLite file, comparing each step's response, deliveries, ignored
  count and every job's view exactly and checking each against its schema; a restart closes and reopens the store
  and must leave the persisted state unchanged. Every document of fixture K must fail its schema, and its create
  requests must be refused by the store. Beyond the fixtures it covers expiry (no fixture reaches `expired`), the
  lease across a restart, the re-delivery cadence and stored bytes, the abandon deadline counted from signing, and
  the schema's triggers. `scripts/mutation-jobs.py` breaks the send-safety, `unknown`, late-answer, lease, cancel,
  authority, idempotency and expiry rules and the triggers one at a time; every mutant must make a test fail.
- `tests/interop_driver.py` drives this core for the facade's tests: it seeds a case's world (accounts, an Instance
  Admin, fleets with their owners and members, devices and their assignments) and maps the runner actions. The
  facade's `tests/test_core_interop.py` runs every Reader API case through the facade against it over HTTP,
  and replays the reader-core cases this core serves (`reads-01`, `reads-11`, `transport-04`, `transport-05`,
  `transport-07`, `events-03`, `events-04`, `events-05`, `events-07`, `events-08` and `events-09`) raw against it.
- The mutation check breaks these rules one at a time:
  - the migration guard (a changed step, a newer database);
  - the integrity refusal at start;
  - the full writer queue's 503;
  - the `/healthz` probe cap, the umask, and the directory tightening and refusal.
  - identity sessions: an ended, revoked, unknown, invited or disabled session accepted; no session ended when an
    account's admin flag or state changes; the feed's `session_ref` equal to the stored hash;
  - the CSRF and Origin checks, the approve POST's Origin check included;
  - links: single use; expiry (an expired invitation); a mailed invitation or a login link that signs its confirmer
    in; a delivered request releasing its session again;
  - the code: a wrong code accepted; the attempt cap not applied; a code before approval counted; a code not bound
    to its request; the code compared as typed; a poll that carries a session;
  - the bootstrap guard and its race (`BEGIN` instead of `BEGIN IMMEDIATE`), and a printed link sent to a pipe;
  - the commands: recover without ending sessions, the last admin disabled, recover on an admin without
    `--confirm`, no audit entry;
  - the same answer for an unknown address;
  - each rate limit, the per-request poll cap, the /64 key, the three mail caps and the fail-closed table;
  - credentials and tokens stored in clear; a secret file open to group or others, or stripped of all whitespace;
  - and the service token check (plain comparison, skipped, or any header);
  - devices: each unique index made plain, the slot's `NOT NULL` dropped; each named precondition dropped, an
    already-ended insert allowed; an assignment deleted, an ended one changed, a live one's fixed columns changed;
    each assignment audit trigger, each `authorization_changed` trigger and the revision dropped; the store's audit
    entry dropped, a command's change and its entry not in one transaction; the disable trigger dropped or its actor
    changed; the last-owner triggers, the fixed role keys and the member-assigned trigger dropped; the principals view
    counting an ended assignment, an inactive account or a fleet owner as `assigned_user`; the module dependency
    checks on migrate up and down; the no-owner check;
  - enrolment (its own test files only): the binding not verified, verified over the presented nonce instead of the
    enrolment's (a replayed proof), or passing for any key; a device id another key holds or a known node key
    accepted; each unique id and key of `devices_identities`, and the bound enrolments' key index, made plain; a bound
    enrolment bound again, and the schema's spent-nonce trigger dropped; the nonce in an owner's read, in the
    enrolee's read after the bind or after its opener lost the fleet, or in a replay after the enrolment left open;
    an account the enrolment does not name binding it; the read-back's signature or its Deployment not checked; the
    opener's authority not checked; a BLE first provisioning; a revoked device in the topic ids; no node key in the
    `Reach` port; the verifier opening an answer with no signature check;
  - the resolver: the route wrapper without its `authorize` call or its service token check; the session not
    re-checked, or an ended, expired, disabled or other account's session accepted; an unknown or unserved
    capability allowed; a row that allows no one, or a relation without permission, allowed; `forbidden` answered
    403 instead of the same 404; `instance_admin` or `fleet_owner` added to `devices.list` or
    `events.device_status`; `instance_admin` held without the account's flag; a read error read as an allow; the list
    scope not bound to the account; an unserved area reported `available`; `/lookup` not asking the resolver;
    `break_glass` true for an Instance Admin;
  - cursors: the MAC not checked, not bound to the account or to the list, the key not derived, an over-long cursor
    accepted;
  - `listDevices`: the scope moved from SQL to a Python filter after the page is read, or ignored; the route not
    declared through the resolver; its cursors signed under a list name another list could share; a full last page
    with a `next_cursor`; an undecodable cursor read as the first page; an Instance Admin's flag widening a list
    scope; the caller's standing (its admin flag included) cached across calls instead of read from the tables;
  - `readEvents`: `device_status` filtered when it is written instead of when it is read; the feed not filtered by
    the caller's devices; the route not declared through the resolver; the session and scope read once per long poll
    instead of each round; a never-issued, above-newest, pruned or non-canonical cursor accepted; pruning the newest
    row; no coalescing, or coalescing that keeps the oldest change; `device_status` filtered only when read (a new
    holder gets the former holder's period); a status recorded with no holder;
  - isolation: the list scope reaching the devices of the caller's fleets; an admin route, declared as `listDevices`,
    that answers an Instance Admin every device's label; a new route under an operation the walker does not know; the
    event feed's device rows loosened to every device the caller has a relation to, or counting ended assignments;
    `authorization_changed` reaching every account; the list scope counting ended assignments; `forbidden` a 404 with
    a different body; an Instance Admin's relation read as a permission; the unassignment's `authorization_changed`
    naming the device;
  - access tokens: each class's default and cap, the floor, the rate limit's default and cap, and a lifetime
    clamped instead of refused; the database's lifetime, rate and stored-hash checks; the bearer refusal dropped,
    the token-caller refusal dropped, or the bearer checked after the session; a non-admin minting an agent token; a
    fleet mismatch accepted; an Instance Admin or a fleet owner listing or revoking by id another person's token; the
    secret stored instead of its hash; each live check
    (the minter's admin flag, a bridge or connector minter's hold, the device active, the fleet, expiry at
    `expires_at`, revoked, a token id under another account, a device secret used as an agent token, a bridge token
    at the DFU fetch, another device's socket); the lookup not dispatching, allowing a read token to write, or
    answering areas outside the token; the narrowing by area, write access and fleet; the rate limit dropped or off
    by one; `last_used_at` moving on every use or never; the write audit dropped; the feed rows of a revoke, an
    expiry and a cascade dropped; revocations made changeable; each cascade dropped, widened or given another actor;
    the assignment cascade dropped, widened to every device or every minter, or taking over a disable's revocations;
    no redaction of a device id after `minter_lost_role` or `fleet_transferred`, redaction after a plain revoke, or
    the redaction written to the stored row;
  - the walker itself (its helpers, killed by its self-tests): an unknown route or operation walked under a default
    class; the Instance Admin skipped; list cursors not followed; events read from now only; a scoped route that
    answers no one passing; base64url values not decoded; every owned canary allowed.

CI (`.github/workflows/core.yml`) runs both commands. It then builds the image and checks that the image:

- runs unprivileged and refuses to start without a config;
- starts on a fresh volume with a read-only root, with `/data` at `0700`;
- keeps its instance id across a restart;
- passes `check`, `backup` and `restore-check` inside the container.
