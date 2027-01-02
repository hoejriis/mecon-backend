# Reader development

Guide for human contributors to the Reader web app in `reader/`. Product and
API intent live in [MVP1_IMPLEMENTATION_DESIGN.md](MVP1_IMPLEMENTATION_DESIGN.md)
and [READER_API_CONTRACT.md](READER_API_CONTRACT.md).

## Prerequisites

- Node.js 22 and npm.
- Docker, only to build or smoke-test the runtime image.
- For end-to-end tests: `npx playwright install chromium` once (add
  `--with-deps` on a fresh Linux machine).

## Commands

Run from `reader/`:

| Command | What it does |
| --- | --- |
| `npm ci` | Install the exact locked dependencies. |
| `npm run dev` | Vite dev server. |
| `npm run typecheck` | `tsc --noEmit` with strict settings. |
| `npm run lint` | ESLint. |
| `npm test` | Vitest unit tests (jsdom, Testing Library). |
| `npm run build` | Typecheck and production build into `dist/`. |
| `npm run gen:api` | Regenerate `reader/src/api/schema.gen.ts` from `contracts/reader-api/v1/openapi.yaml`, `observations.gen.ts` from `contracts/observations/v1/openapi.yaml` and `deviceManagement.gen.ts` from `contracts/device-management/v1/openapi.yaml` (openapi-typescript, pinned exactly). The output is committed; a unit test fails when it is stale (`npm run gen:api:check` does the same check alone). |
| `npm run e2e` | Builds, serves with `vite preview` under the production CSP, and runs headless Chromium at 390x844, 820x1180 and 1440x900. Screenshots go to `e2e-artifacts/` (gitignored). `e2e/updates.spec.ts` builds two production builds with different commits and serves them from a small server (`e2e/swapServer.ts`) that swaps the served build, to exercise the service worker update lifecycle. `e2e/rollback.spec.ts` rolls that server back to builds with no worker (built with `MECON_SW=off`, which leaves the `mecon-service-worker` plugin out and is a test-only flag) and to one serving the kill switch. |
| `node scripts/mutation.mjs` | Mutation check for the Reader's security rules (send-safety capability checks, device ownership and destination tokens, the offline lease guard, the CSRF retry, the probe allowlist, and the contact writes: their capability gate, the Idempotency-Key, ambiguous answers shown as unknown and repeated only by Check again under the same key, `expected_revision` and the conflict re-read, the bounded follow of a queued device write and its stop on unmount, and the Companion choice that is never made for the user; and the channel writes: the same gate on the catalogue and invites, the CSRF token on an invite, a channel key kept out of every URL, cleared from its input once submitted and dropped from memory once the outcome is definite, the key and name limits, sharing only where the Backend grants it, the leave confirmation, and the applied slot). It runs the unmutated suite as a control and aborts if that fails; then, for each listed mutant, it breaks one rule in the source (every pattern must occur exactly once), runs the relevant vitest files, and restores the file in a `finally`. A mutant is killed only when vitest reports at least one failed test; a crash, a compile error or a timeout is reported as inconclusive, never as a kill. It prints `N of M mutants killed` with the survivors and inconclusive ones, re-runs the baseline, and exits non-zero on any survivor, inconclusive mutant or failing baseline. `--check-patterns` only verifies the patterns without running vitest. `MUTATION_SHARD=i/n` runs the i-th of n parts of the selected mutants (index modulo n), each with its own control. CI runs up to 60 selected mutants in one job and more in twelve shards with one aggregate check, `reader-mutation` (docs/CI.md). Add a mutant to its list whenever a new security rule gets a test. The `hand` mutants cover the endpoint handoff (payload checks, window-message origins, priming, the policy and its wiring); run them alone with `MUTATION_ONLY=hand`. |

Docker image, built from the repository root:

    docker build -f reader/Dockerfile --build-arg RENDER_GIT_COMMIT=$(git rev-parse HEAD) -t mecon-reader .
    docker run --rm -p 8080:8080 mecon-reader

## Layout

- `reader/src/tabs.ts`: the bottom bar's tabs (Chats, Map, Settings; Fleet shows only when the session's `fleet` or `admin` capability is `available`, via `visibleTabs(session.capabilities)`) and their placeholder copy. `/nodes` redirects to Settings, where the account's devices are, and `/tools` to Chats.
- `reader/src/api/`: typed API client and the generated schema types.
- `reader/src/auth/`: auth state, login polling and pending-login storage.
- `reader/src/staleShell.ts`: stale-shell repair.
- `reader/src/sw/`: the service worker source (`sw.js`) and the build helper that stamps and lists the precache (`buildSw.ts`).
- `reader/src/update/`: the update lifecycle (`updateController.ts`), the guards that say what an update would interrupt (`guards.ts`), registration (`register.ts`) and the banner.
- `reader/src/storage/`: the versioned migration runner (schema v1 is the encrypted offline cache).
- `reader/src/offline/`: the encrypted offline cache and lease. `unlock.ts` (passkey through WebAuthn PRF only, with no PIN and no fallback; random data key wrapped by the KEK; idle lock; a browser without PRF gets no offline cache), `crypto.ts` (AES-GCM records with the user in the AAD, HKDF per-user and per-purpose keys), `cache.ts` (IndexedDB, bounded LRU, drafts and send attempts never evicted), `lease.ts` and `leaseManager.ts` (Ed25519 verification, `permits()`), `gate.ts` (the mode rules and `offlineSendGuard`, the guard the BLE and USB send paths call), `reconcile.ts` (reconnect), `session.ts` (lock rules), and the React provider and screens. Tests use `fake-indexeddb` and WebCrypto in Node; `testkit.ts` is test-only.
- `reader/src/components/`: header, skip link, bottom tab bar with icons, state components and login screen.
- `reader/src/routes/`: one page component per tab; from 900px wide a list pane and a detail pane sit above the bottom bar.
- `reader/src/styles/tokens.css`: design tokens (palette, light and dark via `prefers-color-scheme`).
- `reader/public/brand/`: official brand SVGs.
- `deploy/`: Caddy configuration (`reader-headers.caddy` defines the `(reader_headers)` snippet; `Caddyfile` serves the built app).
- `.github/workflows/`: the CI jobs, described under "Continuous integration" below.

