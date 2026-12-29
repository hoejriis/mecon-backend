# Continuous integration

How the checks on a pull request and on `main` work. The workflows are in `.github/workflows/`.

Each topic has its own document, so two changes on different topics do not touch the same file.

| Document | What it says |
|---|---|
| [The required check: `gate`](ci/gate.md) | What `gate` reads, when it is green, red or pending, and what a retarget does |
| [Pull requests: what starts, and in which order](ci/pull-requests.md) | Which workflows a change starts, the shared scaffolding, job order and cancelling |
| [Mutation runs on a pull request](ci/mutation.md) | The `mutation` and `full-ci` labels, which mutants run and in which jobs |
| [Pushes to main](ci/main.md) | When a push runs the full set and when the gate subset |
| [Nightly runs](ci/nightly.md) | What the scheduled runs cover, the guarded lists and the red-run Issue |
| [Releases](ci/releases.md) | When a tag is made and how it is published |

## Other workflows

- `coverage.yml` is the `coverage` component's workflow (its [verdict gates](ci/gate.md)). Like the other component workflows it has a nightly schedule for the guarded mutants.
- `core-image.yml` and `images.yml` build the container images (the core's, and capture, processing, the public map feed, the app test endpoint and the facade) with kaniko, check each tarball with `scripts/image_tar_check.py` and, on a push, publish exactly that tarball. They are advisory: neither posts a verdict. Pull requests build and check but never push, and hold no registry credential.
- `scripts/smoke.sh`, the post-deploy probe ([development](DEVELOPMENT.md)), also runs in CI. The `CI` workflow serves the built Reader locally and runs it with `--commit` set to the commit under test, so the build's `/version.json` must name that commit. `images.yml`'s `smoke` job runs it with `--no-reader` against the public map feed container (expected off) and the facade container (degraded health allowed). That job needs a Docker daemon and runs only when the `DOCKER_JOBS` variable is `on`.
- `dependency-audit.yml` runs weekly (and on demand) and audits the locked Python and npm dependencies; a finding files or updates one Issue on the forge. It blocks nothing.
- `gate.yml` also runs the documentation link check (`python3 -m unittest scripts/test_check_doc_links.py`, then `python3 scripts/check_doc_links.py --anchors`) on every run.

## Running the targeted tests locally

From the repository root, the checks for the scripts in `scripts/`:

```
python3 scripts/guarded_mutation.py check
python3 -m unittest scripts/test_guarded_mutation.py
python3 -m unittest scripts/test_ci_main_scope.py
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
