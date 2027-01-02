# The merge train

- A push to a `train/*` branch is a merge-train candidate: `main` as it was when the batch was built, with the batch's
  pull requests squashed on top. Every component workflow and `gate` run on it, like on a push to `main` that moved
  under its pull request: the full set of tests and builds, and while the nightly-only mutation trial runs, no mutants
  ([Nightly runs](nightly.md)). Each candidate run has its own concurrency group and is never cancelled. It posts the same `gate` and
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
  does not ask for the `mutation` label. With the variable off, pull requests run as [Pull requests](pull-requests.md) and [Mutation runs](mutation.md) say.
- The nightly-only mutation trial, two weeks long: a candidate's scope answers `full=true` and `mutation=false`, so it
  runs the tests and builds and no mutation job starts, and the verdicts carry `mutation=na`. The nightly runs on `main`
  ([Nightly runs](nightly.md)) keep the guarded sets; their results stay advisory. At the end of the trial the faults that reached `main` and
  whether a mutant would have caught each decide the mutants' place.