The build stamp `__BUILD_COMMIT__` is set from the `RENDER_GIT_COMMIT`
environment variable at build time and is `null` when unset. The full value
is exposed as `BUILD_COMMIT` in `reader/src/buildInfo.ts`; Settings shows the
first 12 characters, and stale-shell repair compares the whole string.

## Running the checks locally

From the repository root, `make check` runs, for every component, the lint and unit-test commands its gating CI job runs (not end-to-end, mutation, image or deploy jobs), keeps going after a failure, lists the failed components at the end and exits non-zero if any failed. `make check-<component>` runs one: `core`, `capture`, `coverage`, `processing`, `connector`, `reader-backend`, `reader` or `contracts`. `make help` prints the setup. Each component's gating CI job runs the same target, so the two cannot drift.

- Python components: Python 3.12 (`PYTHON=python3.12`, the default). The first run creates `<component>/.venv` from the component's hash-pinned `requirements-dev.lock`, and `.venv-ruff` with Ruff. Ruff reads the single `ruff.toml` at the root; `check` runs `ruff check` (syntax and undefined-name rules). `make format-check` runs `ruff format --check` on its own; it is not part of `check` yet.
- `reader` and `contracts`: Node.js 22; the first run does `npm ci`.
- `capture` and `connector` tests start a real `mosquitto`; install it first.

## Repository scripts

These live in `scripts/` at the repository root, beside the CI helpers described in [CI](CI.md).

| Script | What it does |
| --- | --- |
| `check_doc_links.py [--anchors]` | Checks the relative links of every Markdown file (and, with `--anchors`, their fragments), that links to the forge name only an issues, pulls, actions or releases path, and that links to the GitHub mirror name a path in the tree. `gate.yml` runs it with its unit test (`python3 -m unittest scripts/test_check_doc_links.py`); run both before pushing a documentation change. |
| `image_tar_check.py IMAGE.tar --user UID --revision SHA` | Reads an image tarball's config without running it and fails unless the image runs unprivileged, carries the version and revision labels and has no secret-looking variable in its environment; with `--build-env` (the images that serve `/version`) its `VERSION`, `REVISION` and `BUILT_AT` must be there too. `core-image.yml`, `images.yml` and `coverage.yml` run it. |
| `smoke.sh [--commit SHA] <reader-base-url>` | A post-deploy probe (bash and curl only): the Reader's index, service worker and `/version.json`, then the health route of each component whose `SMOKE_*_URL` variable is set; with `--commit`, the facade, core and coverage must report that commit too. It prints `ok <check>` per check and stops at the first failure. See [deployments](DEPLOYMENTS.md). |

## Continuous integration

`ci.yml` runs on every pull request, every push to `main`, nightly and on demand. The component workflows run on pull requests and pushes only when their own paths change; `contracts.yml` also runs nightly and on demand. `release.yml` runs on a version tag.

