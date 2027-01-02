# Pull requests: what starts, and in which order

- A contract file counts for the component whose tests read it, and only that. Each component's workflow starts on the
  contract directories its tests read (its `paths:` filter), and its mutation script's `always` list names those
  directories, never the whole `contracts/` tree; `scripts/test_trigger_paths.py` pins the two lists to each other.
  Core goes further: `CONTRACT_READS` in `core/scripts/mutation.py` maps each contract directory to the tests that read
  it, so a changed fixture or profile selects the mutants those tests run (plus the default-run mutants), as a change
  to the test file would. A contract no core test reads plans no core and selects no core mutant.
- Shared CI scaffolding has a workflow of its own, `scaffolding`. That covers the `Makefile`, `ruff.toml` and its lock, the
  mutation selection and guarded-mutation scripts and lists (with the baseline), the main-scope and release helpers and
  core's coverage helper. The workflow runs ruff over every Python component, a dry run of every Makefile target, the
  guarded-mutation check of every mutation script and those scripts' own unit tests, and its verdict gates like a
  component's. A scaffolding change starts that workflow plus one representative component, capture, whose path filter
  also lists these files (of the guarded lists only its own), so its full job runs `make`, ruff, the guarded check and the mutation selection end to end.
  The other component workflows list only their own sources, their contracts and their own workflow file. A change to
  `ruff.toml` alone therefore starts `scaffolding`, `capture` and the gate, not every workflow.
  `scripts/test_trigger_paths.py` pins these lists. A mutation script's `always` list may still name a scaffolding file:
  when that component runs for its own change too, the selection still widens.
- A pull request's Reader unit test step runs only the test files whose imports reach a changed file, plus every test
  that reads files from disk (`reader/scripts/select-tests.ts`); the log says `N of M test files`. It runs them all
  when the packages, a configuration, the test setup or an unknown file changed, when a source was deleted, when no
  test reaches the change, and with the `full-ci` label. Main, the nightly and manual runs always run them all.
- Cheap jobs run first: lint, typecheck, unit tests and build. The mutation shards and end-to-end tests need them
  to be green.
- One run per pull request head. Every workflow's concurrency group is keyed on the pull request ref with
  cancel-in-progress, so a newer push cancels the older run.
- Component workflows start from the forge's own reading of their `paths:` filter, which after a rebase uses a stale
  merge base and so includes everything the base branch gained meanwhile. Each workflow's first job, `scope`, therefore
  re-checks the pull request's own diff against that workflow's paths with the gate's matcher
  (`scripts/ci_gate.py scope`; in core, reader-backend and `CI` it is a step of their one test job). Every other job waits for it and is skipped when the diff is outside the filter; when
  the check cannot decide, or on any event but a pull request, everything runs as before. The image workflows,
  `images.yml` and `core-image.yml`, do the same.
