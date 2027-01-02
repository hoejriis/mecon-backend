# Continuous integration

How the checks on a pull request and on `main` work. The workflows are in `.github/workflows/`, and [development](DEVELOPMENT.md#continuous-integration) has one line on each.

**The mode now:** a pull request runs lint, unit tests and the build. The merge train then tests a candidate (`train/*`), which is `main` with the batch on top, with the full set of tests, and only a green candidate reaches `main`. During the nightly-only mutation trial, to the middle of January 2027, no mutant runs on a pull request or a candidate. What [mutation runs on a pull request](ci/mutation.md) says about labels applies only while the merge train is off.

Each topic has its own document, so two changes on different topics do not touch the same file.

| Document | What it says |
|---|---|
| [The required check: `gate`](ci/gate.md) | What `gate` reads, when it is green, red or pending, and what a retarget does |
| [Pull requests: what starts, and in which order](ci/pull-requests.md) | Which workflows a change starts, the shared scaffolding, job order and cancelling |
| [Mutation runs on a pull request](ci/mutation.md) | The `mutation` and `full-ci` labels, which mutants run and in which jobs |
| [Pushes to main](ci/main.md) | When a push runs the full set and when the gate subset |
| [The merge train](ci/train.md) | What a candidate runs, and what `MERGE_TRAIN` changes for a pull request |
| [Nightly runs](ci/nightly.md) | What the scheduled runs cover, the guarded lists and the red-run Issue |
| [Releases](ci/releases.md) | When a tag is made and how it is published |

## Other workflows

- `coverage.yml` is the `coverage` component's workflow (its [verdict gates](ci/gate.md)). Like the other component workflows it has a nightly schedule for the guarded mutants.
- `core-image.yml` and `images.yml` build the container images (the core's, and capture, processing, the public map feed, the app test endpoint and the facade) with kaniko, check each tarball with `scripts/image_tar_check.py` and, on a push, publish exactly that tarball with `scripts/push_image.py`, which gives crane the registry credential in its environment and writes it to no file. They are advisory: neither posts a verdict. Pull requests build and check but never push, and hold no registry credential.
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
python3 -m unittest scripts/test_push_image.py
python3 scripts/check_doc_links.py --anchors
```

The contract tests (Node 22):

```
cd contracts && npm ci --ignore-scripts && npm test
```

Full test suites and mutation runs belong to CI.
