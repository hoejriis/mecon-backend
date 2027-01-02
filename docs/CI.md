# Continuous integration

How the checks on a pull request and on `main` work. The workflows are in `.github/workflows/`.

## The required check: `gate`

`gate` is the one commit status a pull request must have green to merge. It is posted by
`.github/workflows/gate.yml`, which runs on every pull request and on every push to `main`.

- `gate/plan` is a status the first job posts. It lists which components the change touched. The plan reads the same
  `paths:` filter that each component workflow has in its own file (`scripts/ci_gate.py`), so the two cannot drift.
- The components are the path-filtered workflows: `CI` (the Reader), `reader-backend`, `core`, `connector`,
  `contracts`, `capture`, `coverage` and `processing`.
- A change that touches only `docs/` or `.md` files outside `contracts/` matches no component, so none of them
  starts. (The `contracts` filter has no Markdown exclusion, so a README under `contracts/` selects it.) `gate` is then
  posted as success at once. This file is such a change.
- Otherwise `gate` starts pending. Each component's test job ends by posting a `verdict/<component>` status, and the
  mutation aggregate jobs, or the mutation jobs themselves, re-evaluate too. The last job to finish sets the final state.
- A changed component passes only when its verdict is success with more than zero tests. For `CI` (the Reader),
  `reader-backend`, `core`, `connector` and `contracts`, its mutation jobs or their aggregate must also finish green; `capture`,
  `coverage` and `processing` gate on the verdict alone. A failed verdict, zero tests, an unreadable path filter, or a changed file that belongs to a
  component missing from the plan is red. A changed component whose tests never run leaves `gate` pending, which
  blocks the merge.
- A cancelled job is no verdict: `gate` waits, and says which test job to run again when no newer run is queued. An
  earlier green verdict of the same head does not count then. A job stopped at its time limit looks the same to the gate.
- A verdict job that is run again holds `gate` pending until the new run ends; its earlier verdict no longer counts.
  The plan travels in a status description of at most 140 characters (74 are used today); a plan that would not fit
  fails the gate from the plan job instead of dropping a component.
- Advisory jobs never gate: image builds, the mutation jobs of `capture`, `coverage` and `processing`,
  connector VM jobs, nightly and manual sets, release.
- A pull request from a fork cannot post statuses, so its `gate` stays pending.
- On a pull request the plan diffs the head against its base branch's tip as the forge reports it when the plan job
  runs, not the base in the event. Retargeting a pull request (for example a stacked one moved to `main` once its
  base merged) keeps its head and its statuses, so `gate` runs again on that `edited` event and plans against the new
  base. A title or body edit also sends `edited`; it runs nothing and cannot cancel a gate run. If the new plan adds a
  component, `gate` stays pending until that component runs on the head: push or rebase. When the base cannot be read,
  every component counts as changed.

