# Runbook: the app test endpoint

A hosted Reader API for testing the native app's sign-in and reads from a real phone, before any public core serves users. It is the Reader API facade (`reader-backend/`) in front of the in-repo stub session lookup and stub reader core, over a synthetic world, in one container. Files: [`reader-backend/Dockerfile.app-test`](../reader-backend/Dockerfile.app-test), [`deploy/app-test/`](../deploy/app-test/), code in [`reader-backend/src/mecon_reader_backend/app_test/`](../reader-backend/src/mecon_reader_backend/app_test/).

It holds no real users, devices or keys, and no real core sits behind it: every name, address, key prefix and message comes from the world file [`app_test/world.json`](../reader-backend/src/mecon_reader_backend/app_test/world.json). It keeps everything in memory, so a restart starts a fresh world: every session ends (the app gets 401) and read marks reset.

## What it serves

- The Reader API v1 under `/api/reader/v1/`, as the facade serves it on main. The contract version is the Reader API document on main when the image was built (`1.0.0-draft.23` now). `GET /session` states it as `contract_version: "1.0"`, the form its schema allows (major and minor only); `GET /health` gives the image's commit in `commit`.
- Sign-in is the real flow: `POST /login`, then poll `GET /login/{request_id}` until it reads `approved` (a poll never carries a session), then `POST /login/{request_id}/confirm` with the 8-character confirmation code, which answers 204 with the `__Host-mecon_session` cookie. A wrong code answers 422 `code_rejected` with `attempts_left`; the fifth wrong code ends the request. After the confirmation every poll reads `delivered`. There is no mailbox: the endpoint approves by itself (below), and the code the mailed link's page would show is read with the operator command `code` (or from the answer of `approve`).
- `GET /events` runs live: `POST /conversations/{id}/read` produces a `conversation` event; an operator session end closes an open stream after one `session_revoked` envelope, and the next request answers 401 with the cookie cleared.
- Endpoint discovery ([`contracts/endpoint-discovery/v1`](../contracts/endpoint-discovery/v1/README.md), served when `APP_TEST_ORIGIN` is an https origin): `GET /.well-known/mecon/endpoints/v1/catalogue` and `GET /.well-known/mecon/endpoints/v1/identity?nonce=<nonce>`, outside `/api/reader/v1/`. The stub core signs a catalogue of one Deployment with Ed25519 keys made from fixed public labels (`app-test-genesis`, `app-test-root`, `app-test-instance`: the seed is the SHA-256 of `mecon-test-seed:<label>`, as in the contract's wire vectors): one `cloud` endpoint at `APP_TEST_ORIGIN`, version 1, valid 30 days from the start. A request with no session gets the public form; one with a valid session cookie of this endpoint gets the full form, which adds a synthetic pinned local endpoint at a documentation address. The `Mecon-Invite` header is not supported yet and is ignored. The identity route signs the host the request arrived for (its `Host` header, lower case, no port) and the nonce, and answers at most 600 requests a minute per source address (429 with `Retry-After`). Both routes answer any origin with no credentials (CORS) and a Private Network Access preflight; the Reader API routes still send no CORS header. The keys are public and regenerated identically on every start, so the catalogue's signatures prove nothing about who serves it: a client may pin this Deployment only for tests.
- The facade's own rules hold as in production: the login and write Origin check, the CSRF token on writes, `Cache-Control: no-store`, and the cookie set `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, host-only. The cookie is `Secure`, so the endpoint must be reached over https.

**What the app sends:** `Origin: <APP_TEST_ORIGIN>` on `POST /login` and on every write (a request with no Origin and no `Sec-Fetch-Site: same-origin` is refused 403 `origin_rejected`), and `X-CSRF-Token` with the token from `GET /session` on every write.

## The world

The Reader API cases' two-fleets world with example.org addresses and more synthetic messages.

| Address | Fleet | Devices | Sign-in |
| --- | --- | --- | --- |
| `alice@example.org` | north | 1 Companion | approved automatically after `APP_TEST_APPROVE_AFTER_S` (3 s) |
| `carol@example.org` | south | 1 Companion | approved automatically after 3 s |
| `dora@example.org` | north | 1 Companion that carries her channels, none of her identities (she reads, cannot send) | approved automatically after 3 s |

Each account has an unread conversation, a channel conversation and a direct conversation. The message "only Alice may read this (synthetic)" is in Alice's direct conversation with Bob and no other account can read it. The two fleets share only the `Public (synthetic)` channel; each has its own `Ops (synthetic)` channel.

The world serves the chat send extensions (`send_extensions` reads `available`). It has two region scopes: `Local (synthetic)`, each fleet's default for contacts and channels, and `Regional (synthetic)`, which is wider than the default. Its synthetic radio profile gives every send a byte budget. Alice's and Carol's identities are authorized to send, and Carol's Companion holds Erin, so send options for Carol to Erin list both scopes and a direct path.

The world also serves the contact and channel writes, as the Reader API cases' contact-channel-writes world does: the session reports `capabilities.contact_channel_writes` as `available`, and add, label, favourite and remove a contact, the channel catalogue, join, add by name and key, share as an invite and leave all answer. Each Companion has room for eight contacts and eight channels. A Companion's channels are its slots: Alice's and Dora's carry `Public (synthetic)` and the north `Ops (synthetic)`, Carol's the same for south, and an account reads exactly the channels its Companions carry. `Social (synthetic)` (north) and `Club (synthetic)` (south) are in the catalogue and carried by nobody, to join. Alice may share her `Ops (synthetic)` and Carol her `Club (synthetic)`. An invite lives 86400 seconds and is redeemed once. The channel keys are made-up values. Because a world with writes lists the contacts a fleet's Companions hold, `Fay (synthetic)`, whom no Companion holds, is marked as heard by the north fleet so that Alice and Dora list her. A restart resets the writes with the rest of the world.

Reserved addresses (no accounts):

| Address | What happens |
| --- | --- |
| `expire@example.org` | 202, then `pending` until its request expires after `APP_TEST_EXPIRE_AFTER_S` (30 s), then `expired`. Never approved, not even by the operator. |
| `delivered@example.org` | approved at once as Alice and confirmed elsewhere: every poll reads `delivered` and never carries a session, and its confirmation answers 404 `not_found`. The case of a sign-in completed on another device. |

Any other address is unknown and behaves as the contract says: 202 with the same body as for an account, `pending`, then `expired` once the login lifetime (`APP_TEST_LOGIN_LIFETIME_S`, 900 s) is over.

Anyone who can reach the endpoint can sign in as any world account: that is its purpose, and why it holds synthetic data only.

## Deploy

Prerequisites: Docker Engine with the compose plugin, a DNS name for the test (the "test name") pointing at the host, and a reverse proxy on the host that terminates TLS for it with a publicly trusted certificate.

1. Get the image. A release `vX.Y.Z` publishes it as `<forge registry>/hoejriis/mecon-app-test:X.Y.Z` (the `images` workflow); pull that and set `APP_TEST_IMAGE` to it. Or build it from a checkout of the commit to deploy (the repository root):
   ```sh
   docker build -f reader-backend/Dockerfile.app-test --build-arg REVISION="$(git rev-parse HEAD)" -t mecon-app-test:local .
   ```
   To build elsewhere, move it with `docker save mecon-app-test:local | gzip > app-test.tar.gz` and `docker load < app-test.tar.gz`.
2. Copy `deploy/app-test/compose.yml` and `deploy/app-test/env.example` to a directory on the host, `env.example` as `.env`, and set `APP_TEST_ORIGIN=https://<test name>` (no trailing slash). The other values have working defaults:

   | Variable | Default | Meaning |
   | --- | --- | --- |
   | `APP_TEST_IMAGE` | `mecon-app-test:local` | the image |
   | `APP_TEST_ORIGIN` | none (required) | the https origin the app sends; the facade's allowed origin |
   | `APP_TEST_BIND` | `127.0.0.1` | the host address the port is published on |
   | `APP_TEST_PORT` | `8787` | the host port |
   | `APP_TEST_TRUSTED_PROXY` | none | an address or CIDR whose `X-Forwarded-For` is believed (optional; set it to the reverse proxy's address, or every client behind the proxy shares one address and so one identity limit of 600 a minute) |
   | `APP_TEST_APPROVE_AFTER_S` | `3` | seconds before a world account's login is approved |
   | `APP_TEST_EXPIRE_AFTER_S` | `30` | the lifetime of `expire@example.org`'s request |
   | `APP_TEST_LOGIN_LIFETIME_S` | `900` | the lifetime of every other login request |

3. Start it and check it answers:
   ```sh
   docker compose --env-file .env config > /dev/null && echo compose ok
   docker compose --env-file .env up -d
   curl -s http://127.0.0.1:8787/api/reader/v1/health      # {"status":"ok","commit":"<the commit>",...}
   ```
   The container runs as uid 10001 with a read-only root, no capabilities and `no-new-privileges`; it writes only to its `/tmp` tmpfs. It needs no secret: the service token between the facade and the stub cores is made at random on each start, kept in a mode-600 file under `/tmp`, never printed and removed at exit.
4. Point the reverse proxy at it. The Reader API path and the endpoint-discovery path are needed. The proxy terminates TLS, forwards the `Origin` and `Host` headers unchanged (the identity answer is signed for the `Host` it receives) and the client's address in `X-Forwarded-For` (list the proxy in `APP_TEST_TRUSTED_PROXY` so the identity limit counts per client), does not buffer `text/event-stream` answers and does not cache the discovery routes. With Caddy (which does all of that by default and gets a publicly trusted certificate itself):
   ```
   <test name> {
       handle /api/reader/v1/* {
           reverse_proxy 127.0.0.1:8787
       }
       handle /.well-known/mecon/endpoints/v1/* {
           reverse_proxy 127.0.0.1:8787
       }
       respond 404
   }
   ```
5. Check from outside, over https:
   ```sh
   curl -s https://<test name>/api/reader/v1/health
   curl -s https://<test name>/.well-known/mecon/endpoints/v1/catalogue      # "form":"public", one cloud endpoint
   curl -s "https://<test name>/.well-known/mecon/endpoints/v1/identity?nonce=abcdefgh12345678"   # "host":"<test name>"
   curl -s -X POST -H 'Origin: https://<test name>' -H 'Content-Type: application/json' \
        -d '{"email":"nobody@example.org"}' https://<test name>/api/reader/v1/login     # 202
   ```

## Operator commands

The control channel is a unix socket inside the container (`/tmp/mecon-app-test/control.sock`, mode 600, in a mode-700 directory). No port is published for it, so only a command run inside the container reaches it:

```sh
docker compose exec app-test python -m mecon_reader_backend.app_test ctl <command> [args]
```

| Command | Effect |
| --- | --- |
| `status` | the accounts, the reserved addresses, the number of pending logins and live sessions per account, the switches. Never a request id, credential or session reference. |
| `approve <address>` | approve every pending login request of that account (for an account left out of `sign_in.auto_approve` in the world file, or before the delay is over); answers the confirmation code of each, oldest first |
| `approve <request-id>` | approve one pending request by its id and answer its confirmation code; a request for no account cannot be approved |
| `code <address>` / `code <request-id>` | the confirmation codes of approved requests not yet confirmed (an automatic approval makes one too): what the account's mailbox would show. A code works only with its request id, which only the app that asked holds. |
| `end-sessions <address>` | end every live session of that account. The facade hears it on the revocation feed: an open `GET /events` sends `session_revoked` and closes, and the next request answers 401 with the cookie cleared. |
| `capability <name> unavailable` / `available` | mark a capability unavailable or back. `send` is the sending switch: the core then refuses sends and identities read `can_send: false`. The others (`devices`, `messaging`, `events`, `observations`) change only what `GET /session` reports. |
| `coverage` / `coverage --last <N>` | the coverage uploads the stand-in has received, oldest first (only when the world lists `coverage_sources`): each as its number, the id of the source whose credential was presented (null when none matched), the answer's status and code, and the stored count; with none, `message` reads `no coverage uploads`. `--last N` keeps the newest N. Never a credential or its hash; the upload's time is not recorded. |
| `core down` / `core up` | the core cannot answer: every request that reaches it answers 503 `unavailable` (retryable, the cookie kept) and `GET /health` reads `degraded`; `up` restores it |

The exit status is 0 when the command was applied, 1 when it was refused (the answer says why) and 2 when the socket cannot be reached. Each applied command is logged (`docker compose logs app-test`) without any request id or code.

A capability switch reaches `GET /session` within about 5 s: the facade caches a session answer that long. For the same reason `GET /session` may still answer 200 for up to 5 s after `core down`, while every call to the core answers 503 at once. A session end reaches the facade over its revocation feed and takes effect at once.

## Running it locally, without a container

From a checkout (`cd reader-backend`, `pip install --require-hashes --no-deps -r requirements.lock`, then `PYTHONPATH=src`):

```sh
python -m mecon_reader_backend.app_test --origin https://127.0.0.1:8787 --port 8787 \
  --control-socket "$TMPDIR/app-test.sock" --tls-cert cert.pem --tls-key key.pem
```

The facade's session cookie is `__Host-` and Secure, and some clients keep a Secure cookie only over https, even on
loopback. `--tls-cert` and `--tls-key` (or `MECON_APP_TEST_TLS_CERT` and `MECON_APP_TEST_TLS_KEY`) make the facade
serve TLS itself with a throwaway certificate the client trusts, so no reverse proxy is needed. Behind a reverse proxy
that terminates TLS, leave them unset. The operator commands take the same `--control-socket`.

## Lifetime and removal

The endpoint is up for a test window and torn down after it. Nothing persists: there is no volume.

```sh
docker compose --env-file .env down
docker image rm mecon-app-test:local
```

Then remove the reverse proxy's block for the test name and reload the proxy, remove the DNS name, and delete the copied `compose.yml` and `.env`.

## CI

The `app-test-endpoint` job of [`.github/workflows/reader-backend.yml`](../.github/workflows/reader-backend.yml) builds the image, checks it runs unprivileged with no secret in its environment and refuses to start without an origin, checks the compose example publishes only the facade's port on loopback unless told otherwise, runs the container as above (read-only root, no capabilities, loopback only, short expiry times), and replays the endpoint's guarantees against it over HTTP with [`scripts/app_test_replay.py`](../reader-backend/scripts/app_test_replay.py), the operator commands through `docker exec`: sign-in with each world account (a wrong code first, then the code read with `code`), the expired and delivered addresses, an unknown address, the contract version in `GET /session`, the world each account reads (the message only Alice may read included), a `conversation` event on `/events` after mark-read, an operator session end as a revoked session, and the capability and core switches. CI reaches the container over plain HTTP on loopback; the replay keeps the `Secure` cookie itself and checks every attribute it was set with, so nothing in the endpoint is relaxed for the test.