| Workflow | Jobs and what they run |
| --- | --- |
| `ci.yml` | `reader`: whether the change is in scope, `npm ci`, `npm run typecheck`, `npm run lint`, `npm test` (once with `RENDER_GIT_COMMIT` set to the commit, once without), `npm run build`, Playwright's Chromium, `npm run e2e`; the e2e screenshots are uploaded. Then how many mutants the change selects, and `node scripts/mutation.mjs` on them (see below): up to 60 in the one job `reader-mutation-changed`, more in `reader-mutation-shard` (12 shards, `MUTATION_SHARD=i/12`) and the aggregate `reader-mutation`. `reader-image`, without a Docker daemon: the base image's Caddy (a step container pinned by digest) serves a stub site with `deploy/Caddyfile` and `deploy/reader-headers.caddy`, and `scripts/reader_caddy_check.sh` checks a 200 on `/` and on an app route, the strict `default-src 'self'` CSP and `nosniff`; then kaniko builds `reader/Dockerfile` to a tarball, and `scripts/image_tar_check.py` checks user 10001, this commit's revision label and no secret in the environment. Node 22. |
| `contracts.yml` | `validate` in `contracts/`: `npm ci --ignore-scripts`, `npm test` (lint, every schema and fixture, the unit tests) and a check that every `scripts/mutation-*.mjs` is in the matrix. `plan` (short lane) decides whether the run is full: the nightly or a manual run, a pull request with the `full-ci` label, or no usable base commit. A full run uses `mutation`: one job per mutation script (device management in ten shards, with a 600 s limit per test run). A pull request uses the single job `mutation-changed`, which runs every `scripts/mutation-*.mjs` in turn on the changed lines from one install, continues past a failure and fails if any script failed. `mutation-all` passes only when the one that ran passed (the other is skipped). A push to `main` runs neither (docs/ci/main.md). Runs for changes under `contracts/`. |
| `connector.yml` | `test` (hash-pinned install, mosquitto, unit and integration tests on two parallel processes (`CONNECTOR_TEST_WORKERS=1 make check-connector` for one), the mutation check, and the fixtures-in-sync checks for both contracts), and after the tests, without a Docker daemon, the connector's `--version` against its pyproject version, `--check-config` on the example config and `scripts/compose_check.py` on the compose example (read-only root, the config mounted read-only, the health port on loopback only); `image-tar` (kaniko builds the linux/amd64 runtime image to a tarball, with no push, and `scripts/image_tar_check.py` checks its user, entrypoint and labels; no arm64 image is built), `deploy-static` (shellcheck, `systemd-analyze verify` and `security`, the udev template) `systemd-run` (a real systemd VM: install, start, stop, uninstall), `install-test` (install and uninstall in a Debian container, and the packaging mutation check) and `measure` (60 s on the runner, labelled as not a Pi). Runs for changes under `connector/` and the two Connector contracts. |
| `capture.yml`, `processing.yml`, `reader-backend.yml` | One `test` job each: a hash-pinned install, the component's tests including every published contract fixture or case it replays, and its mutation check; each uploads a pytest report. reader-backend's tests run on two parallel processes (`READER_BACKEND_TEST_WORKERS=1 make check-reader-backend` for one). capture and processing also run `--check-config` on the first block's deploy config (`deploy/first-block/<component>.toml`), as the image does. |
| `gate.yml` | A short job that posts the commit status `gate`. Branch protection requires that API-posted `gate` context, not the native job status `gate / gate (pull_request)`. The job reads which components the change touched from each workflow's own path filter, posts the plan as the status `gate/plan`, and sets `gate` to success when no component changed (a docs-only change) and to pending otherwise. Each component's test job ends by posting `verdict/<component>` (with `tests=N`) and re-evaluating; the mutation aggregate jobs re-evaluate too, so the last job to finish sets the final state. `gate` is success only when every changed component has a verdict with N above zero and its mutation aggregate is green; a failed verdict, zero tests or a failed job makes it failure; a changed component whose test job never runs leaves it pending, which blocks the merge. A pull request from a fork cannot post statuses, so its `gate` stays pending. `scripts/ci_gate.py` holds the logic. |
| `core.yml` | `test`: a hash-pinned install, the core's tests (unit, migrations, backup, the module boundary, and the real process started, stopped, restarted and killed), on two parallel processes (`CORE_TEST_WORKERS=1 make check-core` for one), and its mutation check, with a pytest report. After the tests, `scripts/core_process_check.sh` runs the core as a plain process, with no Docker daemon: it must refuse to serve without a config, serve ready on a fresh data directory, keep its instance id across a restart, and pass `check`, `backup` and `restore-check`. The image itself is built and checked (user, entrypoint, labels) by `core-image.yml`. Runs for changes under `core/`. |
| `coverage.yml` | The coverage ingestion service: `scope`, `test` (a hash-pinned install, the service's tests including the coverage-ingestion contract cases it replays, its mutation check and the `verdict/coverage` status), after the tests `scripts/coverage_process_check.sh` (the service as a plain process, with no Docker daemon: off without a config, answering 503 and 404; on with one, a durable upload, a wrong token refused with 401, the token never in its output), `image-tar` (builds the image without a daemon and checks the tarball with `scripts/image_tar_check.py`) and `mutation-report` (nightly). Runs for changes under `coverage/`, the coverage-ingestion contract and the core's coverage sources module. |
| `core-image.yml` | `build`: builds the core's image with kaniko (no Docker daemon and no registry credential during the build), checks the tarball with `scripts/image_tar_check.py`, and on a push pushes exactly that tarball with crane (`scripts/push_image.py`, which writes the registry credential to no file). A push to `main` that changes the image's inputs publishes `mecon-core:main-<12-char commit>`; a release tag publishes `mecon-core:X.Y.Z`. Pull requests never push. |
| `images.yml` | `image`: the same kaniko build, tarball check and push for the five images of capture, processing, the public map feed, the app test endpoint and the Reader API facade; a release tag publishes all five. The capture and facade entries also check the compose files under `deploy/first-block/` and `deploy/reader-facade-test/` without a daemon (`scripts/compose_check.py`: variables resolve, published ports, a read-only root, a read-only token mount). The start-up checks run without a daemon on the processes these images run: capture's and processing's `--check-config` on the first block's files in their own workflows, and the public map feed's and the facade's in `reader-backend.yml` (`scripts/reader_backend_process_check.sh`). |
| `dependency-audit.yml` | Weekly (and on demand): `pip-audit` of every Python component's locked requirements and `npm audit` (high and above, production dependencies) of `contracts/` and `reader/`. A finding fails the run and files, or updates, one Issue on the forge. |
| `release.yml` | On a tag `vX.Y.Z`: typecheck, tests and build of the Reader with the commit stamped in, a check that the stamp is in the bundle, then `mecon-reader-dist-<tag>.tar.gz` and its `.sha256` attached to the release on the forge. |

**Which mutants a pull request runs.** Only a pull request with the `mutation` label runs mutation at all (add it when the branch is ready for review; docs/ci/mutation.md). On a labelled pull request, the Reader's mutation job and the contracts `mutation-changed` job run only the mutants with an edit on a line the pull request changed. A change to a mutation script itself, or to a test file its mutants run against, runs all of that script's mutants, with three exceptions on the contracts side. A change that lies wholly inside a script's mutant list runs only the entries it touches. A change to the device management tests or their helpers runs the mutants whose tests execute a changed line, from the reach map the script builds after its control run; if a test was removed or renamed since the base, every mutant runs. A change to the shared code in `contracts/scripts/lib/` runs the selector's own mutation set whole, and the other sets on their changed lines. A script with nothing selected says so and passes. The contracts mutation jobs run one worker per CPU of the job's quota (`/sys/fs/cgroup/cpu.max`), unless `MUTATION_WORKERS` is set. Every mutant runs nightly and on a manual run of the workflow. To get a full run of the contracts on a pull request, add the `full-ci` label and re-run the workflow (the `plan` job reads the label). The selector is `contracts/scripts/lib/select-changed.mjs`; locally, `MUTATION_BASE=<commit>` gives the same selection, and with it unset every mutant runs.

Run the component suites locally from their own READMEs (`connector/`, `capture/`, `processing/`, `reader-backend/`, `coverage/`, `core/`) and the contracts with `cd contracts && npm ci && npm test`.

## Authentication client

`reader/src/api/client.ts` is a same-origin `fetch` client (base
`/api/reader/v1`, `credentials: 'same-origin'`) typed from the generated
schema. State-changing calls send `X-CSRF-Token` from the latest
`GET /session`; on 403 `csrf_failed` the client refetches the session and
retries once, never more. Any 401 clears the in-memory session and cached data
and shows the login screen. Login follows the contract: `POST /login`, then
poll `GET /login/{request_id}` at `poll_after_ms`; only the polling app is
signed in. The pending `{request_id, expires_at}` is kept in `localStorage`
(failures to use storage are ignored) so a killed app resumes polling.

### Stale installed shell

An installed shell can run an old build for days, so on load the Reader
fetches `/version.json` (emitted at build by `reader/vite.config.ts`, body
`{"commit": <string|null>}`) and compares it with the commit compiled into the
bundle. The Backend's `/health` is deliberately not used for this: it reports
the Backend's commit, which differs from the Reader's. A null commit on either
side does nothing, and a matching commit does nothing. `/version.json` is
served with `Cache-Control: no-cache` by `deploy/reader-headers.caddy` like
everything outside `/assets/`, and the service worker never answers it.

When both commits are non-null and differ, the repair runs **only when nothing
can be lost**, that is when no draft is non-empty, no send attempt is in an
uncertain state and no BLE link is open (see "Safe updates"). That is checked
before the repair and again after the roughly 3 s wait, because a draft can be
typed meanwhile. The repair asks the registered worker to update and waits;
if a new version has downloaded it is activated the normal way (rollback cache
kept), otherwise every worker is unregistered, every cache deleted and the page
reloaded, at most once per served commit (`sessionStorage`). When something
could be lost, nothing is repaired or reloaded: the same confirmed-update
banner as for a waiting version is shown and the user decides.

## Safe updates

The Reader ships a service worker (`/sw.js`, a same-origin static file written
at build by the `mecon-service-worker` plugin in `reader/vite.config.ts`; no
inline script, so the strict CSP is unchanged). Source: `reader/src/sw/sw.js`.
It is registered in production builds only.

**Worker.** Install downloads `index.html` and every built file (hashed assets
and `public/` files, never `sw.js` or `version.json`) into a cache named
`mecon-reader-shell-<commit>` (`local-<hash>` for a build with no commit), and
writes a completion marker last. It never calls `skipWaiting`: a new version
waits. A failed or interrupted install deletes only its own incomplete cache
and rejects, so the running version and its cache are untouched. Navigations
are answered with the cached `index.html` (offline included); precached files
are served cache-first. `/api/*` is never handled by the worker: no cache, no
offline fallback, the browser goes to the network. Non-GET, cross-origin,
`/version.json`, `/sw.js` and unknown paths also go to the network. The worker
holds no message text, drafts or other private data.

**Web Push.** When the Backend advertises `capabilities.web_push`, Settings
offers "Turn on notifications" for this device (the permission prompt needs the
tap). The worker shows one notification per pushed message: the sender label as
the title and the text as the body (the text passes through the worker for the
notification only and is never stored), tagged by conversation so a newer one
replaces an older one; while a focused tab already shows that conversation it
is shown silently and closed at once (the browser requires one per push). A click opens `/chats/c/<conversation id>` in an open tab, or a new
one; only `/chats` and `/settings` paths are ever opened. The Reader registers
the browser's subscription again on every start (it is bound to the session on
the Backend), and before signing out it unregisters it and unsubscribes the
browser, bounded to 3 s, so the next person to sign in on that browser is not
notified for the last one. On iPhone and iPad it works only for the Reader added
to the home screen; Settings says so. Source: `reader/src/push/`.

