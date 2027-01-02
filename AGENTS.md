# AGENTS.md

Guidance for coding agents (and humans) working on this open-source repository.
Human contributor detail lives in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Layout

- `reader/`: the MECON Reader web app (React, TypeScript, Vite).
- `connector/`: the standalone USB serial-to-MQTT Connector (Python). See `connector/README.md`.
- `contracts/`: versioned API contracts (OpenAPI; the USB Connector's JSON Schema contract in `contracts/connector/v1`, the WebSocket hold in `contracts/connector-hold/v1`, the receive-only observation subscription profile in `contracts/observation-subscription/v1`, and the raw capture append in `contracts/raw-capture/v1`; also the observation reads in `contracts/observations/v1`, the anonymous public map feed in `contracts/public-map/v1`, the facade-to-core calls in `contracts/session-lookup/v1` and `contracts/reader-core/v1`, the job lifecycle and device dispatch drafts, and the interface-only broker draft in `contracts/broker/v1`; drafts that no component consumes are in `contracts/archive`, outside CI) and synthetic fixtures.
- `capture/`, `processing/`: the public receive-only observation capture service and the processor that turns its archive into receptions (Python; each has a README and a mutation script).
- `reader-backend/`: the Reader API facade (Python/Starlette): REST plus SSE, reaching a core only through its HTTP adapters (the `http_*.py` modules, listed in `docs/COMPONENTS.md`); and, as a separate app with no credential code, the anonymous public map feed over the processor's store; and the app test endpoint (the facade over the stub cores and a synthetic world, `docs/RUNBOOK_APP_TEST.md`). The facade's own image and a test deployment in front of a real core: `docs/RUNBOOK_READER_FACADE_TEST.md`. Switching a production Reader's API to the facade, and back: `docs/RUNBOOK_READER_FACADE_SWITCH.md`. What is in production, what is rehearsed and what go-live means is stated in `README.md`, and nowhere else in different words.
- `core/`: the public Backend core's foundation (Python/Starlette): twelve modules (some still skeletons), SQLite storage with one bounded writer per file, per-module migrations with checksums, integrity checks, backup and internal health routes, and domain modules (identity, tokens, devices with enrolment, jobs, coverage sources, identity custody, offline leases, app diagnostics); see `core/README.md` for what is served and what is not yet wired. A module imports another module only through its `api`.
- `coverage/`: the coverage ingestion service (Python/Starlette).
- `deploy/`: Caddy config, security headers and the compose files of the deployments (`deploy/README.md`).
- `design/`: early visual concepts. `scripts/`: the repository's own checks and CI helpers (`docs/DEVELOPMENT.md`).
- `docs/`: product, architecture and protocol documentation. `docs/ARCHITECTURE_DECISIONS.md` is the decision register; read it before changing behaviour it covers.

## Build and test

```sh
# From the repository root. `make help` says what each target needs (Python 3.12, Node 22, mosquitto for two of them).
make check                # every component, as CI's lint and unit-test jobs do; goes on after a failure
make check-core           # one: core capture coverage processing connector reader-backend reader contracts
make throwaway-up         # the whole system with made-up data, on this machine; needs Docker
(cd reader && npx playwright install chromium && npm run e2e)     # the Reader's end-to-end tests, headless
docker build -f reader/Dockerfile .
(cd core && .venv/bin/python scripts/mutation.py)                 # a component's mutation check, after its make check
```

## Rules that tests and review enforce

- **Contracts:** a change to `contracts/reader-api/v1/openapi.yaml` regenerates `reader/src/api/schema.gen.ts` (`npm run gen:api`). `contracts/observations/v1/openapi.yaml` also regenerates `reader/src/api/observations.gen.ts`, and `contracts/device-management/v1/openapi.yaml` regenerates `reader/src/api/deviceManagement.gen.ts`. `contracts/reader-core/v1/openapi.yaml` and `cases/shared.json` are generated, never edited: change reader-api or reader-core's `overlay.yaml`, `overlay.md` and `cases/shared.yaml` (`contracts/README.md`), then run `python3 scripts/gen_reader_core.py` in `contracts/`, in the same PR. Operations marked M1 are frozen; change M2 drafts by pull request. Fixtures are synthetic only: no real users, keys, coordinates or device ids. The Reader API's replayable conformance cases are in `contracts/reader-api/v1/cases/`; a change to an operation's statuses or schemas updates its cases in the same PR. The draft numbers of the Reader API, device management, reader-core and session lookup are written in `info.version` of each one's `openapi.yaml`; their cases, reference models and the pins in other contracts name the major version (for example `mecon-reader-api/1`). Core and reader-backend code that states which draft it serves is changed with the implementation.
- **Strict CSP:** no inline scripts or styles (this includes React `style` attributes). Keep `deploy/reader-headers.caddy` and `preview.headers` in `reader/vite.config.ts` in sync.
- **Truthful UI:** never simulate an unavailable capability or invent data. Show unavailable, forbidden, offline and unknown states as such.
- **Send safety:** BLE and Backend are separate, explicit send paths. An attempt is sent at most once to one Backend; an uncertain outcome is `unknown` and is never resent automatically to another Backend or rerouted (the same attempt may be posted again to the same Backend, which deduplicates it). A new send is a new user action with a new attempt id.
- **Connector transparency:** the Connector forwards device-signed envelopes byte for byte, holds no keys or identity, never fabricates an acknowledgement, and never writes a device command twice, relays broker messages or hold requests only while the device reports an enrolled Deployment record (fail closed), and never resends a publish whose outcome is unknown. Every drop is counted. Changes to those rules need the mutation check (`python connector/scripts/mutation.py`).
- **Keys:** the Reader never stores or exports MeshCore private keys.
- **Map:** show only real observer locations; never infer transmitter positions or RF routes. No pin for a null location, no line or path between observers, no tile provider or third-party script (the CSP forbids it; tiles need a CSP and privacy decision).
- **Licensing:** Apache-2.0, original code only. Do not copy GPL-licensed client code or protected artwork. Use the official MeshContinuum brand SVGs in `reader/public/brand/` unmodified; never draw a substitute logo.
- **Security-sensitive logic** (authentication, CSRF, send safety, the read-only BLE probe guard) needs tests that fail when the logic is broken. Check by breaking it.
