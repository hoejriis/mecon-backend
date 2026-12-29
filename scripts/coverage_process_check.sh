#!/usr/bin/env bash
# The coverage service's start-up checks, as a plain process with no Docker daemon: the checks the coverage image's
# container smoke test made, minus what only a container shows (the image's user and entrypoint are checked from its
# tarball by coverage.yml's image-tar job; the read-only root and dropped capabilities are deploy settings).
#
#   - with no config file, --check-config says off and exits 1; served, /healthz answers 503 and an upload 404;
#   - with a config and an authority file holding one source and a native credential minted by the service's own
#     `credentials new`, --check-config says on, /healthz answers {"status":"ok"}, an upload with that token is
#     durable, the same upload with a wrong token is 401, and the token never appears in the service's output.
#   - /version names the build from the environment, and scripts/smoke.sh --commit passes on it and fails on another.
#
#     scripts/coverage_process_check.sh [PYTHON]   (PYTHON: an interpreter with mecon_coverage installed; default python3)
set -euo pipefail

py=${1:-python3}
repo=$(cd "$(dirname "$0")/.." && pwd)
t=$(mktemp -d)
pid=
log=
# A free loopback port, so no other listener can answer for ours.
port=${COVERAGE_CHECK_PORT:-$("$py" -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')}
base="http://127.0.0.1:$port"
stop() { if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; pid=; fi; }
trap 'stop; for f in "$t"/serve-*.log; do [ -f "$f" ] && { echo "--- $f"; tail -30 "$f"; }; done; rm -rf "$t"' EXIT

export MECON_COVERAGE_HOST=127.0.0.1 MECON_COVERAGE_PORT=$port

start() {  # $1: a name for the log
  log="$t/serve-$1.log"
  "$py" -m mecon_coverage > "$log" 2>&1 &
  pid=$!
  for _ in $(seq 1 30); do
    kill -0 "$pid" 2>/dev/null || { echo "the service exited" >&2; return 1; }
    # Any HTTP answer counts as up (the off service answers 503); the alive check after it makes sure it is ours.
    if [ "$(code GET /healthz 2>/dev/null)" != 000 ]; then
      sleep 1; kill -0 "$pid" 2>/dev/null || { echo "/healthz answered, but our service has exited" >&2; return 1; }
      return 0
    fi
    sleep 1
  done
  echo "no answer on /healthz within 30 s" >&2; return 1
}
# code METHOD PATH [TOKEN [BODY]]: the HTTP status, 000 when nothing answered.
code() {
  "$py" - "$base$2" "$1" "${3:-}" "${4:-}" <<'EOF'
import sys, urllib.request, urllib.error
url, method, token, body = sys.argv[1:5]
req = urllib.request.Request(url, method=method, data=body.encode() if body else (b"{}" if method == "POST" else None))
req.add_header("content-type", "application/json")
if token:
    req.add_header("authorization", "Bearer " + token)
try:
    with urllib.request.urlopen(req, timeout=5) as r:
        print(r.status); sys.stderr.write(r.read().decode())
except urllib.error.HTTPError as e:
    print(e.code); sys.stderr.write(e.read().decode())
except OSError:
    print("000")
EOF
}

# What the image build stamps (coverage/Dockerfile).
export MECON_BUILD_VERSION=9.9.9 MECON_BUILD_COMMIT=0123456789abcdef MECON_BUILD_AT=2026-01-02T03:04:05Z

# 1. No config: off.
export MECON_COVERAGE_CONFIG="$t/absent.json"
rc=0; out=$("$py" -m mecon_coverage --check-config) || rc=$?
[ "$rc" = 1 ] && case $out in off:*) ;; *) false ;; esac || { echo "--check-config without a config: exit $rc, '$out'" >&2; exit 1; }
start off
test "$(code GET /healthz 2>/dev/null)" = 503
test "$(code POST /api/coverage/v1/observations 2>/dev/null)" = 404
stop

# 2. On: one source, one native credential minted by the service itself.
mkdir -p "$t/etc" "$t/store"
printf '%s' '{"deployment_id": "dep_ci", "credentials": [], "sources": [{"source_id": "src_0123456789abcdef", "contact_opt_in": false, "consent_record": {"source_id": "src_0123456789abcdef", "granted_by": "u", "granted_at": 1700000000, "notice_version": "coverage-consent-1", "scope": "deployment_storage"}}]}' > "$t/etc/authority.json"
printf '%s' "{\"store_dir\": \"$t/store\", \"authority_file\": \"$t/etc/authority.json\"}" > "$t/etc/config.json"
tok=$("$py" -m mecon_coverage.credentials new --file "$t/etc/authority.json" --kind native --source src_0123456789abcdef)
test -n "$tok"
export MECON_COVERAGE_CONFIG="$t/etc/config.json"
test "$("$py" -m mecon_coverage --check-config)" = on
start on
test "$(code GET /healthz 2>&1 >/dev/null)" = '{"status":"ok"}'
test "$(code GET /version 2>&1 >/dev/null)" = '{"service":"mecon-coverage","version":"9.9.9","commit":"0123456789abcdef","built_at":"2026-01-02T03:04:05Z"}'
SMOKE_COVERAGE_URL="$base" "$repo/scripts/smoke.sh" --no-reader --commit 0123456789
if SMOKE_COVERAGE_URL="$base" "$repo/scripts/smoke.sh" --no-reader --commit fedcba9876 > "$t/smoke.out"; then
  echo "smoke.sh passed a coverage service of another commit" >&2; exit 1
fi
grep -q '^smoke: FAIL coverage-version: ' "$t/smoke.out"
now=$(date +%s)
body="{\"observations\":[{\"observation_id\":\"n_11111111111111111111111111111111\",\"kind\":\"rx\",\"captured_at\":$((now-60)),\"position\":{\"lat\":11.1,\"lon\":21.1},\"heard\":[{\"repeater_id\":\"4E\",\"id_bytes\":1,\"snr_db\":5}]}]}"
answer=$(code POST /api/coverage/v1/observations "$tok" "$body" 2>&1 >/dev/null)
printf '%s' "$answer" | grep -q '"durable":true' || { echo "the upload was not durable: $answer" >&2; exit 1; }
test "$(code POST /api/coverage/v1/observations mcv_wrong "$body" 2>/dev/null)" = 401
stop
if grep -qF "$tok" "$t"/serve-*.log; then echo "the token appears in the service's output" >&2; exit 1; fi
echo "coverage process check: off without a config (503, 404); on with one: ok, a durable upload, a wrong token 401, the token never logged"