**Activation and retention.** The page sends `SKIP_WAITING` only after a user
tap (and confirmation, below). On activation the worker records
`{current, previous}` in the `mecon-reader-meta` cache (cache names only),
keeps the previous version's cache, and deletes caches older than the previous
one. The previous cache is deleted only when a page running the new version
sends `BOOT_OK` with its own commit (so an old tab cannot vouch for the new
version) and no other tab is open (an old tab may still need that version's
lazy chunks; with two tabs the cache is kept until one new page is the only
tab). Until then an asset missing from the new cache is served from the
previous one.

**Banner and confirmation.** With a waiting version the Reader shows a
non-blocking "Update available" banner. Activation needs a tap. Before it
activates, the Reader asks every registered guard (`update/guards.ts`):
non-empty drafts (`MessagingContext`), send attempts with no final outcome
(`isUncertainAttempt`: in flight, ambiguous, unknown, timed out, or awaiting a
DM acknowledgement) and an open BLE link (`bleAdapterGuard`, to be registered
by whichever component mounts a `BleAdapter`; no production view mounts one
yet, so it is not wired). If any guard reports something, a confirmation lists
it: drafts are in memory and would be lost; attempts keep their identity on
the Backend and are not resent; the BLE link would be closed. If something new
appears between the prompt and the confirm, the prompt is shown again instead
of acting. After confirmation the page posts `SKIP_WAITING` and reloads once on
`controllerchange`. The update never sends anything.

