# Config, health and commands

## Config

A TOML file, named by `--config`, else `$MECON_CORE_CONFIG`, else `/etc/mecon-core/config.toml`. See
[`config.example.toml`](../config.example.toml).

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
```

- `config_version` must be 1.
- Unknown keys are refused, at the top level and in each table, and so are values of the wrong type or out of bounds.
- `mecon-core --check-config` exits 0, or 1 with the reason.
- A secret is named only by the path of a file holding it, in a key ending in `_file`, never by value. A test checks
  that no config key could take a secret's value.
- The optional `[identity]` table turns sign-in on (see [Identity](identity.md#identity)). Without it the core serves no identity
  route.
- The optional `[coverage_sources]` table (`enabled = true` or `false`) turns the native coverage credentials on or
  off (see [Coverage sources](coverage-sources.md#coverage-sources)). Without it the capability is not reported and the routes answer 404.
- The optional `[broker]` table attaches the jobs module's broker worker (see
  [The broker transport](jobs.md#the-broker-transport)). Without it nothing of the worker is built.
- The optional `[broker_admin]` table gives the core a broker administration port (see
  [Broker administration](devices.md#broker-administration)). Without it the core administers no broker.
- The optional `[signer]` table names the manager key that signs device requests (see
  [The device-request signer](jobs.md#the-device-request-signer)). `[broker]` needs it: without it a core with `[broker]`
  refuses to start.
- The optional `[deployment]` table makes this peer its Deployment's authority (see
  [The Deployment authority](federation.md#the-deployment-authority)). It needs `[signer]`, whose `deployment_id` must be
  `[deployment]`'s without `dep_`.
- The optional `[endpoints]` table serves the signed endpoint catalogue and identity answer (see
  [Endpoint discovery](federation.md#endpoint-discovery)). It needs `[deployment]` and `[identity]`.
- The optional `[enrolment]` table turns device enrolment on (see [Enrolment](devices.md#enrolment)). It needs `[deployment]` and
  `[identity]`. Without it the enrolment routes answer 404.
- The optional `[custody]` table (`kek_dir`) turns identity custody on (see [Identity custody](custody.md#identity-custody)). It
  needs `[endpoints]` (the instance key) and `[deployment]`, and `kek_dir` must not be inside `data_dir`.

## Health

Both routes are internal and unauthenticated. Never put them on the Proxy allowlist. The default `host` is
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

Neither body carries the instance id or any version. `mecon-core status` prints them (instance id, app and config
version, each module's schema version, the modules behind their head) from the data directory; it needs no running
service.

## Commands

```sh
mecon-core [--config PATH] serve                    # or: python -m mecon_core serve
mecon-core [--config PATH] --check-config
mecon-core [--config PATH] check
mecon-core [--config PATH] status                   # instance id, versions and migration state, no service needed
mecon-core [--config PATH] backup DIR
mecon-core restore-check FILE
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
```

Exit status: 0 done, 1 refused or failed (the reason is on stderr), 2 usage. Versions are per module, so `--to` needs
`--module`, and `down` always names its module. A SIGTERM stops the service cleanly: the writers finish their queued
jobs and the files are closed. Open revocation feeds are closed after at most 5 s.
