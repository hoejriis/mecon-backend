# Pushes to main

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
- A push to `main` never runs the separate mutation jobs (the shards of `CI`, `core`, `reader-backend`, `contracts`
  and `connector`, and their selection jobs), not even when `main` moved under the pull request. The pull request
  ran the mutants on its changed lines and the nightly runs the guarded sets, so the mutation aggregates pass with
  their shards skipped. Capture, coverage and processing run their mutation checks inside their test job, which is
  unchanged.