**Several tabs.** Activation announces itself on a `BroadcastChannel`
(`mecon-reader-update`) and through the browser's own `controllerchange`. Other
tabs show "Updated in another tab - reload when ready" and never reload by
themselves; their Reload button asks for the same confirmation when they hold
drafts or uncertain attempts.

## Version compatibility and rollback policy

- **Assets.** Hashed files are immutable; `index.html`, `sw.js` and
  `version.json` always revalidate. A deploy publishes a whole build; the
  Reader talks to the Backend through the versioned `/api/reader/v1` contract,
  and a Reader build must work with the Backend versions its contract covers.
- **Host rollback.** The static host keeps previous release directories (the
  release tarball per tag is also kept on the forge's release page); rolling back is pointing the
  host at an earlier directory. The host-side tooling is outside this
  repository. Installed clients treat that as a newer-commit-differs case: the
  worker of the older build is a different `sw.js`, so it installs, waits and
  is offered through the same banner. A rollback to a release that still ships
  a worker therefore needs no special client step, and never clears caches or
  data. Rolling back below the first worker release is covered next.
- **Rolling back below the first service-worker release.** A release with no
  `/sw.js` (v0.1.0 and v0.2.0) is not a "different worker": on the host an
  unknown path falls back to `index.html` (`try_files {path} /index.html`), so
  `/sw.js` answers 200 `text/html`. The browser's update check cannot parse that
  as a script, so the installed worker stays registered and keeps answering
  navigations with its cached shell. What the browser then does by itself
  (tested in `reader/e2e/rollback.spec.ts`, headless Chromium, host-shaped
  server):
  - The stale-shell check (above) fetches `/version.json`. A rolled-back build
    that has the file names another commit; one that predates it (v0.1.0) is
    answered with 404 or with `text/html` by the fallback, which the check
    treats as "a different build" (`UNVERSIONED`). With nothing at risk the page
    unregisters the worker, deletes its caches and reloads onto the rolled-back
    build within about 3.5 s of the navigation (3.3 s measured: the repair's
    fixed 3 s wait plus reload; the bound the test enforces is 15 s). After that
    the stale shell is never served again: the next navigation is a network
    request.
  - With a draft, an uncertain attempt or an open BLE link the page does **not**
    reload, unregister or clear anything; the confirmed-update banner appears
    and states what would be lost. After the user confirms, the same repair runs.
  - A tab that is never navigated and has no check running keeps its shell
    until it is; nothing reaches into an open tab.

  **Kill switch.** To make a rolled-back host drop the worker without relying on
  the page's own check (for example for clients older than the stale-shell
  check), the host operator copies `deploy/sw-unregister.js` into the rollback
  target directory as `sw.js` (or serves that file at `/sw.js`; it must not be
  cached: the host already sends `Cache-Control: no-cache` outside `/assets/`).
  A browser that installed a Reader worker fetches it on its next update check
  (any navigation, or the hourly and on-focus checks), and the kill-switch
  installs with `skipWaiting`, deletes every cache and unregisters itself on
  activation. Chromium activates it only when the old worker has no request or
  other work left, or after 5 minutes at most; until then a navigation still gets
  the old worker's shell. It deliberately never navigates or reloads a page and has no
  `fetch` or `message` handler: a worker cannot see unsent drafts, so open tabs
  keep running untouched, and the next navigation the user makes is served by
  the network, that is by the rolled-back build. A tab that had the worker may
  show the "Updated in another tab, reload when ready" banner meanwhile.
  Remove the file again when rolling forward to a release with its own worker.
  To roll forward after a rollback, nothing is needed: the new build's `sw.js`
  replaces the kill-switch's registration, or installs fresh.

  **Backend without the Reader API.** While `/api/reader/v1/*` answers 404 (or
  the network fails), the signed-out screen shows "Could not reach the Backend".
  The session load (a read-only `GET`) is retried by itself, first after 5 s,
  then 10 s, 20 s, 40 s and every 60 s, and stops on a session or a 401. No
  write is retried. The worker never handles `/api/`, so no cache holds that
  state and a reload once the API is back shows the login form.