## Pull requests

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
  - Each workflow's `scope` job (in core and reader-backend a step of the `test` job, in `CI` of the `reader` job) reads the label and the reviews and writes the outputs `mutation` and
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
  only the mutation jobs (Issue #455): the `scope` job's `inherit` step (core, reader-backend and `CI` have it in their one test job) writes the output `inherited_tests`, the test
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
  for the one job the verdict names. The other components still have separate `scope` jobs, and contracts a `plan` job.
- In the connector, the four mutation shards `mutation-1` to `mutation-4` gate a labelled pull request the same way (Issue
  #554): the test verdict names them when the run starts them, and each ends by re-evaluating the gate.
- A contract file counts for the component whose tests read it, and only that. Each component's workflow starts on the
  contract directories its tests read (its `paths:` filter), and its mutation script's `always` list names those
  directories, never the whole `contracts/` tree; `scripts/test_trigger_paths.py` pins the two lists to each other.
  Core goes further: `CONTRACT_READS` in `core/scripts/mutation.py` maps each contract directory to the tests that read
  it, so a changed fixture or profile selects the mutants those tests run (plus the default-run mutants), as a change
  to the test file would. A contract no core test reads plans no core and selects no core mutant.
- In the contracts scripts and the Reader's (`contracts/scripts/lib/select-changed.mjs`), a pull request whose
  selection of every mutant comes only from a changed mutation script (a `mutation*` file in `scripts/`, its own file
  outside the mutant list included) runs a sample: what the rest of the change selects, the list entries the change
  touches, and one in 20 of the others, by a seed from the head commit. A changed test, helper, fixture or fixture
  generator still selects every mutant; the selector's own set runs whole on any change under `contracts/scripts/lib`;
  device management keeps its own sample of one in 20. `MUTATION_SAMPLE=off` turns the sample off. A merge-train
  candidate differs (see [The merge train](#the-merge-train)).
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

## Pushes to main

- A run on `main` is never cancelled while it runs, and each push to `main` gets its own `gate` run. The
  `concurrency:` block of each workflow says how its runs are grouped.
- `scripts/ci_main_scope.py` decides whether a push needs the full set. The gate subset (lint, unit tests, build) runs
  alone only when all of this holds:
  - the commit has one parent and its title ends in `(#N)` (a squash merge);
  - the forge reports pull request N as merged, with this commit as its merge commit and the commit's parent as its
    merge base, so `main` did not move under the pull request;
  - the pull request's head commit has exactly the same tree as the pushed commit;
  - the statuses of that head commit for the workflow are all success or skipped (when the workflow posted none
    there, the head commit's combined state must be success).
- Anything else, including any missing field or error, runs the full set: the heavy jobs (end-to-end, image builds)
  as well.
- A push to `main` never runs mutants: not the separate mutation jobs (the shards of `CI`, `core`, `reader-backend`,
  `contracts` and `connector`, and their selection jobs), and not the mutation steps that capture, coverage and
  processing run inside their test job, not even when `main` moved under the pull request. The nightly runs the guarded
  sets, so the mutation aggregates pass with their shards skipped.
- Each set of mutation shards, and each job that runs a whole set, has no `if` of its own and needs one small go job
  (its name ends in `-go`) that carries the condition. The forge hands every job with an `if` to a
  runner just to evaluate it, but it skips a job with no `if` on the server as soon as a job it needs is skipped. So a
  push to `main` or an unlabelled pull request skips one go job, and every shard with it, without queueing the shards
  for runners. In core, reader-backend and `CI` the go jobs ask the test job's plan instead. The shards never need `scope`, which a manual run skips and which would skip the shards there;
  the connector's go job forwards the two `scope` outputs its shard steps read.
- The go jobs and the mutation aggregates (`mutation-all` in core and contracts, `reader-mutation`) run on the `short`
  runners, as the `scope` jobs do, so they do not wait in the shards' queue (Issue #479). `short` has little room: a job
  there takes seconds, and `scripts/test_ci_gate.py` (`ShortRunners`) lists every one by name.
  `mutation-report` works in nightly and manual runs only, on a long runner; in every other run it waits for a `short`
  runner to be skipped.

## The merge train

- A push to a `train/*` branch is a merge-train candidate: `main` as it was when the batch was built, with the batch's
  pull requests squashed on top. Every component workflow and `gate` run on it, like on a push to `main` that moved
  under its pull request: the full set of tests and builds, and while the nightly-only mutation trial runs, no mutants
  (below). Each candidate run has its own concurrency group and is never cancelled. It posts the same `gate` and
  `verdict/<component>` contexts as any run, which is how the train reads the batch's verdict.
- The candidate diffs against the `main` commit it was built on: the last `Train-Base: <sha>` line of its head commit's
  message, which the train appends, taken only if that commit is on `main` and under the candidate; else its merge base
  with `main` (`scripts/ci_push_base.py`). With neither, every mutant runs.
- In the contracts scripts and the Reader's, a candidate never runs a whole set for a changed `always` file. A
  selection of every mutant runs a capped sample, whatever caused it, a changed test, helper or fixture included: the
  mutants on changed lines, the list entries the batch touches, and one in 20 of the others. In `contracts` the plan job
  leaves those scripts to the changed-lines job; only the selector's own set (a change under `contracts/scripts/lib`)
  and an unreadable `always` list run sharded. Device management keeps its own sample of one in 20, and the Python
  scripts have no candidate rule. The nightly and manual runs cover the rest.
- While the repository variable `MERGE_TRAIN` is `on`, a pull request runs only the gate subset (lint, unit tests,
  build): its scope job answers `full=false` and `mutation=false`, and its verdicts carry `mutation=na`, so the gate
  does not ask for the `mutation` label. With the variable off, pull requests run as described above.
- The nightly-only mutation trial, two weeks long: a candidate's scope answers `full=true` and `mutation=false`, so it
  runs the tests and builds and no mutation job starts, and the verdicts carry `mutation=na`. The nightly runs on `main`
  (below) keep the guarded sets; their results stay advisory. At the end of the trial the faults that reached `main` and
  whether a mutant would have caught each decide the mutants' place.

## Nightly runs

- The mutation workflows (`CI`, `core`, `connector`, `contracts`, `reader-backend`, `capture`, `coverage`,
  `processing`) have a schedule.
- **The sets take turns, because together they need more hours than one night has** (an owner decision, Issue
  #384). `core` starts on the odd days of the month, every other set on the even ones, all between 22:05 and 23:50 UTC.
  After a 31st `core` runs two nights in a row, since the 1st is odd too, and the others wait one night more.
- A nightly run executes the guarded mutants and a seventh of the others. The guarded mutants are listed in
  `.github/ci/guarded-mutation/<script>.yml`, one file per mutation script: security and authentication, authority, destructive or irreversible logic, and
  regression tests of fixed bugs; they run on every night of their set. Every other mutant of the Python and Reader scripts (the
  `unsure` and `not_guarded` groups and the unclassified ones) runs on one of its set's nights in seven, so about every two weeks:
  `guarded_mutation.py ids <script> --rotate 7` adds every seventh of them, and the slice is the night's number modulo seven, counted
  from 12:00 UTC so every job of one nightly takes the same slice. The job log names the slice ("nightly rotation
  i/7 of <script>: k of the n mutants outside the guarded list ..."). A pull request that samples a script-only change
  leaves the rest to this rotation. For the contracts, whole guarded scripts run, and device management runs one
  seventh of its set by the day.
- Nightly mutation results are advisory: the jobs do not fail the workflow, and `gate` does not read them.
- Core's 24 shards share one control run (Issue #127): the job `mutation-map` runs the unmutated suite once and keeps which
  tests reach which line, and each shard reads that map. Before, every shard did the same 18 to 30 minutes itself. A shard
  refuses a map of another tree. When the control run is red or not done in 40 minutes, `mutation-map` is red, no shard
  starts, and that nightly run is red too.
- Scheduled and manual runs put their mutation shards on the runners labelled `nightly` (two of the shared pool's runners),
  so advisory work holds at most two slots. A newer scheduled run of a workflow cancels an older one that is still
  waiting or running.
- A nightly on the commit that the same workflow's last finished nightly (green or red) already tested skips every
  job and ends within minutes: its `scope` job or step runs `scripts/schedule_moved.py`, which reads the workflow's scheduled
  runs from the forge API and answers `run=false`. A cancelled or skipped nightly tested nothing and does not count, nor
  does a failed one whose tests or shared control run were red, since it judged no mutant for them (Issue #627); a
  different commit, no finished nightly, or any error runs the set in full.
- A manual run (`workflow_dispatch`) runs every mutant. It is advisory: it posts neither a verdict nor `gate`, on `main`
  or on a pull request's branch, so it can turn the gate neither green nor red (Issue #419).
- Every mutant must be classified in its script's file there (guarded, unsure or not_guarded), or be in
  `.github/ci/guarded-mutation-baseline.txt`. A new mutant is classified in the pull request that adds it, or
  the component workflow's guarded-mutation check step fails. Check before you push:

  ```
  python3 scripts/guarded_mutation.py check
  ```

  It must report 0 problems. `python3 scripts/guarded_mutation.py summary` shows the counts per script.
- A red scheduled or manual run files an Issue and blocks nothing. Each mutant step runs through
  `scripts/mutation_outcome.py`, which records how it ended (a survivor or inconclusive mutant, a failed or timed-out
  control run, or another failure); on `schedule` and `workflow_dispatch` events the shards upload those outcomes, and the
  workflow's last job, `mutation-report`, runs `scripts/ci_nightly_report.py`: it reads the run's job list and the
  outcomes and, when anything is red, files one Issue titled `Mutation set red: <workflow>` (labelled `P2` and `bug`, when the repo has those labels) or
  comments on the open one with that title, naming the run and each red job's cause: a mutant, or load (a control, baseline or whole job that ran
  out of time; a job stopped at its time limit shows as cancelled). The job scan is bounded by the run's own creation
  time, and a failed download of the recorded outcomes is itself reported as a red row (with the shards advisory, an
  empty outcomes directory would otherwise read as green). A green run posts nothing. `gate` never reads these runs.

## Releases

`.github/workflows/auto-tag.yml` runs every 30 minutes (and on demand) and calls `scripts/release_next.py tag`. It
creates a tag only when all of these hold:

- the newest `gate` status of `main`'s head is success;
- there are commits since the last tag;
- the last tag is at least two hours old.

The version is the last tag with its third number raised by one. A commit trailer `Release-As: X.Y.Z` with the last
tag's X.Y and a higher third number sets it instead. The annotated tag `vX.Y.Z` is pushed with a release deploy key,
because a push made with a workflow's own token starts no workflow on this forge. With no key configured the job only
reports its decision. `.github/workflows/release.yml` publishes on the tag.

## Other workflows

- `coverage.yml` is the `coverage` component's workflow (its verdict gates, see above). Like the other component workflows it has a nightly schedule for the guarded mutants.
- `core-image.yml` and `images.yml` build the container images (the core's, and capture, processing, the public map feed, the app test endpoint and the facade) with kaniko, check each tarball with `scripts/image_tar_check.py` and, on a push, publish exactly that tarball. They are advisory: neither posts a verdict. Pull requests build and check but never push, and hold no registry credential.
- `scripts/smoke.sh`, the post-deploy probe ([development](DEVELOPMENT.md)), also runs in CI. The `CI` workflow serves the built Reader locally and runs it with `--commit` set to the commit under test, so the build's `/version.json` must name that commit. `scripts/reader_backend_process_check.sh`, in `reader-backend.yml`'s test job, runs it with `--no-reader` against the public map feed process (expected off) and the facade process (degraded health allowed), without a Docker daemon. It and the core's and coverage's process checks also run it with `--commit`: it must pass on the commit the process was given and fail on another.
- `dependency-audit.yml` runs weekly (and on demand) and audits the locked Python and npm dependencies; a finding files or updates one Issue on the forge. It blocks nothing.
- `gate.yml` also runs the documentation link check (`python3 -m unittest scripts/test_check_doc_links.py`, then `python3 scripts/check_doc_links.py --anchors`) on every run.

## Running the targeted tests locally

From the repository root, the checks for the scripts in `scripts/`:

```
python3 scripts/guarded_mutation.py check
python3 -m unittest scripts/test_guarded_mutation.py
python3 -m unittest scripts/test_ci_main_scope.py
python3 -m unittest scripts/test_schedule_moved.py
python3 -m unittest scripts/test_ci_push_base.py
python3 -m unittest scripts/test_mutation_select.py
python3 -m unittest scripts/test_release_next.py
python3 -m unittest scripts/test_ci_gate.py
python3 -m unittest scripts/test_check_doc_links.py
python3 -m unittest scripts/test_image_tar_check.py
python3 scripts/check_doc_links.py --anchors
```

The contract tests (Node 22):

```
cd contracts && npm ci --ignore-scripts && npm test
```

Full test suites and mutation runs belong to CI.
