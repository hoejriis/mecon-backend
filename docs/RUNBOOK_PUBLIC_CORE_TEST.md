# Runbook: a public core beside an existing Backend (test devices only)

One public core container runs next to an existing Backend and attaches to that Backend's broker. Its broker client is
scoped to the test devices only. It publishes no host port, listens on the container's loopback only, and serves no sign-in route. It administers no broker:
the existing Backend keeps writing broker administration. The point is a rehearsal: real traffic, test devices only,
and nothing the existing Backend does changes.

Files: [deploy/public-core-test/](../deploy/public-core-test/) (`compose.yml`, `env.example`, `config.toml.example`).

## Before

- A release tag whose `core-image` run published `mecon-core:X.Y.Z`. Take the digest from that run's summary.
- From the broker's operator, three things:
  - the docker network the broker listens on;
  - a client with the login `ext-public-core`, whose ACL covers the test devices' topics and nothing else;
  - its password, written straight to the file in step 2 and never printed.
- From the fleet's operator: the test devices' Deployment id (32 lowercase hex).

## Steps

1. **Directories.** Create the data, config and secrets directories named in `.env` (from `env.example`):
   ```sh
   install -d -o 10001 -g 10001 -m 700 "$DATA_DIR"
   install -d -m 755 "$CONFIG_DIR"
   install -d -o 10001 -g 10001 -m 700 "$SECRETS_DIR"
   ```
   The secrets directory belongs to the core's user, so step 3's key generation, running as that user, can create its
   file there.
2. **Broker credential.** The broker's operator writes the password to `$SECRETS_DIR/broker_credential`, owned by
   10001:10001 with mode 600. The core refuses a credential file with group or other permission bits.
3. **Manager key.** Make this instance's own key once. The command never replaces an existing file, and it prints only
   the public key and the instance id, which go to the fleet's operator for the authority set:
   ```sh
   cp config.toml.example "$CONFIG_DIR/config.toml"   # then fill in the two FILL IN values
   docker run --rm --user 10001:10001 -v "$CONFIG_DIR:/etc/mecon-core:ro" -v "$SECRETS_DIR:/run/secrets" \
     "$CORE_IMAGE" signer keygen /run/secrets/manager_key
   ```
4. **Check and start.**
   ```sh
   docker compose run --rm core --check-config     # prints "config ok: ..."
   docker compose up -d
   ```
5. **Health and broker session.**
   ```sh
   docker exec mecon-public-core-test python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=5).read().decode())"
   docker exec mecon-public-core-test python -m mecon_core status
   docker logs mecon-public-core-test 2>&1 | grep '"broker":'
   ```
   `/healthz` answers `"status":"ok"`. The log holds one JSON object per line and has an
   `info` line `broker ... attached` (`"logger":"mecon_core.jobs.broker"`) and none that says `refused the session`.
6. **The build.** From a checkout, the running core must name the commit you meant to deploy
   (`git rev-list -n 1 vX.Y.Z` for a release). The probe runs in the container's network, since the port is loopback only:
   ```sh
   SMOKE_CURL="docker run --rm --network container:mecon-public-core-test curlimages/curl" \
     SMOKE_CORE_URL=http://127.0.0.1:8080 scripts/smoke.sh --no-reader --commit <commit>
   ```
   It ends with `smoke: ok (3 checks)`. `FAIL core-version` means another build is running: do not go on.
7. **Scope check.** On the broker, a publish and a subscribe by `ext-public-core` to a topic of a device outside the
   test set are both refused. The core's own subscriptions cover the test devices' topics only. Over the same period, the existing Backend's health and message flow are unchanged.

## Rollback

1. `docker compose down` (the container stops; the data directory stays).
2. The broker's operator revokes the `ext-public-core` client.
3. The fleet's operator removes this instance (the instance id step 3 printed) from the Deployment's authority set,
   so the devices no longer run requests signed by its manager key.
4. Remove `$SECRETS_DIR/broker_credential` and `$SECRETS_DIR/manager_key` with `shred -u`, then remove the data
   directory once nothing in it is needed.

The existing Backend needs no step: nothing in it was changed.