- **Client rollback.** The previous version's cache is retained until the new
  version has booted and is the only tab (above); a failed install never
  replaces the running version.
- **Local data.** The encrypted offline cache (`offline/cache.ts`, in
  IndexedDB through `offline/idbStore.ts`) is migrated by
  `storage/migrations.ts`: a schema version marker, ordered one-step
  migrations, run on a copy of the live generation, verified, then switched by
  one write. On failure, or when the stored schema is newer than this build
  knows, the live data is left untouched, a quarantine marker is written and the
  UI shows "This version can't read your local data; nothing was deleted."
  with guidance to go back to the version used before or reload the latest.
  The generation kept before a switch is freed only by
  `discardPreviousGeneration`. Today there is one registered migration (0 to 1,
  schema v1 is the encrypted offline cache), so no migration with data has run
  in a release yet; the runner is exercised by tests against an in-memory fake
  and, through the cache, against IndexedDB.
- **Never lost by an update:** nothing in web storage holds message text. Drafts
  are in memory and are lost by a reload, which is why a reload asks first.

## Design tokens

`reader/src/styles/tokens.css` has three layers; components use the second and
third only, never raw hex values.

- **Palette** (`--brand-*`, `--surface-dark-*`): the canonical MeshContinuum
  colours from the brand specification.
- **Roles**, defined for light and dark (`prefers-color-scheme`): `--bg`,
  `--surface`, `--surface-raised`, `--surface-sunken`, `--text`,
  `--text-muted`, `--text-on-accent`, `--border` (decorative), `--border-strong`
  (control outlines, at least 3:1), `--accent` (violet: a darkened violet on
  light, the brand violet on dark, both at least 4.5:1 as text), `--accent-soft`,
  `--danger`, `--focus`.
- **Scales**: spacing `--space-1`..`--space-7` (4 px base), radii `--radius-sm`
  to `--radius-pill`, type `--text-xs`..`--text-xl` with weights, and sizes
  (`--tap-min` 44 px, `--tabbar-height`, `--icon-size` 24 px).

The focus ring is `--focus-width` (3 px) in `--focus` (violet on light,
turquoise on dark; at least 3:1 against the backgrounds) with
`--focus-offset`. Turquoise is never used as text or thin lines on light.

Reusable states live in `reader/src/components/States.tsx`: `Empty`,
`Unavailable` (capability unavailable), `Forbidden`, `Offline`
(`navigator.onLine`), `ErrorState` (shows `request_id` small) and `Loading`
(skeleton; the pulse is disabled under `prefers-reduced-motion`). Tab icons are
original line drawings in `TabIcons.tsx`. Accessibility is checked by
`reader/e2e/a11y.spec.ts` (axe, every tab, phone and desktop and tablet,
light and dark, zero serious or critical violations); the same run saves
screenshots to `reader/e2e-artifacts/`.

## BLE probe

`/probe/ble` is a production, read-only Bluetooth diagnostics page used to
collect real-hardware evidence (see `docs/BLE_PROBE.md`). It is a lazy chunk and
is not in the main bundle. It identifies the device with the shared detection
(the interface `hello` as `0x7F` frames, then the Companion device query) and
reports the detected firmware, role and capabilities. The dev-only harnesses at
`/dev/ble` (the Companion adapter) and `/dev/ble-session` (the shared device
session over Bluetooth) are separate and are still stripped from production.

## USB device access (Web Serial)

Layers, from the cable up (`reader/src/device/`, `reader/src/ble/serialFraming.ts`):

1. **Byte transport** (`webSerialTransport.ts`, interface `ByteTransport`): moves
   bytes, knows nothing about roles. The chooser is called synchronously from a
   user gesture; only the chosen port is ever opened; nothing reopens it after
   a loss (`connect()` is explicit); writes are bounded and time out.
2. **Identification** (`detect.ts`): after open, finds out what is on the port by
   what it answers, in read-only requests only (see `docs/USB_PROBE.md`). The
   primary path is the MECON firmware's role-agnostic device interface (`hello`
   as a `mecon> ` console line or as `0x7F` frames, `meconIface.ts`); the stock
   CLI (`cliText.ts`) and the Companion binary device query are fallbacks. The
   result is "MECON firmware vX, role R, capabilities ..." or "not MECON /
   unknown", and the role is never taken from a board name.
3. **Drivers and capabilities** (`session.ts`): features are gated on the
   detected capabilities, not on the role. The Companion messaging driver is the
   existing adapter (`ble/adapter.ts`) over `companionSerial.ts` (serial
   wrapper plus the resyncing deframer); it is attached only when the device
   answered Companion frames. A device without `message.send.*` refuses a send
   with `unsupported_capability` and writes nothing.
4. **BLE uses the same layers.** `DeviceSession` accepts a BLE `CompanionTransport`
   as well as a USB byte transport (`detectBleDevice` is the same detection minus
   the console step; BLE has no console, and only Companions have BLE). Both
   produce one `DeviceSession` snapshot and one `DetectedDevice`, gated by the
   same capabilities. A link has a trust: USB `trusted`, BLE `unknown` (Web
   Bluetooth cannot tell a default PIN from a custom one), and on an unknown link
   `request(op)` and the probe ask for class `read` operations only (`trust.ts`).
   See `reader/src/ble/README.md`.
