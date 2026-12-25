# Runbook: the first block on the production host

Capture (subscribed to the public Meshat feed), processing (90-day retention) and the anonymous public map feed, as three containers on one host, which is the shared production host (it also runs the hosted Backend, the Reader API facade, the app test endpoint, the coverage stand-in and a rehearsal core). Files: [`deploy/first-block/`](../deploy/first-block/). The three containers have run on that host since 2026-12-08 (see the [availability record](DEPLOYMENTS.md#restricted-reader-deployment-and-availability)); this repository does not record whether this runbook was the way they were deployed. Every step below is for the operator, and of the measurements it asks for only the disk growth over the first days (item 4 under Measuring) is recorded.

| Service | Image | Runs | Reads | Writes |
| --- | --- | --- | --- | --- |
| `capture` | `<forge registry>/hoejriis/mecon-capture:<version>` | `mecon-capture` | the Meshat feed; the processing store (read-only, for its progress mark) | `/var/lib/mecon-capture` (the archive) |
| `processing` | `<forge registry>/hoejriis/mecon-processing:<version>` | `mecon-processing` | the archive (read-only) | `/var/lib/mecon-processing` (the store) |
| `public-map` | `<forge registry>/hoejriis/mecon-public-map:<version>` | `python -m mecon_reader_backend.public_map` | the store (read-only), the eligibility file | nothing |

All three run as uid 10001 with a read-only root file system, no capabilities and `no-new-privileges`. No secret is in an image or in the repository.

## Images

[`.github/workflows/images.yml`](../.github/workflows/images.yml) builds the three images from the repository root (`<dir>/Dockerfile`, pinned base image by digest, `pip install --require-hashes` from each `requirements.lock`) with kaniko, without a Docker socket or daemon, on every change to their directories. Each build writes a tarball with no registry credential present, and [`scripts/image_tar_check.py`](../scripts/image_tar_check.py) checks its configuration without running it: unprivileged, the version and revision labels, the entrypoint, and no secret-looking variable in the environment. Only on a push does a digest-pinned crane step push that same tarball to the forge's container registry (`<forge host>/<owner>/<image>`): a push to main that changed the image's inputs as `main-<12-character commit>`, and a release tag `vX.Y.Z` always as `X.Y.Z` (the leading `v` is dropped); the run summary prints the pushed digest. A package published for the first time starts private: its visibility is set once, by the repository owner, in the package settings, or the host cannot pull it. Running the container (start, `--check-config` against the real deploy configuration, and for the feed, 404 on both operations while off) needs a Docker daemon, so those smoke checks and the compose checks run only where the repository variable `DOCKER_JOBS` is `on`.

Set `MECON_VERSION` in `.env` to the release, for example `0.4.7`. To pin harder, replace the tag in `compose.yml` with `@sha256:<digest>` from the publish summary.

## Prerequisites

1. Docker Engine with the compose plugin (v2.24 or newer). The daemon is not exposed on TCP.
2. The `sqlite3` command line tool on the host (backups, one-time steps, the observer-key count). Stock server images often lack it: install the distribution's `sqlite3` package. The commands below run as root, since the data directories are mode 750 and owned by uid 10001.
3. A reverse proxy on the host that terminates TLS (the block `handle /api/public/v1/*` in [`deploy/Caddyfile`](../deploy/Caddyfile), see below).
4. The Meshat subscriber account, provisioned by the operator. Create the file as root and check its mode:
   ```sh
   install -d -m 700 -o root -g root /opt/mecon-backend/secrets
   install -m 600 -o root -g root /dev/null /opt/mecon-backend/secrets/meshat.env
   $EDITOR /opt/mecon-backend/secrets/meshat.env     # exactly two lines: MESHAT_USERNAME=... and MESHAT_PASSWORD=...
   sudo stat -c '%a %U:%G' /opt/mecon-backend/secrets/meshat.env     # 600 root:root (the directory is 700, so stat needs root)
   ```
   Compose reads it as root and hands the two variables to the capture container. Values never go in `capture.toml`, `.env`, a log or an Issue. The broker client id is `mecon-capture-meshat-a`; it is distinct from every other connection that uses the account.
5. Data directories, owned by the containers' uid:
   ```sh
   install -d -m 750 -o 10001 -g 10001 /var/lib/mecon-capture /var/lib/mecon-processing
   ```
6. This directory's files copied to the host (`compose.yml`, `capture.toml`, `processing.toml`, the `eligibility/` folder with `eligibility.toml`, `disk-guard.sh`), and `env.example` copied to `.env` with `MECON_VERSION`, `PROXY_NETWORK` and `PUBLIC_MAP_TRUSTED_PROXY` set. Edit `capture.toml` or `processing.toml` only for a reason you can state; `retention.days` is 90 in both.

The compose project uses the fixed network `172.30.41.0/24` (gateway `172.30.41.1`). If that range is in use on the host, change the subnet and the gateway together. The feed also joins the reverse proxy's own container network, named in `PROXY_NETWORK` (see the proxy section).

## First start

Order matters only for the first run: capture creates the archive, processing needs it, the feed needs the store.

```sh
cd /opt/mecon-backend/first-block        # wherever the files were copied
docker compose --env-file .env config >/dev/null && echo compose ok
docker compose --env-file .env pull
docker compose --env-file .env run --rm --no-deps capture --check-config --config /etc/mecon/capture.toml   # "config ok"
docker compose --env-file .env run --rm --no-deps processing --check-config --config /etc/mecon/processing.toml
docker compose --env-file .env up -d capture
docker compose --env-file .env logs --tail 50 capture      # connected; no credential in any line (the subscription is shown in healthz, below)
docker compose --env-file .env up -d processing public-map
```

The feed starts **off**: `PUBLIC_MAP_ENABLED=false` in `.env`. It is switched on only in the live checks below, then left on (set `PUBLIC_MAP_ENABLED=true` and `docker compose --env-file .env up -d public-map`).

The first start of processing on an existing store builds three indexes with the write lock held (see the processing README, Retention), and the first retention pass of a large store runs in many batches. Record how long each takes (see Measuring).

### One-time `auto_vacuum` step for files that already exist

New files are created with `auto_vacuum = INCREMENTAL`, so a fresh host needs nothing. A file created by an older version (for example a store or archive copied from elsewhere) keeps `auto_vacuum = NONE`; the log then says `auto_vacuum_off` after each retention pass and the file never shrinks. To change it: stop the service, make sure the volume has free space of about the file's size, and run one full `VACUUM` (it rewrites the file and holds the write lock):

```sh
docker compose --env-file .env stop processing public-map
sqlite3 /var/lib/mecon-processing/processing.sqlite3 'PRAGMA auto_vacuum;'     # 0 = none, 2 = incremental
sqlite3 /var/lib/mecon-processing/processing.sqlite3 'PRAGMA auto_vacuum=INCREMENTAL; VACUUM;'
sh -c 'chown 10001:10001 /var/lib/mecon-processing/processing.sqlite3*'     # as root: the glob cannot expand in a 750 directory otherwise
docker compose --env-file .env up -d processing public-map
```

For the archive, stop `capture` and `processing` and run the same on `/var/lib/mecon-capture/archive.sqlite3`. Check afterwards that `PRAGMA auto_vacuum;` prints 2.

## Health and logs

```sh
docker compose --env-file .env ps                    # STATUS shows (healthy) for each; the images carry their own health checks
docker compose --env-file .env exec -T capture python -c "import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:9470/healthz').read().decode())"
docker compose --env-file .env exec -T processing python -c "import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:9471/healthz').read().decode())"
docker compose --env-file .env logs --since 15m
```

- Capture: the profile `meshat` is `connected` with `subscribed` listing `meshcore/+/+/packets`, and `ingester.received` rises. `ingester.shed` must stay 0; `oversize` is counted, not an error. A feed outage reconnects with backoff (1 s doubling to 120 s) and touches nothing else. The log says `retention_off` if `processor_store` is missing and `prune_skipped` when the processor's mark cannot be read yet (normal for the first minutes).
- Processing: `progress` rises and `counters.pending` goes to 0 and stays near it. A source not in `processing.toml` stops processing with `source_not_configured`.
- Feed: while off, `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8788/api/public/v1/nodes` prints 404. The log has one line per eligibility state change with a reason code, never file contents.

Containers keep five 10 MB log files each (json-file). Memory limits are 512 MB (capture), 1 GB (processing) and 512 MB (feed) on the 8 GB host; if one is killed (`docker inspect -f '{{.State.OOMKilled}}' <container>`), record the observed peak (`docker stats --no-stream`) before raising it.

## The reverse proxy block

The reverse proxy runs as a container on its own network, created by its own compose project. The feed joins that network (`PROXY_NETWORK` in `.env`), and the proxy reaches it by service name. Use the commented block in [`deploy/Caddyfile`](../deploy/Caddyfile), uncommented and with `PUBLIC_MAP_URL=http://public-map:8788`:

```
handle /api/public/v1/* {
	reverse_proxy {$PUBLIC_MAP_URL} {
		header_up -Cookie
		header_up -Authorization
		header_down -Set-Cookie
	}
}
```

It must sit ahead of any `/api/*` block.

**The trusted proxy.** The feed's per-address request limit counts the address in `X-Forwarded-For` only when the connection comes from `--trusted-proxy`. Caddy replaces that header with the client's address.
- Pin the proxy container's address on the proxy network in the proxy's own compose file, and set `PUBLIC_MAP_TRUSTED_PROXY` to it. No other container on that network may be trusted.
- Confirm it rather than assume it: live check 3 below. If every client shares one count, the proxy is not the trusted address.
- The loopback port `127.0.0.1:8788` stays for checks from the host. A request there arrives from a Docker network gateway (with the feed on two networks, the proxy network's gateway, for example `172.30.42.1`, not `172.30.41.1`). That gateway is not trusted, so its own address is counted.

**A second proxy in front.** When another site's reverse proxy forwards its public route to this host, that proxy becomes the client this host's proxy sees. Without the steps below, every visitor of that site shares one count.
- The front proxy keeps Caddy's default `X-Forwarded-For`, which is set to the visitor's address, and strips `Cookie` and `Authorization` going up and `Set-Cookie` coming down.
- This host's proxy trusts the front proxy's public addresses, IPv4 and IPv6 if it connects over both. Set them with `trusted_proxies static <addresses>` under the global `servers` option, so this proxy appends to the header instead of replacing it. A client that connects here directly stays untrusted, so this proxy drops a forged header from that client.
- `PUBLIC_MAP_TRUSTED_PROXY` lists this host's proxy address and the front proxy's addresses, comma-separated. Recreate only `public-map`.
- Then repeat live check 3 through the front route: two client addresses get separate counts. A forged `X-Forwarded-For` sent straight to this host does not change which count is used.

Caddy changes are batched into one reload.

## Live checks for the feed

Run with the proxy block not yet routed to the feed, against `http://127.0.0.1:8788`, in this order. Record the date, time and the actual output of each in the tracking Issue.

1. **404 while off, an answer once on.** With `PUBLIC_MAP_ENABLED=false`: `/api/public/v1/nodes` and `/api/public/v1/events` both print 404. Set it `true`, `docker compose --env-file .env up -d public-map`, wait for the log line `public map eligibility read: N sources, …` (there is no separate "on" line): `/nodes` prints 200 (an empty `nodes` list is correct until adverts have been processed) with `Cache-Control: public, max-age=30`.
2. **No cookie or authorization reaches the feed, and none comes back.** Through the proxy block (a test route on a separate port or path is fine), send `curl -si -H 'Cookie: a=b' -H 'Authorization: Bearer x' .../api/public/v1/nodes`; the response has no `Set-Cookie`. To prove the request headers are stripped, run the feed's container with a one-off debug listener or read the proxy's upstream request log in a throwaway run; do not add logging of headers to the production feed. The feed itself reads neither header, so the answer is byte-identical with and without them.
3. **Two client addresses rate-limited separately.** The limit is 120 requests per 60 s window per address, both operations together. From address A make 121 requests inside a minute: the 121st is 429 `throttled` with `Retry-After`. From address B, in the same minute, the first request is 200. If A's limit also stops B, see the proxy section above.
4. **Removing the source empties its nodes at the next refresh.** Run these in order:
   1. With `/nodes` listing nodes, read `/api/public/v1/events` once and keep its `cursor`. A request without `since` returns only the live transmissions, never `node_revoked`. A cursor is accepted for 60 s.
   2. Set `sources = []` in `eligibility/eligibility.toml`, or move the file aside within its folder. The folder is mounted, not the file, so either is seen.
   3. Poll `/api/public/v1/events?since=<cursor>` every 5 to 10 s, each time with the `cursor` of the previous answer. The feed re-reads eligibility at the next catalogue refresh, at most 15 s later. The answers then carry one `node_revoked` per node it had listed, at most 200 events per answer: with more nodes they span several consecutive answers, so keep polling with each new `cursor` until the count matches. `/nodes` lists none.
   4. The log has one line for the change: `public map eligibility read: 0 sources, …`, or `eligibility file refused … missing` if the file was moved aside.
   5. Restore the file and check that the nodes return and the log reports the sources again.

   Do not leave the host with the file missing.
5. Switch the `/api/public/v1/*` route to this feed in one reverse-proxy reload, remove the old feed's route (the old feed stays runnable for a rollback), and check at reload plus 30 minutes that long-lived connections held up.

### Observer keys that are not 64 hex digits

A data-quality figure for the adapter mapping (it is not a gate for switching the feed on). Run it on a **copy** of the store, never on the live file:

```sh
sqlite3 /var/lib/mecon-processing/processing.sqlite3 ".backup '/var/tmp/observer-check.sqlite3'"
sqlite3 -readonly /var/tmp/observer-check.sqlite3 "
SELECT source,
       COUNT(*)                                               AS receptions,
       SUM(observer_key IS NULL OR observer_key = '')         AS no_key,
       SUM(observer_key IS NOT NULL AND observer_key <> ''
           AND NOT (length(observer_key) = 64 AND observer_key NOT GLOB '*[^0-9A-Fa-f]*')) AS not_64_hex
FROM receptions GROUP BY source;"
rm /var/tmp/observer-check.sqlite3
```

`not_64_hex` is the count asked for; `no_key` counts receptions that name no observer. Post both with the total and the time range (`SELECT MIN(received_at), MAX(received_at) FROM receptions`).

## Retention schedule

- Capture and processing each run a pass at start and every hour (`retention.interval_s = 3600`), keeping 90 days (`retention.days = 90`), measured on arrival time (`received_at`). A row exactly 90 days old is kept.
- Capture deletes only captures at or below the processor's committed mark, read from the store through the read-only mount. If the mark cannot be read it deletes nothing and logs `prune_skipped`: that line repeating for hours means processing is down or the mount is wrong.
- Processing keeps hourly aggregates and adverts beyond the window; receptions, paths, packets and the matching outcomes go.
- Counts are in the logs: `receptions`, `packets`, `outcomes`, `captures`, `vacuumed_pages`, `window_days`. A dry run: `docker compose --env-file .env run --rm --no-deps processing --config /etc/mecon/processing.toml --prune --dry-run`; a one-off real pass is the same without `--dry-run` (against the live files it competes with the running service for the write lock only if it deletes, and a dry run deletes nothing).
- Neither retention pass has been run on data of production size. Record the duration of the first pass and of an hourly one (see Measuring).

## Disk: alarm and ingestion stop

Thresholds from the host baseline: alarm at 70% of the volume holding `/var/lib`, stop ingestion above 90%.

[`disk-guard.sh`](../deploy/first-block/disk-guard.sh) does both. It exits 1 at 70% or more (wire that to the host's alerting), and above 90% it runs `docker compose stop capture` and exits 2, so the archive stops growing while processing and the feed keep running. Run it every five minutes from cron:

```
*/5 * * * * /opt/mecon-backend/first-block/disk-guard.sh /var/lib >> /var/log/mecon-disk-guard.log 2>&1
```

Starting capture again is manual (`docker compose --env-file .env up -d capture`), after the cause is found: do not restart it onto a full disk. Because `restart: unless-stopped` honours a manual stop, the stopped container stays stopped across a daemon restart, but not across a reboot where `docker compose up` is run again.

## Backup and restore of the processing store

The archive can be rebuilt from nothing (the feed's past is gone with it); the processing store is the derived record, including aggregates and adverts that outlive the window. Back it up online, off the host.

```sh
ts=$(date -u +%Y%m%dT%H%M%SZ)
sqlite3 /var/lib/mecon-processing/processing.sqlite3 ".backup '/var/backups/mecon/processing-$ts.sqlite3'"
sqlite3 -readonly "/var/backups/mecon/processing-$ts.sqlite3" 'PRAGMA integrity_check;'     # prints ok
# the check leaves empty -wal and -shm files beside the backup: copy only the .sqlite3 file
# then copy it off the host with the host's backup tool (encrypted, deduplicating), keep at most two copies on disk
```

`.backup` takes a consistent snapshot of a WAL database while the service runs; it needs free space of about the store's size on the backup volume. Do not `cp` the live file.

**Restore.** Stop `processing` and `public-map`; keep the current files aside: `mv processing.sqlite3 processing.sqlite3.bad`, and the `-wal` and `-shm` files only if they exist (a clean stop removes them, so do not chain the moves with `&&`); copy the backup in as `processing.sqlite3`; check with `ls -l` that `processing.sqlite3` is the backup's size before going on, because **with no file there, processing builds a new empty store and reprocesses the whole archive**; `chown 10001:10001`; start `processing`. It continues from the progress mark stored in the backup; captures after that mark that are still in the archive are processed again, and a capture that already has an outcome is left alone. Captures already deleted from the archive by retention are not recoverable from it. Test a restore into a scratch directory weekly. Mount the scratch directory where the store normally sits, so the same config applies unchanged, and the archive read-only:

```sh
install -d -m 750 -o 10001 -g 10001 /var/tmp/restore-test
install -m 640 -o 10001 -g 10001 /var/backups/mecon/processing-<ts>.sqlite3 /var/tmp/restore-test/processing.sqlite3
set -a; . ./.env; set +a
for step in --check-config --once; do
  docker run --rm --network none \
    -v "$PWD/processing.toml:/etc/mecon/processing.toml:ro" \
    -v /var/lib/mecon-capture:/var/lib/mecon-capture:ro \
    -v /var/tmp/restore-test:/var/lib/mecon-processing \
    "$MECON_REGISTRY/hoejriis/mecon-processing:$MECON_VERSION" "$step" --config /etc/mecon/processing.toml
done                                         # "config ok", then "once_done processed N"
sqlite3 -readonly /var/tmp/restore-test/processing.sqlite3 'PRAGMA integrity_check;'     # ok
rm -rf /var/tmp/restore-test
```

## Rollback

- **A bad release:** set `MECON_VERSION` in `.env` to the previous release and `docker compose --env-file .env up -d`. The images are tied one to one to releases. A release that changes a store or archive layout says so in its notes; whether an older image opens a file a newer one has changed is not established, so take a `.backup` before each upgrade and treat it as the way back.
- **The feed:** set `PUBLIC_MAP_ENABLED=false` and recreate `public-map`: both operations answer 404 at once. Point the proxy route back at the old feed.
- **Capture:** `docker compose --env-file .env stop capture` stops ingestion; processing and the feed continue on what is stored.

## Measuring disk latency under load

The host's baseline was measured at about 1.1 to 1.5 ms per forced write (idle). Under the first block's load only the disk growth (item 4) is recorded. Record, with dates:

1. **Idle baseline** before the first start, on the volume under `/var/lib`: `dd if=/dev/zero of=/var/lib/mecon-processing/ddtest bs=4k count=2000 oflag=dsync` (milliseconds per write = elapsed / 2000; delete the file), and `fio` with `--fsync=1 --bs=4k --rw=write` for p50 and p99 if available.
2. **While backlog is processed** (the first hours, when `counters.pending` is high) and **at steady state**: the same test repeated; `iostat -x 5 3` (`w_await`, `%util`); `cat /proc/pressure/io`.
3. **Per service:** processing's batch commit time (log lines at `info`), the WAL file sizes (`ls -l /var/lib/mecon-*/*-wal`), duration of the first index build, of the first retention pass and of an hourly pass, and capture's `ingester.oldest_buffered_ms` and `shed`.
4. Disk used before and after seven days, and the growth per day, against the 90-day estimate.
5. Peak memory per container (`docker stats --no-stream`).

If forced-write latency under load exceeds ten times the idle baseline for more than a few minutes, or `ingester.shed` is above 0, stop and report before the feed is routed.

## What is not covered

The compose file was validated with `docker compose config` and the images are built and smoke-run in CI. The three containers have run on the shared production host since 2026-12-08, and the disk growth after 9.4 days was measured on 2026-12-18 (see the availability record; the numbers are for that host's shared 125 GB volume, which was 35% used (41 GB) on 2026-12-24, so the 90-day projection is the first block's share of a shared volume); the other measurements under Measuring (latency under load, the first index build and retention pass, peak memory) are not recorded here, and no retention pass has run on data of production size. The compose bind mounts give the readers read-only access to a WAL database that another container writes; this was checked once with SQLite 3.46 on a shared volume, not with these images.
