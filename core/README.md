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
  `revoked`), expired), then a write's Origin, then its CSRF token, and answers the caller's fields. Every capability
  reads `unavailable`: the core serves no device, messaging, send, event or observation route yet.
- Logout, recovery and every change of an account's Instance Admin flag or state end sessions: a trigger on the
  accounts table ends every live session of an account whose flag or state changes, whatever made the change. The
  sweep (every 60 s) ends expired ones. Each ended session, expired ones included, becomes a row on the revocation
  feed. The feed starts with `subscribed`, sends each later row, and a heartbeat every 15 s. Feed rows are pruned
  after 7 days (the newest is always kept, so the feed's sequence never goes back), ended sessions after 30 days and
  login requests a day after they expired.
- The service token is compared in constant time; a missing or wrong one is 401 on every identity route.

### Accounts

- An account is `invited`, `active` or `disabled`. Disabling records `disabled_at` and `delete_after` (30 days on).
  Deleting the account's data on that date and unassigning its devices belong to the device work, which is not built
  yet: nothing is deleted or unassigned today.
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
- `disable` ends every session and voids every link of the account at once.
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
- `tests/interop_driver.py` drives this core for the facade's interop harness: the facade's `tests/test_core_interop.py`
  runs the Reader API session cases through the facade against it over HTTP.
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
  - and the service token check (plain comparison, skipped, or any header).

CI (`.github/workflows/core.yml`) runs both commands. It then builds the image and checks that the image:

- runs unprivileged and refuses to start without a config;
- starts on a fresh volume with a read-only root, with `/data` at `0700`;
- keeps its instance id across a restart;
- passes `check`, `backup` and `restore-check` inside the container.
