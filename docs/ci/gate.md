# The required check: `gate`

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
