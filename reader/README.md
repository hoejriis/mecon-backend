# MECON Reader

The web Reader for Device Users: a React and TypeScript single-page app built with Vite, with Chats, Map, Fleet and Settings navigation, Web Bluetooth and Web Serial access to a supported Companion, and authorized online history and messaging through a Backend's Reader API. It is Apache-2.0 and original work.

This directory holds the source, its unit tests (Vitest), the headless end-to-end tests (Playwright, `e2e/`), the acceptance suite (`acceptance/`), a benchmark build (`bench/`), the mutants of the Reader's guarded code (`mutation.json`, run by `scripts/mutation_run.py` of the repository) and the generator for the API types (`scripts/gen-api.mjs`).

## Run it

```sh
cd reader && npm ci
npm run typecheck && npm run lint && npm test && npm run build
npx playwright install chromium && npm run e2e   # headless
```

Node 22. The commands, the layout, the authentication client, safe updates, version compatibility and rollback, the Content Security Policy rule, the brand rule and the send path are in [Reader development](../docs/DEVELOPMENT.md); the interaction specification is [READER_UX](../docs/READER_UX.md).

## Contracts

The Reader consumes the Reader API ([`reader-api/v1`](../contracts/reader-api/v1/openapi.yaml)), the authorized observations ([`observations/v1`](../contracts/observations/v1/openapi.yaml)), device management ([`device-management/v1`](../contracts/device-management/v1/README.md)) and endpoint discovery ([`endpoint-discovery/v1`](../contracts/endpoint-discovery/v1/README.md)). The types in `src/api/*.gen.ts` are generated from them with `npm run gen:api`, and `npm run gen:api:check` fails when they are stale. The Reader publishes no contract.

## Image and deployment

`Dockerfile` builds the app and serves it with Caddy, using [`deploy/Caddyfile`](../deploy/Caddyfile) and the headers in [`deploy/reader-headers.caddy`](../deploy/reader-headers.caddy). What is deployed, and where, is stated in the [repository README](../README.md#what-is-in-production-what-is-rehearsed-and-what-go-live-means).
