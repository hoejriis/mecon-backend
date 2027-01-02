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
- A push to `main` never runs mutants: not the separate mutation jobs (the shards of `CI`, `core`, `reader-backend`,
  `contracts` and `connector`, and their selection jobs), and not the mutation steps that capture, coverage and
  processing run inside their test job, not even when `main` moved under the pull request. The nightly runs the guarded
  sets, so the mutation aggregates pass with their shards skipped.
- Each set of mutation shards, and each job that runs a whole set, has no `if` of its own and needs one small go job
  (its name ends in `-go`) that carries the condition. The forge hands every job with an `if` to a
  runner just to evaluate it, but it skips a job with no `if` on the server as soon as a job it needs is skipped. So a
  push to `main` or an unlabelled pull request skips one go job, and every shard with it, without queueing the shards
  for runners. In core, reader-backend, `CI` and contracts the go jobs ask the test job's plan instead. The shards never need `scope`, which a manual run skips and which would skip the shards there;
  the connector's go job forwards the two `scope` outputs its shard steps read.
- The go jobs and the mutation aggregates (`mutation-all` in core and contracts, `reader-mutation`) run on the `short`
  runners, as the `scope` jobs do, so they do not wait in the shards' queue (Issue #479). `short` has little room: a job
  there takes seconds, and `scripts/test_ci_gate.py` (`ShortRunners`) lists every one by name.
  `mutation-report` works in nightly and manual runs only, on a long runner; in every other run it waits for a `short`
  runner to be skipped.
