# Archived contracts

Drafts that no component consumes. They stay readable here, with their cases, reference models and checks, and no
workflow runs them: `contracts.yml` leaves this directory out of its paths, its matrix and `npm test`.

| Contract | Why it is here | It returns when |
| --- | --- | --- |
| [`settings-scopes/v1`](settings-scopes/v1/README.md) | No component serves or replays it (Issue #399, 2026-12-29) | A component implements the settings and fleet scopes |
| [`proxy/v1`](proxy/v1/README.md) | The Proxy is not built | A Proxy or a Backend tunnel is built against it |
| [`broker-discovery/v1`](broker-discovery/v1/README.md) | No device, Connector or Backend selects a broker by it | One of them implements the selection |

**What stayed live.** `settings-scopes-reference.mjs` is still in `contracts/`, because the Admin API's reference model
runs on it; it goes when that model does. A live contract may name an archived one in `builds_on`; no live check reads a
file in here.
No workflow mutates that file any more: its mutants are in the archived `mutation-settings-scopes.mjs`, and
`mutation-admin-api.mjs` changes only the Admin API's own model and validator. The gap lasts until the Admin API's
model goes (Issue #399); run the archived script by hand after a change to the file.

**Drift.** Nothing keeps these files true while they are here. The checks still run by hand, from `contracts/`:

```sh
node --test archive/*.test.mjs                  # 51 tests, all passing when archived
node archive/scripts/mutation-proxy.mjs         # also mutation-broker-discovery.mjs, mutation-settings-scopes.mjs
```

**To bring one back,** move its directory and files up to `contracts/`, add it to `validate.mjs`, `package.json` and
`contracts.yml` (`LIVE_CONTRACTS`, and the matrix if it has a mutation script), and make the checks pass, in the pull
request that adds the component's replay of its cases.
