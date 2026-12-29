# Mutation runs on a pull request

- The mutation jobs run on a pull request only while it carries the `mutation` label. Without it they are skipped (the
  log says "mutation not run (no `mutation` label)") and `gate` stays red with that text, so add the label when the
  branch is ready for review. Adding the label starts the mutation jobs on the current head; a push to a labelled
  pull request runs them on the new head; removing the label stops them on later pushes. Lint, unit tests and build
  run on every push as before. The label (like `full-ci`, which counts as having it) is read by each workflow's
  `scope` job, which writes the output `mutation`; each test job's verdict then carries `mutation=on|off|na`, and the
  gate fails a verdict that says `off`, since a skipped job reports success. Pushes to `main`, nightly runs and manual
  runs do not read the label. Adding or removing any label starts the workflows again on the same head (they
  replace the run in progress).
- Mutation testing runs only the mutants whose edit overlaps a line the pull request changed. A change to a mutation
  script's fixtures, `conftest.py` or configuration, or to `scripts/mutation_select.py`, selects every mutant of the
  script it affects. In core, a changed test helper module (a `.py` file under `core/tests/` that is not a test file or
  `conftest.py`) selects only the mutants that run a test file importing it, directly or through another helper, in the
  same way a changed test file selects the mutants that name it. A pull request with the `full-ci` label runs every mutant (add the label, then re-run the jobs).
- In the Python mutation scripts (core, its jobs set, reader-backend, connector, capture, coverage, processing), a pull
  request whose selection of every mutant comes only from a changed mutation script (the component's script,
  `scripts/mutation_select.py`, a harness helper such as `core/scripts/mutation_cov.py`) runs a sample instead: what the
  rest of the change selects, the entries the change adds or changes, and one in 20 of the others, chosen by a seed from
  the head commit, so a re-run of the same commit runs the same sample. The log and `--count` say "sampled k of n". A
  changed helper, fixture, `conftest.py`, configuration or contract file still selects every mutant. A full run with
  `MUTATION_ROTATE=i/n` runs every n-th mutant from the i-th, so a nightly that moves i each night covers the set in n
  nights; `MUTATION_SAMPLE=off` turns the sample off.
  If nothing is selected, no mutation shards start.
- In the contracts scripts and the Reader's (`contracts/scripts/lib/select-changed.mjs`), a pull request whose
  selection of every mutant comes only from a changed mutation script (a `mutation*` file in `scripts/`, its own file
  outside the mutant list included) runs a sample: what the rest of the change selects, the list entries the change
  touches, and one in 20 of the others, by a seed from the head commit. A changed test, helper, fixture or fixture
  generator still selects every mutant; the selector's own set runs whole on any change under `contracts/scripts/lib`;
  device management keeps its own sample of one in 20. `MUTATION_SAMPLE=off` turns the sample off.
