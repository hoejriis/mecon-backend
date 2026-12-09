# mecon-core

The public Backend core: a Starlette and uvicorn process (Python 3.11 or later) with its storage, migrations,
integrity checks, backup, config and internal health routes, and the `identity` module: invitation-only accounts,
magic-link sign-in, sessions and their revocation. It has no messaging, device, observation or federation behaviour
yet. Of the reader-core contract it serves the login and logout operations only.

**Status.** Implemented and tested in this repository's CI. It has not run in any deployment.

## Modules

The core is one process with six modules, each a subpackage of `mecon_core`:
`messaging`, `identity`, `devices`, `observations`, `federation` and `operations`.

- Each module has one public interface, `mecon_core.<module>.api`, and its own migration steps in
  `mecon_core.<module>.migrations`.
- A module may import anything of its own, but of another module only its `api`. The framework (everything outside
  the modules) is held to the same rule. `tests/test_boundary.py` reads every import in the source and fails the build
  on a violation; it also checks that the check itself catches each kind of violation.
- `operations` holds the instance record. Its `instance_id` (`ins_` and 32 hex digits) is created at the first start
  and kept across restarts.
- `identity` holds accounts, login requests, sessions, the revocation feed and its own key (see
  [Identity](#identity)).
- The other four modules are empty skeletons with no migration steps.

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
- A secret is named only by the path of a file holding it, in a key ending in `_file`, never by value. A test checks
  that no config key could take a secret's value.
- The optional `[identity]` table turns sign-in on (see [Identity](#identity)). Without it the core serves no identity
  route.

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

## Identity

Accounts exist only by invitation. A person signs in with a single-use link mailed to the account's address; the
Reader then holds a session cookie whose value the core keeps only as a hash. The facade in `reader-backend/` reaches
the core over two internal contracts, both behind the service token:

- [`session-lookup/v1`](../contracts/session-lookup/v1/openapi.yaml): `POST /lookup` resolves a session credential to
  its caller, and `GET /revocations` is the server-sent event feed of ended sessions.
- [`reader-core/v1`](../contracts/reader-core/v1/openapi.yaml): `POST /reader/login/start`, `/reader/login/poll`,
  `/reader/login/approve` (draft) and `/reader/logout`.

Like the health routes, these are internal: publish them on the private network only, never through the Proxy.

### Config

```toml
[identity]
origins = ["https://reader.example.org"]          # the Reader origins allowed to start, confirm and write
public_base_url = "https://reader.example.org/api/reader/v1"   # links are <this>/login/link?token=...
token_file = "/run/secrets/core-service-token"   # the service token the facade sends; 32 bytes or more

[identity.smtp]                                   # optional: without it no mail is sent
host = "smtp.example.org"
port = 587
sender = "MECON <signin@example.org>"
username = "signin"                               # optional
password_file = "/run/secrets/smtp-password"     # optional; read at each send
tls = "starttls"                                  # starttls (default), implicit, or none (loopback relay only)
```

- An origin and the base URL must be `https`; plain `http` is allowed only on a loopback host, for local tests.
- The service token file and the SMTP password file must not be writable by group or others. The token file is read
  once at start; the start is refused when it is missing, shorter than 32 bytes or too open.

### Sign-in

- **Start.** `startLogin` records a request for every well-formed address and answers the same 202 whether or not an
  account exists, so the answer says nothing about which addresses have accounts. Only an active account's request
  gets a link, mailed when SMTP is configured. The request id carries its start time, so an unknown id reads
  `pending` until it would have expired, like a real one.
- **Link.** A link holds a 256-bit approve token; the core stores only its sha256. It is single use and lives 15
  minutes (an invitation 7 days). Opening the link shows a page that approves nothing; the page's form posts the
  token, and the facade sends it to `approveLogin`. A login link approves the waiting Reader's request and signs in no
  one else; an invitation, bootstrap or recovery link signs the confirming browser in. An unknown, used or expired
  token, or one whose account cannot sign in, gets one answer: 404 `not_found`.
- **Poll.** The Reader's poll gets the new session's credential exactly once (`approved`), then `delivered`.
- **Origin rule.** Start, confirmation and every write lookup need the request's `Origin` (one trailing `/` ignored)
  on `origins`, or `Sec-Fetch-Site: same-origin`.

### Sessions and revocation

- A session credential is 256 random bits, stored as its sha256, and lives 30 days.
- The CSRF token of a session is an HMAC-SHA256 of the session id under the module's own key, kept in the database.
  It is derived on each lookup and never stored. A write lookup needs it, compared in constant time.
- The lookup judges the session first (unknown, ended, account no longer active, expired), then a write's Origin,
  then its CSRF token, and answers the caller's fields. Every capability reads `unavailable`: the core serves no
  device, messaging or event route yet.
- Logout, disabling an account and recovery end sessions; the sweep (every 60 s) ends expired ones. Each ended session
  becomes a row on the revocation feed. The feed starts with `subscribed`, sends each later row, and a heartbeat every
  15 s. Rows are pruned after 7 days, but the newest is always kept, so the feed's sequence never goes back.
- The service token is compared in constant time; a missing or wrong one is 401 on every identity route.

### Limits

In-memory, fixed-window, at most 10,000 keys each (the least recently used key goes first). Over a limit the answer
is 429 `rate_limited` with `retry_after_s`.

| What | Key | Limit |
|---|---|---|
| Login starts | client address | 10 per 10 minutes |
| Login polls | client address | 120 per minute |
| Link confirmations | client address | 30 per 10 minutes |
| Login mails | account | 5 per hour (over it the start still answers 202 and no mail is sent) |

Mails go through a bounded queue on their own thread; a full queue drops the mail and counts it. A mail never holds
up an answer.

### Operator commands

```sh
mecon-core [--config PATH] bootstrap-admin ADDRESS [--name NAME]   # the first Instance Admin; prints its link
mecon-core [--config PATH] invite ADDRESS [--admin] [--name NAME]    # mails the invitation, or prints its link
mecon-core [--config PATH] recover ACCOUNT --address ADDRESS         # ends its sessions, new address, new link
mecon-core [--config PATH] disable ACCOUNT                           # ends its sessions; it cannot sign in
```

- `bootstrap-admin` is refused once any account exists, and always prints its link.
- `invite` and `recover` mail the link when SMTP is configured, else print it.
- `ACCOUNT` is an account id or its current address. `recover` and `disable` also void the account's pending links.
- A command runs on its own connection beside a serving process. When the database is behind the code's head it
  migrates first if no process holds the data directory, else it is refused.
- A printed link goes to stdout and nothing else does; messages go to stderr. These are the only places a link
  token is ever printed: no log line, answer or error carries a credential, a CSRF token or a link token.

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
```

Exit status: 0 done, 1 refused or failed (the reason is on stderr), 2 usage. Versions are per module, so `--to` needs
`--module`, and `down` always names its module. A SIGTERM stops the service cleanly: the writers finish their queued
jobs and the files are closed. Open revocation feeds are closed after at most 5 s.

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
- `tests/test_identity_acceptance.py` runs the real process with `[identity]` and the operator commands:
  - a new instance without SMTP: the printed bootstrap link signs the first admin in, once, and a second bootstrap
    is refused; an invitation's printed link activates the account and signs it in, once; a magic-link start
    answers 202 and stays `pending`, since no mail can be sent;
  - logout and `disable` end sessions, which are refused at once and reported on a revocation feed open beside them;
    a repeated logout announces nothing;
  - recovery: the old sessions are refused, an earlier recovery link stops working, and the new link signs in.
- `tests/test_identity_login.py`, `test_identity_lookup.py` and `test_identity_cli.py` cover the rest of the module
  in process: every Denied reason, the CSRF and Origin rules, the limits, the mailer and the config.
- `tests/interop_driver.py` drives this core for the facade's interop harness: the facade's `tests/test_core_interop.py`
  runs the Reader API session cases through the facade against it over HTTP.
- The mutation check breaks these rules one at a time:
  - the migration guard (a changed step, a newer database);
  - the integrity refusal at start;
  - the full writer queue's 503;
  - the `/healthz` probe cap, the umask, and the directory tightening and refusal.
  - identity: an ended, revoked, unknown or disabled session accepted; the CSRF and Origin checks; single use of
    links and of the approved session; link expiry; a login link that signs its confirmer in; the bootstrap guard;
    the same answer for an unknown address; each rate limit and the bound on its table; credentials and tokens
    stored in clear; and the service token check (plain comparison, skipped, or any header).

CI (`.github/workflows/core.yml`) runs both commands. It then builds the image and checks that the image:

- runs unprivileged and refuses to start without a config;
- starts on a fresh volume with a read-only root, with `/data` at `0700`;
- keeps its instance id across a restart;
- passes `check`, `backup` and `restore-check` inside the container.
