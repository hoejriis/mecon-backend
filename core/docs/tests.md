# Tests

```sh
pip install --require-hashes --no-deps -r requirements-dev.lock
python -m pytest -q          # unit tests, migrations, backup, the module boundary, the real process
python scripts/mutation.py   # every mutant must make a test fail
MUTATION_TESTS="tests/test_tokens.py tests/test_access.py" python scripts/mutation.py at1 at2   # a targeted run
python scripts/mutation-jobs.py   # the jobs module's mutants, against its own tests
MUTATION_SHARD=2/4 python scripts/mutation-jobs.py   # one of CI's four jobs-mutation shards: every 4th selected mutant from the 2nd
python scripts/mutation.py --all-tests c1   # every mutant runs the whole selection (default: only the tests that reach its lines; MUTATION_ALL_TESTS=1 too)
MUTATION_TESTS=tests/test_coverage_sources.py python scripts/mutation.py cs1 cs2 cs3   # the coverage sources' mutants cs1 to cs16
MUTATION_TESTS=tests/test_jobs_signer.py python scripts/mutation.py sg1 sg2 sg3   # the signer's mutants sg1 to sg25
python scripts/mutation.py da1 da2 da3   # the Deployment authority's mutants da1 to da22, against their own tests
python scripts/mutation.py bi1 bi2 bi3   # the Backend import's mutants bi1 to bi31, against tests/test_backend_import.py
python scripts/mutation.py ic1 ic2 ic3   # identity custody: the copy at rest and the KEK (ic1 to ic20); the export (ie1 to ie41); the import of sealed identity secrets (im1 to im18)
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
  [Isolation and the route walker](access.md#isolation-and-the-route-walker)); the walker's self-tests show it fails on a route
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
  (A to I) step by step against the job store on a SQLite file, comparing each step's response, deliveries, ignored
  count and every job's view exactly and checking each against its schema; a restart closes and reopens the store
  and must leave the persisted state unchanged. Every document of fixture K must fail its schema, and its create
  requests must be refused by the store. Beyond the fixtures it covers expiry (no fixture reaches `expired`), the
  lease across a restart, the re-delivery cadence and stored bytes, the abandon deadline counted from signing, and
  the schema's triggers. `scripts/mutation-jobs.py` breaks the send-safety, `unknown`, late-answer, lease, cancel,
  authority, idempotency and expiry rules and the triggers one at a time; every mutant must make a test fail.
- `tests/interop_driver.py` drives this core for the facade's tests: it seeds a case's world (accounts, an Instance
  Admin, fleets with their owners and members, devices and their assignments) and maps the runner actions. The
  facade's `tests/test_core_interop.py` runs the Reader API session cases through the facade against it over HTTP,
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