5. **Send safety is the BLE adapter's**: an attempt is written at most once,
   `unknown` is never resent or rerouted, every attempt records its `path`
   (`usb` or `ble`). `unplugged` and `busy` are USB link states.

`/dev/usb` and `/dev/ble-session` are dev-only harnesses (stripped from production). `/probe/usb` is the
read-only page. The simulation (`device/sim/`) is a fake `navigator.serial` over
`MockCompanion` (reused, with a serial wrapper) and `MockRepeater` (a console
with the `mecon> ` interface), with line faults (split, coalesced, garbage,
oversize length) and port faults (cancel, denied, busy, unplug, hang). `npm run e2e`
writes `e2e-artifacts/usb-simulation-matrix.md`. Every result is SIMULATED; nothing
claims hardware compatibility. The Bluetooth simulation is `MockCompanion` (a MECON
Companion that answers `0x7F`, a stock one that does not, a silent one, and one that
refuses `hello`) behind the fake `navigator.bluetooth`; the vitest and Playwright
results for it are SIMULATED as well.

## Content Security Policy rule

The Reader ships under a strict CSP (`script-src 'self'; style-src 'self'`,
see `deploy/reader-headers.caddy`). Do not add inline scripts, inline
`<style>` blocks, `style="..."` attributes in markup, `eval`, or third-party
origins. Put styles in CSS files and scripts in modules. If you change the
policy, change it in both `deploy/reader-headers.caddy` and `preview.headers`
in `reader/vite.config.ts`, so the e2e run keeps testing what is deployed. Both
take the policy from `reader/src/discovery/csp.ts`, and
`reader/src/discovery/csp.test.ts` fails if they drift.

A Deployment served from more than one web address (a cloud and a proxy address)
sets one environment variable on every address's Reader server, at deploy time:
`MECON_ENDPOINT_ORIGINS`, the web origins of the Deployment's cloud and proxy
endpoints, space separated, for example
`https://cloud.example.test https://proxy.example.test`. Caddy reads it at start
(`docker run -e MECON_ENDPOINT_ORIGINS=...`); `vite preview` reads it too. Only
then are exactly those origins added to `connect-src` (the identity and catalogue
probes), `frame-src` and `frame-ancestors` (the hidden frame that primes another
address's shell and service worker). Unset or empty, the policy is the strict
single-origin one. A value that is not a list of plain `https://host[:port]`
origins (a scheme alone, a wildcard, `http`, a path) widens nothing in Caddy, and
makes `vite preview` refuse to start. Never put a local or pinned endpoint's
origin in it: a web Reader never uses one.

## Brand rule

Use only the official SVGs from the MeshContinuum repository's `brand/`
directory, copied unmodified into `reader/public/brand/`. Never redraw,
recolour or approximate the logo, and never use MeshCore marks. Use the
canonical palette from the tokens file.

## Licensing rule

This repository is Apache-2.0. Write original code. Do not copy code, assets
or artwork from MeshCore One or any GPL-licensed or otherwise incompatible
project; using one as a visual or interaction reference is fine, copying is
not. Add dependencies only if their licenses are compatible.

## Honest UI

Do not simulate features the Backend or firmware cannot yet support. Show
truthful empty, loading and unavailable states. Never commit secrets or real
user data, including in test fixtures.

## Local sends (Bluetooth and USB) and the send path

- `reader/src/messaging/localPath.ts` decides which paths can carry a send: Backend when `send` is available and the Reader is online; Bluetooth or USB, for direct messages only, when a `DeviceSession` is connected, its detected capabilities include `message.send.direct` and the device is the sending identity's own (its public key starts with the identity's `public_key_prefix`). Only available paths are shown. The default is a connected device path whose device is the sender's own and found the target outright (a contact with several matches on the device is offered, not chosen), else Backend while online, else the first local path. A device default then holds for that sender like a pick; a new sender starts from the default again. A path that disappears is never replaced for the user.
- `reader/src/messaging/localSend.ts` runs one local attempt: the preflight (device, capability, identity, destination, guard) and then the write, once, through `DeviceSession.sendDirect/sendChannel`, whose `authorize()` calls `offlineSendGuard` and the identity-key check before anything reaches the adapter. The guard is therefore in the send call itself, not only in the UI. Online, the lease is not consulted; offline, the lease must permit the operation, identity, device and channel (the session still accepts a channel send for future use and refuses one that does not name its channel; no UI feeds it, and the preflight refuses a channel target).
- An uncertain write is `unknown` (phase `ambiguous`), never resent and never given to the Backend; a Backend `ambiguous` is never given to a device. "Send again" is an explicit action that mints a new attempt id for the same draft id and takes the path the user picks.
- A local attempt records `path` (`ble` or `usb`), the device's `local` facts and the `localTarget` it was addressed to, and is persisted with the other attempts in the encrypted cache. The cache also holds the caller's identities (their assigned device and key prefix are what an offline send is checked against).
- The device layer is a lazy chunk (`device/factory.ts`), fetched when the user connects a device; the main bundle stays Bluetooth- and serial-free.
- The destination of a local send is never typed or defaulted. `reader/src/device/destinations.ts` holds the matchers: a DM goes to the one device contact whose key starts with the Backend contact's `public_key_prefix` (at least 6 hex digits; zero or several matches refuse, several offer a pick among the matches only); a channel goes to the one device channel, read with `channel.list`, and only when it is the sender's own linked channel: when the Backend `Channel` has a `hash`, exactly one device channel must have that hash and the same name (a hash or name that disagrees, or two device channels on one hash, refuse); when `hash` is null, the name must be unique among the caller's Backend channels and equal to exactly one device channel's name. No match, no `channel.list` (stock firmware, an untrusted link) or no unique match: no local path, with the reason. `DeviceSession.mapDestination` issues a token for exactly one Backend target and `sendDirect`/`sendChannel` take only that token, re-matching against the device's current tables before any write; a forged, foreign, mismatched or stale token writes nothing. Mutation-test changes here (`device/mapping.test.ts`, `device/destinations.test.ts`, `messaging/localPath.test.ts`, `e2e/device-mapping.spec.ts`).

