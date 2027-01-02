# Runbook: a Reader API facade test deployment

A test deployment of the Reader API facade (`reader-backend/`) in front of a real core: the facade reaches the core's session lookup and reader core over the core's private container network, and a reverse proxy serves the static Reader at `/` and the facade at `/api/reader/v1/*` under one test name. It is for test users only. Files: [`reader-backend/Dockerfile.facade`](../reader-backend/Dockerfile.facade), [`deploy/reader-facade-test/`](../deploy/reader-facade-test/).

Unlike the app test endpoint ([RUNBOOK_APP_TEST.md](RUNBOOK_APP_TEST.md)), nothing here is synthetic: sign-in, sessions, devices and messages are the core's. Use test accounts only, and leave the core's contact and channel writes switched off for it.

## What runs where

| Part | Where | Reached by |
| --- | --- | --- |
| Static Reader | the reverse proxy, from a pinned release tarball | browsers, at `https://<test name>/` |
| Facade | container `mecon-reader-facade-test`, image `mecon-reader-facade` | the reverse proxy only, at `/api/reader/v1/*` |
| Session lookup and reader core | the core, on its private network | the facade only, with the service tokens |

The session-lookup and reader-core routes are never routed by the reverse proxy. The facade publishes no host port.

## Prerequisites

- **A core that speaks the facade's contracts.** The facade calls the reader core and the session lookup as the contracts on the facade's commit describe them (`contracts/reader-core/v1`, `contracts/session-lookup/v1`). The core must serve those drafts and report the session-lookup capabilities the facade asks for. A facade and a core on different drafts fail at sign-in. Pick the facade release that matches the core.
- **Service tokens from the core's maintainer.** The reader core's token admits the facade to the reader-core routes, and the session lookup's token to the session-lookup routes, and nothing else. A core may use one token for both. Each is a file on the host, readable by uid 10001 only (mode 400 or 600, owned by 10001). A token is never printed, committed or passed in an environment variable.
- **The core's allow-list.** The core checks the login `Origin` against its own list, so `https://<test name>` must be on it.
- **Two docker networks** made outside this deployment: the core's private network, and the reverse proxy's network.
- **A DNS name** (the "test name") pointing at the host, and a reverse proxy that terminates TLS for it with a publicly trusted certificate.

## Deploy

1. **The image.** A release `vX.Y.Z` publishes `<forge registry>/hoejriis/mecon-reader-facade:X.Y.Z` (the `images` workflow, which prints its digest in the run summary). Pin it by digest. Or build it from a checkout of the commit to deploy (the repository root):
   ```sh
   docker build -f reader-backend/Dockerfile.facade --target runtime --build-arg REVISION="$(git rev-parse HEAD)" --build-arg BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)" -t mecon-reader-facade:local .
   ```
2. **The static Reader.** Download `mecon-reader-dist-vX.Y.Z.tar.gz` and its `.sha256` from the same release, check the sum and unpack it into a directory the reverse proxy serves:
   ```sh
   sha256sum -c mecon-reader-dist-vX.Y.Z.tar.gz.sha256
   mkdir -p /srv/reader-facade-test/reader && tar -C /srv/reader-facade-test/reader -xzf mecon-reader-dist-vX.Y.Z.tar.gz
   ```
3. **The token files.** In a directory you will set as `SECRETS_DIR` (owned by root, mode 0711), place the reader core's token as `reader-core-token` and the session lookup's as `session-lookup-token` (the same content in both when the core uses one token). Then run `chown 10001 <file> && chmod 400 <file>` for each. The directory is mounted, not the files, so a token replaced atomically (a new inode) shows through. The facade re-reads a file when it changes, so a rotated token needs no restart.
4. **The compose file.** Copy `deploy/reader-facade-test/compose.yml` and `deploy/reader-facade-test/env.example` (as `.env`) to a directory on the host and set:

   | Variable | Meaning |
   | --- | --- |
   | `FACADE_IMAGE` | the image, pinned by digest |
   | `FACADE_ORIGIN` | `https://<test name>`, no trailing slash: the facade's allowed origin |
   | `CORE_URL` | the reader core's base URL on the core's private network, including the core's route prefix in front of `/reader/` (for example `http://core.internal:8080/internal/reader-core/v1`) |
   | `LOOKUP_URL` | the session lookup's base URL, including its own route prefix (for example `http://core.internal:8080/internal/session-lookup/v1`); empty means `CORE_URL`, which is right only for a core that serves both contracts under one prefix |
   | `SECRETS_DIR` | the host directory holding the two token files |
   | `CORE_NETWORK` | the core's private network |
   | `PROXY_NETWORK` | the reverse proxy's network |
   | `PROXY_ADDRESS` | the reverse proxy's address on `PROXY_NETWORK`, whose `X-Forwarded-For` the facade believes (optional; one address, not a subnet) |

   If the core and the reverse proxy share one network, set it as `CORE_NETWORK` and remove the `proxy` network from `compose.yml`.
