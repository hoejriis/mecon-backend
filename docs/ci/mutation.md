# Mutation runs on a pull request

**Not in force now:** while the [merge train](train.md) is on, no mutant runs on a pull request, and its labels start none. This is how it works when the train is off.

- The mutation jobs run on a pull request only while it carries the `mutation` label and a review approves its current
  head. Add the label after the approval, not before: until then `gate` is red, which is expected. Lint, unit tests
  and build run on every push without it.
  - Without the label the mutation jobs are skipped and `gate` says "mutation not run (no `mutation` label)". With the
    label but no approval of this head they are skipped too, and `gate` says "label before approval". A label added too
    early must be removed and added again after the approval, since an approval starts no run.
  - A push makes the approval stale, so the `gate` workflow then removes the `mutation` label and says so in a comment.
    It keeps the label if a review already approves the new head.
  - An approval counts when it names the head commit, is not dismissed, and is that reviewer's newest approval or change
    request on that commit. `full-ci` needs the same approval, but a push does not remove it.
  - Each workflow's `scope` job (in core and reader-backend a step of the `test` job, in `CI` of the `reader` job, in contracts of the `validate` job) reads the label and the reviews and writes the outputs `mutation` and
    `mutation_marker`; each test job's verdict then carries `mutation=on|off|early|na`, and the gate fails `off` and
    `early`, since a skipped job reports success. While a newer run of the same workflow on the same head has not
    ended (the label event's run), the gate waits for it instead ("a newer run is queued"); a failed test or a
    failed verdict stays red. When the labels or the reviews cannot be read, the jobs run. Pushes to `main`, nightly
    runs and manual runs read neither.
  - Adding any label starts the workflows again on the same head; removing one starts nothing, and the results at the
    head stay (Issue #472). Adding `mutation` or `full-ci` cancels the run in progress; any other label's run waits for
    it. A push cancels both. A run for an added label is never skipped as a whole: a skipped job reports success on the
    same context, and would cover a failed or waiting `mutation-all`.
- A run that a label started takes over the test verdict an earlier run posted for the same head and component, and runs
  only the mutation jobs (Issue #455): the `scope` job's `inherit` step (core, reader-backend, `CI` and contracts have it in their one test job) writes the output `inherited_tests`, the test
  job skips its test steps, and its verdict reads `tests=N mutation=on inherited`. It does so only when the newest
  verdict of that head is green with tests above 0 and the test job's own status is not red; otherwise the tests run.
  Capture, coverage and processing run their mutants in the test job, which then still sets up its environment.
- The gate counts a mutation aggregate only when it was posted after the component's test verdict. An older one belongs
  to an earlier run, whose mutation jobs may have been skipped.
- Mutation testing runs only the mutants whose edit overlaps a line the pull request changed. A change to a mutation
  script's fixtures, `conftest.py` or configuration selects every mutant of the script it affects. A change to only
  `scripts/mutation_select.py` runs the selector's own tests in `scaffolding` and a sample (below) of capture's mutants,
  and starts no other component's mutants.
  In core, a changed test helper module (a `.py` file under `core/tests/` that is not a test file or
  `conftest.py`) selects only the mutants that run a test file importing it, directly or through another helper, in the
  same way a changed test file selects the mutants that name it. A pull request with the `full-ci` label runs every mutant (add the label, then re-run the jobs).
  The change is read from the merge base with the base branch's tip, so what the base branch gained since the pull
  request left it selects nothing; when no merge base can be read, the diff against the tip is used, which selects more.
- In the Python mutation scripts (core, its jobs set, reader-backend, connector, capture, coverage, processing), a pull
  request whose selection of every mutant comes only from a changed mutation script (the component's script,
  `scripts/mutation_select.py`, a harness helper such as `core/scripts/mutation_cov.py`) runs a sample instead: what the
  rest of the change selects, the entries the change adds or changes, and one in 20 of the others, chosen by a seed from
  the head commit, so a re-run of the same commit runs the same sample. The log and `--count` say "sampled k of n". A
  changed helper, fixture, `conftest.py`, configuration or contract file still selects every mutant. A full run with
  `MUTATION_ROTATE=i/n` runs every n-th mutant from the i-th, so a nightly that moves i each night covers the set in n
  nights; `MUTATION_SAMPLE=off` turns the sample off.
  If nothing is selected, no mutation shards start.
- In core, a pull request runs one `test` job and at most one job per mutant set (Issue #401). The `test` job decides
  the scope, runs lint, the tests and the start-up check, counts the selected mutants and posts the verdict. Then
  `mutation-changed` runs the `mutation.py` mutants and `jobs-mutation-changed` the `mutation-jobs.py` ones, each with
  one install and one control run; a set with nothing selected starts no job. A selection of more than 300 or 200
  mutants, which would not fit in 45 minutes, runs in the shards instead; the same limits apply with `full-ci`, while
  nightly and manual runs always use the shards. The
  verdict names the jobs that follow it (`await=...`), and the gate waits for exactly those.
- In reader-backend, a pull request runs one `test` job and two mutation jobs (Issue #401). The `test` job decides the
  scope, runs lint, the tests, the interop harness and the app test endpoint, checks whether any mutant is selected and
  posts the verdict. Then `mutation-1` and `mutation-2` each run half of the selected mutants, with one install and one control run; with
  nothing selected neither starts. The whole set in one job would pass 45 minutes. `full-ci`, nightly and manual runs
  use the same two jobs. The verdict names the jobs that follow it (`await=...`), and the gate waits for exactly those.
- In `CI` (the Reader), a pull request runs one `reader` job, the image build and at most one set of mutation jobs
  (Issue #401). The `reader` job decides the scope, runs lint, the tests, the build and the end-to-end tests, counts the
  selected mutants and posts the verdict. Up to 60 mutants run in `reader-mutation-changed`, with one install and one
  control run; more, which would not fit in 45 minutes, run in twelve shards that `reader-mutation` judges. A changed
  Reader test selects every mutant, so it means the shards. Nightly and manual runs always use the shards. The gate waits
  for the one job the verdict names.
- In contracts, a pull request runs one `validate` job and, when mutants run, `mutation-changed`, the shards of the
  scripts that run whole, or both, judged by `mutation-all` (Issue #401). The `validate` job decides the scope, runs
  lint, the validators and the unit tests, plans the mutants and posts the verdict. The gate waits for `mutation-all`
  only when the verdict names it. The other components still have separate `scope` jobs.
- In the connector, the four mutation shards `mutation-1` to `mutation-4` gate a labelled pull request the same way (Issue
  #554): the test verdict names them when the run starts them, and each ends by re-evaluating the gate.
- In the contracts scripts and the Reader's (`contracts/scripts/lib/select-changed.mjs`), a pull request whose
  selection of every mutant comes only from a changed mutation script (a `mutation*` file in `scripts/`, its own file
  outside the mutant list included) runs a sample: what the rest of the change selects, the list entries the change
  touches, and one in 20 of the others, by a seed from the head commit. A changed test, helper, fixture or fixture
  generator still selects every mutant; the selector's own set runs whole on any change under `contracts/scripts/lib`;
  device management keeps its own sample of one in 20. `MUTATION_SAMPLE=off` turns the sample off. A merge-train
  candidate differs (see [The merge train](train.md)).
