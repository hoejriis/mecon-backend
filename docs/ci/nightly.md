# Nightly runs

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
