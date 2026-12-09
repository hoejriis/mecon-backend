# mecon-core

The foundation of MECON's public Backend core: a Starlette and uvicorn process (Python 3.11 or later) with its
storage, migrations, integrity checks, backup, config and internal health routes. It has no domain behaviour yet:
no messaging, identity, device or federation routes, no reader-core routes and no authentication. Those come in
later slices.

**Status.** Implemented and tested in this repository's CI. It has not run in any deployment.

## Modules

The core is one process with six modules, each a subpackage of `mecon_core`:
`messaging`, `identity`, `devices`, `observations`, `federation` and `operations`.

- Each module has one public interface, `mecon_core.<module>.api`, and its own migration steps in
  `mecon_core.<module>.migrations`.
- A module may import anything of its own, but of another module only its `api`. The framework (everything outside
  the modules) is held to the same rule. `tests/test_boundary.py` reads every import in the source and fails the build
  on a violation; it also checks that the check itself catches each kind of violation.
- Only `operations` has data so far: the instance record. Its `instance_id` (`ins_` and 32 hex digits) is created at
  the first start and kept across restarts. The other five modules are empty skeletons with no migration steps.

## Storage

- **Files.** The modules share one file, `<data_dir>/core.sqlite3`. A module may declare its own file instead
  (`ModuleSpec(file=...)`), which gets its own `schema_migrations` table and its own writer. No transaction spans two
  files. No module declares its own file yet.
- **Settings.** Every connection uses `journal_mode=WAL`, `synchronous=FULL`, `foreign_keys=ON` and a busy timeout
  (`busy_timeout_ms`, 5000 by default).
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
over the version and both scripts.

A start (and every `migrate`) is refused, with the reason, when:

- an applied step's checksum differs from the code's: the step was edited after it ran;
- the database is newer than the code: a step above the code's head, or steps of a module the code does not have;
- a module's applied steps have a gap.

`mecon-core migrate up|down` takes an online backup into `backup_dir` first, unless no file holds an applied step
yet. A fresh database has nothing to lose. With `migrate_on_start = true` (the default), a start applies pending steps
the same way, backup first. With `false`, the core starts behind its head and `/readyz` says so.

A test checks that up, down and up again leave the same schema, for the real modules and for a test module with a
foreign key, an index and a trigger.

## Integrity

- At every start: `PRAGMA quick_check`, then `PRAGMA foreign_key_check`, on every file. A failure (or a file SQLite
  cannot read) refuses the start, says which check failed, and writes nothing.
- `mecon-core check` runs the full `PRAGMA integrity_check` and `foreign_key_check`, and the migration guard, on every
  file.

## Backup

- `mecon-core backup <dir>` copies every file with SQLite's online backup API, while the service runs. Each copy:
  - is turned into a single file (rollback journal, no `-wal` beside it);
  - is checked with `integrity_check` and `foreign_key_check`;
  - is synced to disk, and gets a `<name>.sha256` file in `sha256sum` format.

  The set goes into a new directory `mecon-core-<UTC time>` under `<dir>`. It is written as `.partial` and renamed
  only when every copy has passed. `<dir>` can be the deployment's export directory, which is synced off the host.
- `mecon-core restore-check <file>` checks a copy without changing it:
  - the sha256 file, when there is one, must match;
  - a scratch copy must pass the full integrity check;
  - its migration state must be one this code accepts.

  It prints a report and exits 1 with the reason when the copy fails.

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
```

- `config_version` must be 1.
- Unknown keys are refused, at the top level and in each table, and so are values of the wrong type or out of bounds.
- `mecon-core --check-config` exits 0, or 1 with the reason.
- A secret is named only by the path of a file holding it, in a key ending in `_file`, never by value. The foundation
  reads no secret yet; a test checks that no config key could take a secret's value.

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

## File modes

The process sets `umask 077` at its start, before the first connection, so SQLite's main file, `-wal` and `-shm` and
the backup's `.sha256` sidecar are `0600`. `data_dir` is created `0700`; an existing `data_dir` or `backup_dir` is
tightened to `0700`, and a start (`serve`, `migrate`) is refused, with the reason, when one stays accessible to its
group or to others (for example, owned by another user). The image's `/data` is `0700`.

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
```

Exit status: 0 done, 1 refused or failed (the reason is on stderr), 2 usage. Versions are per module, so `--to` needs
`--module`, and `down` always names its module. A SIGTERM stops the service cleanly: the writers finish their queued
jobs and the files are closed.

## Running it

The image is built from the repository root:
`docker build -f core/Dockerfile --target runtime -t mecon-core .`

It needs a config file at `/etc/mecon-core/config.toml`, mounted read-only. Without one it refuses to start. It runs
as an unprivileged user, with the database files on a volume at `/data`, and works with a read-only root filesystem.
Its health check calls `/healthz` on port 8080. Publish the port with `-p <private-ip>:8080:8080`.

## Tests

```sh
pip install --require-hashes --no-deps -r requirements-dev.lock
python -m pytest -q          # unit tests, migrations, backup, the module boundary, the real process
python scripts/mutation.py   # every mutant must make a test fail
```

- `tests/test_process.py` runs the real process:
  - a fresh directory starts, answers `/healthz` and `/readyz`, stops on SIGTERM, and starts again with the same
    instance id (read by `status`);
  - a SIGKILL while `/healthz` writes probes leaves a file that passes `check` and starts again;
  - a SIGKILL during a stream of writes keeps every acknowledged write, with no row half there;
  - a refused start exits 1 and says why.
- The mutation check breaks these rules one at a time:
  - the migration guard (a changed step, a newer database);
  - the integrity refusal at start;
  - the full writer queue's 503;
  - the `/healthz` probe cap, the umask, and the directory tightening and refusal.

CI (`.github/workflows/core.yml`) runs both commands. It then builds the image and checks that the image:

- runs unprivileged and refuses to start without a config;
- starts on a fresh volume with a read-only root, with `/data` at `0700`;
- keeps its instance id across a restart;
- passes `check`, `backup` and `restore-check` inside the container.
