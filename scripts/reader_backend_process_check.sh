#!/usr/bin/env bash
# The public map feed's and the Reader API facade's start-up checks, as plain processes with no Docker daemon: the checks
# images.yml's container smoke test made, minus what only a container shows (each image's user, entrypoint and empty
# secret environment are checked from its tarball by images.yml; the read-only root and dropped capabilities are deploy
# settings, checked in the compose files).
#
#   public map feed: `--help` names --eligibility-file; with the first block's eligibility and processing files and no
#     store it is off by default: /api/public/v1/nodes and /events answer 404, and scripts/smoke.sh passes with
#     SMOKE_PUBLIC_MAP_OFF=1;
#   facade: it refuses to start without a core, and without a token file; with a core it cannot reach it serves a
#     degraded /health, refuses a sign-in from another origin (403), answers /session 401, passes scripts/smoke.sh with
#     SMOKE_ALLOW_DEGRADED=1, names its build on /version and at start (smoke.sh --commit fails on another commit), and
#     never prints its service token.
#
#     scripts/reader_backend_process_check.sh [PYTHON]
#     (PYTHON: an interpreter that imports mecon_reader_backend, e.g. with PYTHONPATH=reader-backend/src; default python3)
set -euo pipefail

py=${1:-python3}
repo=$(cd "$(dirname "$0")/.." && pwd)
t=$(mktemp -d)
pid=
free_port() { "$py" -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
stop() { if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; pid=; fi; }
trap 'stop; for f in "$t"/*.log; do [ -f "$f" ] && { echo "--- $f"; tail -30 "$f"; }; done; rm -rf "$t"' EXIT

# wait_up URL LOG: until URL answers (any HTTP status), with our process still alive after it answers.
wait_up() {
  for _ in $(seq 1 30); do
    kill -0 "$pid" 2>/dev/null || { echo "the process exited" >&2; return 1; }
    if [ "$(curl -s -o /dev/null -w '%{http_code}' "$1")" != 000 ]; then
      sleep 1; kill -0 "$pid" 2>/dev/null || { echo "$1 answered, but our process has exited" >&2; return 1; }
      return 0
    fi
    sleep 1
  done
  echo "no answer from $1 within 30 s" >&2; return 1
}
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

# 1. The public map feed, off by default.
"$py" -m mecon_reader_backend.public_map --help | grep -q -- --eligibility-file
port=$(free_port)
MECON_PUBLIC_MAP_HOST=127.0.0.1 MECON_PUBLIC_MAP_PORT=$port \
  MECON_PUBLIC_MAP_STORE="$t/none/processing.sqlite3" \
  MECON_PUBLIC_MAP_ELIGIBILITY_FILE="$repo/deploy/first-block/eligibility/eligibility.toml" \
  MECON_PUBLIC_MAP_PROCESSING_CONFIG="$repo/deploy/first-block/processing.toml" \
  "$py" -m mecon_reader_backend.public_map > "$t/public-map.log" 2>&1 &
pid=$!
wait_up "http://127.0.0.1:$port/api/public/v1/nodes"
test "$(status "http://127.0.0.1:$port/api/public/v1/nodes")" = 404
test "$(status "http://127.0.0.1:$port/api/public/v1/events")" = 404
SMOKE_PUBLIC_MAP_URL="http://127.0.0.1:$port" SMOKE_PUBLIC_MAP_OFF=1 "$repo/scripts/smoke.sh" --no-reader
stop

# 2. The facade.
token="ci-token-not-a-secret-$RANDOM$RANDOM"
printf '%s\n' "$token" > "$t/token" && chmod 600 "$t/token"
port=$(free_port)
export MECON_READER_HOST=127.0.0.1 MECON_READER_PORT=$port
export MECON_BUILD_VERSION=9.9.9 MECON_BUILD_COMMIT=0123456789abcdef MECON_BUILD_AT=2026-01-02T03:04:05Z  # what the image build stamps
rc=0; timeout 20 "$py" -m mecon_reader_backend > "$t/no-core.out" 2>&1 || rc=$?
[ "$rc" = 2 ] && grep -q -- "--core-url" "$t/no-core.out" || { echo "the facade without a core: exit $rc, not the usage error 2 naming --core-url" >&2; exit 1; }
rc=0; MECON_READER_CORE_URL=http://192.0.2.1:9 timeout 20 "$py" -m mecon_reader_backend > "$t/no-token.out" 2>&1 || rc=$?
[ "$rc" = 2 ] && grep -q -- "--token-file" "$t/no-token.out" || { echo "the facade without a token file: exit $rc, not the usage error 2 naming --token-file" >&2; exit 1; }
MECON_READER_ORIGIN=https://reader-test.example.org MECON_READER_CORE_URL=http://core.invalid:9 \
  MECON_READER_SERVICE_TOKEN_FILE="$t/token" MECON_READER_TRUSTED_PROXIES=192.0.2.1 \
  "$py" -m mecon_reader_backend > "$t/facade.log" 2>&1 &
pid=$!
base="http://127.0.0.1:$port/api/reader/v1"
wait_up "$base/health"
body=$(curl -s "$base/health"); echo "$body"
printf '%s' "$body" | grep -q '"status":"degraded"'
test "$(status -X POST -H 'Origin: https://evil.example' -H 'Content-Type: application/json' -d '{"email":"a@example.org"}' "$base/login")" = 403
test "$(status "$base/session")" = 401
curl -s "http://127.0.0.1:$port/version" | grep -qF '"service":"mecon-reader-facade","version":"9.9.9","commit":"0123456789abcdef","built_at":"2026-01-02T03:04:05Z"'
grep -qF "mecon-reader-facade 9.9.9, commit 0123456789abcdef, built 2026-01-02T03:04:05Z" "$t/facade.log"
export SMOKE_READER_BACKEND_URL="http://127.0.0.1:$port" SMOKE_ALLOW_DEGRADED=1
"$repo/scripts/smoke.sh" --no-reader --commit 0123456789
if "$repo/scripts/smoke.sh" --no-reader --commit fedcba9876 > "$t/smoke.out"; then echo "smoke.sh passed a facade of another commit" >&2; exit 1; fi
grep -q '^smoke: FAIL reader-backend-version: ' "$t/smoke.out"
stop
if grep -qF "$token" "$t"/*.log "$t"/*.out; then echo "the facade printed its service token" >&2; exit 1; fi
echo "reader-backend process check: the feed is off (404) and passes smoke.sh; the facade refuses without a core or a token, is degraded with an unreachable core, answers 403 and 401, passes smoke.sh, and never prints its token"
