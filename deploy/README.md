# Deployment files

Configuration the deployments use. Nothing here is a service of its own, and no file is meant to hold a secret: each `env.example` and `config.toml.example` lists the variables and settings to fill in. What is in production is stated in the [repository README](../README.md#what-is-in-production-what-is-rehearsed-and-what-go-live-means).

| Path | What it is | Runbook |
|---|---|---|
| `Caddyfile`, `reader-headers.caddy` | The Caddy configuration and the security and cache headers (the Content Security Policy among them) of the Reader image built from `reader/Dockerfile`; the Reader's `preview.headers` in `reader/vite.config.ts` must stay in sync | [Reader development](../docs/DEVELOPMENT.md) |
| `sw-unregister.js` | The kill-switch service worker an operator serves as `/sw.js` when rolling back below the first service-worker release | [Reader development](../docs/DEVELOPMENT.md) |
| `first-block/` | Compose file, configuration, eligibility file and disk guard for capture, processing and the anonymous public map feed on one host | [First block](../docs/RUNBOOK_FIRST_BLOCK.md) |
| `reader-facade-test/` | Compose file for a test deployment of the Reader API facade in front of a real core | [Facade test](../docs/RUNBOOK_READER_FACADE_TEST.md) |
| `public-core-test/` | Compose file and configuration for one public core beside an existing Backend, attached to its broker with a client scoped to test devices; no host port and no public route | [Public core test](../docs/RUNBOOK_PUBLIC_CORE_TEST.md) |
| `throwaway/` | Compose file, scripts and Caddy configuration of a whole Deployment on one host for tests: core, facade, Reader, coverage, broker and one simulated device, with seed data; `make throwaway-up` and `make throwaway-down` | [Throwaway stack](throwaway/README.md) |
| `app-test/` | Compose file for the app test endpoint: the facade over a synthetic world | [App test](../docs/RUNBOOK_APP_TEST.md) |

Switching a production Reader's API to the facade, and back, is in the [facade switch runbook](../docs/RUNBOOK_READER_FACADE_SWITCH.md). The Connector's own deployment files are in `connector/deploy/`.
