# Storage and files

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
  only when every copy has passed. `<dir>` can be the deployment's export directory, which is synced off the host.
- **A backup carries one secret.** With `[deployment]`, the set also holds `root-seal.json` (mode 600, with its
  `.sha256`): the Deployment's root key sealed to the recovery key (see
  [The Deployment authority](federation.md#the-deployment-authority)). Only the recovery file with its passphrase opens it. The
  backup holds no other key: no manager key, no genesis key, no session or credential value. A core with
  `[deployment]` whose root key file fails its checks, or is not the Deployment's current root, makes no backup.
  `mecon-core deployment open-sealed-root <backup> <recovery file>` checks that the seal opens (the passphrase is asked
  at the terminal) and prints the root's public key only. The backups `migrate` takes first carry no seal.
- `mecon-core restore-check <file>` checks a copy without changing it:
  - the sha256 file, when there is one, must match;
  - a scratch copy must pass the full integrity check;
  - its migration state must be one this code accepts.

  It prints a report and exits 1 with the reason when the copy fails.

## File modes

The process sets `umask 077` at its start, before the first connection, so SQLite's main file, `-wal` and `-shm` and
the backup's `.sha256` sidecar are `0600`. `data_dir` is created `0700`; an existing `data_dir` or `backup_dir` is
tightened to `0700`, and a start (`serve`, `migrate`) is refused, with the reason, when one stays accessible to its
group or to others (for example, owned by another user). The image's `/data` is `0700`.