5. **Start it** and check it answers from inside its network:
   ```sh
   docker compose --env-file .env config > /dev/null && echo compose ok
   docker compose --env-file .env up -d
   docker compose --env-file .env exec facade python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8787/api/reader/v1/health').read().decode())"
   ```
   `{"status":"ok",...,"session_lookup":"unknown"}` means the facade reaches the core. `"degraded"` means it does not: check `CORE_URL`, its route prefix (a 404 from the core also reads `degraded`) and the network. `session_lookup` turns `ok` after the first signed-in request, or `unavailable` if the core refuses the token (the facade logs that at ERROR, never naming the token).

   The container runs as uid 10001 with a read-only root, no capabilities and `no-new-privileges`. It writes nothing; CI runs the image read-only with no tmpfs. The compose file still gives it an 8 MB `/tmp` tmpfs in case a library ever spools a temporary file.
6. **The reverse proxy.** One site block. It serves the Reader, forwards the API with the `Origin` header unchanged, does not buffer the event stream and writes no access log. With Caddy (no `log` directive means no access log):
   ```
   <test name> {
       import reader_headers
       handle /api/reader/v1/* {
           reverse_proxy mecon-reader-facade-test:8787 {
               flush_interval -1
           }
       }
       handle /api/* {
           respond 404
       }
       handle {
           root * /srv/reader-facade-test/reader
           try_files {path} /index.html
           file_server
       }
   }
   ```
   `reader_headers` is the snippet in [`deploy/reader-headers.caddy`](../deploy/reader-headers.caddy) (the Reader's security headers); import that file at the top of the Caddyfile. The session cookie is `__Host-`, so it is host-only by construction: no `Domain` attribute, `Path=/`, `Secure`. A Deployment with a second web address also sets `MECON_ENDPOINT_ORIGINS` for Caddy (see the Content Security Policy rule in [DEVELOPMENT.md](DEVELOPMENT.md)); without it the policy is unchanged.

## Checks

From outside, over https, with a test account:

1. `curl -s https://<test name>/api/reader/v1/health` reads `ok`.
2. `https://<test name>/` loads the Reader; its build commit matches the release.
3. Sign in with a test account in a browser. Then the session, devices, identities, conversations, messages and the live event stream all show the account's data from the core.
4. Sign out: the next API request answers 401 and the cookie is cleared.
5. A write with a foreign `Origin` is refused:
   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'Origin: https://evil.example' \
        -H 'Content-Type: application/json' -d '{"email":"nobody@example.org"}' https://<test name>/api/reader/v1/login   # 403
   ```
6. The `Set-Cookie` of a sign-in has no `Domain` attribute.
7. Any other `/api/` path answers 404 at the proxy. The session-lookup and reader-core routes are not reachable from outside.
8. The Reader and the facade are the build you meant to deploy (`git rev-list -n 1 vX.Y.Z` for a release). From a checkout:
   ```sh
   SMOKE_READER_BACKEND_URL=https://<test name> scripts/smoke.sh --commit <commit> https://<test name>
   ```
   It ends with `smoke: ok (6 checks)`. `FAIL reader-version` or `FAIL reader-backend-version` names the commit that is served instead.

## The interop suite against the live core

[`reader-backend/tests/facade_interop.py`](../reader-backend/tests/facade_interop.py) replays the Reader API cases through the facade against a core by URL. The world belongs to a driver written on the core's side, where its test hooks are. Run it with that driver against the core's test instance, not against the deployment's live users:

```sh
python reader-backend/tests/facade_interop.py --driver <module>:make_driver --report report.jsonl
```

Record the report's differences, one per failing or not-applicable case, where the deployment's results are kept.

## Removal

```sh
docker compose --env-file .env down
docker image rm <FACADE_IMAGE>
```

Then:

1. remove the reverse proxy's site block and reload the proxy;
2. delete the unpacked Reader;
3. ask the core's maintainer to revoke the service tokens, and delete the token files;
4. remove the test name from the core's origin allow-list and remove the DNS name;
5. delete the copied `compose.yml` and `.env`.

## CI

The `images` workflow builds the facade's image with kaniko, without a Docker daemon, and checks its tarball: it runs unprivileged, carries the version and revision labels and has no secret in its environment. The `reader-backend` workflow runs the facade as a plain process, without a Docker daemon (`scripts/reader_backend_process_check.sh`), and checks that it:

- refuses to start without a core URL and a token file;
- serves `/health` as `degraded` with a core it cannot reach, refuses a login with a foreign `Origin` (403) and a session read with no cookie (401);
- never logs a token.

It also checks, without a Docker daemon, that `deploy/reader-facade-test/compose.yml` resolves with `env.example`, publishes no port, runs read-only and mounts the token directory read-only (`scripts/compose_check.py`; it checks those properties, not the whole compose schema). A release tag publishes the image.
