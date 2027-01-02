# The guarded mutants: what the nightly mutation runs cover

One file per mutation script, `<script>.yml`, so a change to one script's list does not touch the others (Issue #403).
They replace the single `.github/ci/guarded-mutation.yml`.

**Rule (owner):** mutation testing runs only where the testing rules require it. On pull requests that is the changed
lines. A nightly run covers a full set only for guarded code: security and authentication, authority, destructive or
irreversible logic (deletion, retention, backups, irreversible device operations, signatures), and the regression tests of
fixed bugs. The other mutants take turns, one night in seven (`docs/CI.md`, "Nightly runs"). Nightly results are advisory;
a manual run (`workflow_dispatch`) runs every mutant.

## The form of a file

Each entry of an `mjs` script's `MUTANTS` list starts with `  { id: '…',`, in either kind of quotes. `check` fails on one that
does not, so no mutant is left out unread.

`version: 1`, then `component`, `path` (the mutation script), `kind` (`python` or `mjs`), and:

- `guarded`: groups every nightly run executes. Each group has a name (`group`), `ids` and a one-line `reason` that starts
  with its category: security, auth, authority, destructive or irreversible, or regression of Issue #N. Code that is none
  of these (views, ordering, logging, message text, config defaults, bookkeeping) is not guarded.
- `unsure`: groups that might belong in `guarded`; they run in the rotation only, until someone moves them up. Each has the
  reason it is unsure.
- `not_guarded`: groups read and judged not to be about the rules above (optional, same form).

Every mutant must be classified: `check` fails when a mutant is in none of the three, unless it is in
`.github/ci/guarded-mutation-baseline.txt` (the mutants that existed when the baseline was generated, not yet classified;
`guarded_mutation.py baseline` rewrites it). A new mutant is classified in the pull request that adds it. `check` also fails
when a mutant is in two of the three.

`ids` tokens are an exact id (`at15`), an inclusive range inside one prefix (`a1-a6`; only ids made of the prefix and
digits match, so `c6b` needs its own token), or a prefix family (`cs*`, every id that is the prefix and digits). A token
that matches no mutant, or a range whose endpoints are not both mutants, fails `check`, so a renamed or removed mutant
cannot leave a stale entry. `python3 scripts/guarded_mutation.py ids <script>` prints the guarded ids for the nightly step.

Use flow lists and double-quoted strings only, so `scripts/guarded_mutation.py` can read the files with the standard library.

## What has no file here

The contracts scripts (`contracts/scripts/mutation-*.mjs`) take no list of ids (several filter by `MUTATION_ONLY` with their
own token rules), so the nightly run executes whole scripts, and only the guarded ones. Pull requests and pushes run the
changed-lines job as before; a manual run and a pull request labelled `full-ci` run every script. The guarded scripts carry
`nightly: true` in the matrix of `.github/workflows/contracts.yml`, and on a schedule the other entries skip their steps:

- Guarded (nightly): access-tokens (auth), identity-custody (custody), admin-api (authority), settings-scopes (authority),
  federation (authority and signatures), device-management (authorization rules, ten shards), join-recovery (recovery and
  authority), endpoint-discovery (signature and trust), cross-peer-sends (irreversible sends), device-dispatch (irreversible
  device operations), reader-native (coverage credentials), reader-offers (device assignment authority), public-map
  (irreversible publication of positions).
- Not nightly: broker, fleet-receivers, coverage-ingestion, reader-chat-send, reader-writes,
  reader-push, reader-cases, select-changed (transport, plumbing and API shape; the Backend enforces authority again).

The connector's nightly run covers `connector` and `connector-hold`; `connector-deploy` runs in the install-test job.