## Contacts page and contact writes

- `reader/src/routes/ContactsPage.tsx` (`/chats/contacts`) lists the Backend's contacts: the caller's own `label` when set, with the advertised `display_name` as secondary text, the key prefix and when it was last heard. It needs `messaging`.
- Write controls appear only when the session reports `contact_channel_writes` as `available`; otherwise the page offers none, and the client (`addContact`, `updateContact`, `removeContact`, `getDeviceWrite` in `reader/src/api/client.ts`) refuses the calls with `CapabilityError` before any request.
- Per contact: a favourite toggle and Rename (with Clear label) send `PATCH /contacts/{id}` with `expected_revision` from the contact as shown; nothing goes to a device. A label that is empty after trimming or over 64 UTF-8 bytes is not sent. A `409 revision_conflict` shows the contract message and reads the list again; nothing is resent.
- Add (a contact the caller can see, a public key and name, or a pasted contact link that the Reader only trims) and Remove are device writes to one identity's Companion. Only identities that may use their Companion (`can_send` and a device) are offered; with one it is used and named, with several the user picks and nothing is preselected. Remove asks for confirmation naming that Companion, and removes the contact from that Companion only.
- Send safety: one `Idempotency-Key` per user action, minted when the user acts. A network error, timeout, 5xx or unreadable answer is shown as an unknown outcome, and "Check again" repeats the same request under the same key; nothing is resent automatically. A refusal shows the contract message.
- The device write is shown as the Backend reports it: queued (it waits until the Companion is online), applied, or failed with its `detail`. A queued write is read again with `GET /device-writes/{id}` every 3 seconds for at most 2 minutes, then "Look again" reads once more and restarts the bounded follow; the follow stops when the page is left.
- Not part of the page: writes made directly over Bluetooth or USB to a connected device, and QR camera scanning (a pasted link only).
- The write records, the follow of `GET /device-writes/{id}`, "Check again" and the Companion choice live in `reader/src/writes/deviceWrites.tsx`, shared with the Channels page.
- Tests: `src/api/contacts.test.ts`, `src/test/contacts.test.tsx`, `e2e/contacts.spec.ts`, and the `cw` mutants in `scripts/mutation.mjs`. All run against mocked Backends; no Backend serves these operations yet.

### Channel writes

- `reader/src/routes/ChannelsPage.tsx` (`/chats/channels`, linked from the Chats list next to Contacts) lists the channels the caller may read. It needs `messaging`. Write controls, and the read of `GET /channel-catalogue`, appear only when the session reports `contact_channel_writes` as `available`; the client (`listChannelCatalogue`, `addChannel`, `leaveChannel`, `createChannelInvite`) refuses the calls with `CapabilityError` before any request otherwise.
- Add a channel to one identity's Companion: join a channel of the catalogue, add a private channel by name (at most 32 UTF-8 bytes) and key (32 hex digits, sent lower-cased), or redeem a pasted invite link (trimmed only). Leave asks for confirmation naming the Companion and takes the channel off that Companion only. All three are device writes with the send safety and outcome display of the contact writes; an applied channel write also shows its slot, and a failed one its `detail` (for example `no_free_slot: <name>`).
- The key is write-only: it travels only in the JSON body of `POST /channels`, the input is cleared when the form is submitted, it is never shown, logged or put in a write's description, and the request that carries it is dropped from memory once the outcome is definite (it is kept only while "Check again" may need it).
- Share appears only on a channel whose `can_share` is `true`. Each press mints a new invite with `POST /channels/{id}/invites` (CSRF, no body, so the Backend's default limits apply) and shows the link text, its expiry and its use limit, with Copy where `navigator.clipboard` exists. A refusal (for example `channel_not_shareable` or `throttled`) shows the contract message; a lost answer shows no invite and is never retried.
- Not part of the page: writes made directly over Bluetooth or USB to a connected device, and QR camera scanning (a pasted link only).
- Tests: `src/api/channels.test.ts`, `src/test/channels.test.tsx`, `src/writes/deviceWrites.test.tsx`, `e2e/channels.spec.ts`, and the `ch` mutants in `scripts/mutation.mjs`. All run against mocked Backends; no Backend serves these operations yet.
