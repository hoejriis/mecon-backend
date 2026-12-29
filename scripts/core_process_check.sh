#!/usr/bin/env bash
# The core's start-up checks, as a plain process with no Docker daemon: the checks the core image's container smoke test
# made, minus what only a container shows (the image's user and entrypoint are checked from its tarball by
# core-image.yml; the read-only root and dropped capabilities are deploy settings).
#
#   - without a config file it refuses to serve and refuses --check-config;
#   - with the example config (its data directory moved to a fresh temporary one, loopback only) --check-config passes;
#   - it serves /healthz ok and /readyz ready, and `status` names an instance id;
#   - /version names the build from the environment, and scripts/smoke.sh --commit passes on it and fails on another;
#   - after a stop and a start on the same data directory the instance id is the same;
#   - `check`, `backup` and `restore-check` of that backup pass.
#
#     scripts/core_process_check.sh [PYTHON]   (PYTHON: an interpreter with mecon_core installed; default python3)
set -euo pipefail

py=${1:-python3}
repo=$(cd "$(dirname "$0")/.." && pwd)
t=$(mktemp -d)
pid=
# A free loopback port, so no other listener (a leftover core, a parallel job) can answer for ours.
port=${CORE_CHECK_PORT:-$("$py" -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')}
stop() { if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; pid=; fi; }
trap 'stop; echo "--- core log"; tail -50 "$t/core.log" 2>/dev/null || true; rm -rf "$t"' EXIT

# 1. No config: both the server and --check-config refuse.
export MECON_CORE_CONFIG="$t/absent.toml"
rc=0; timeout 20 "$py" -m mecon_core serve > "$t/noconf.log" 2>&1 || rc=$?
case $rc in 0|124) echo "serve without a config: exit $rc (it must refuse at once)" >&2; exit 1 ;; esac
grep -qF "no config file at $t/absent.toml" "$t/noconf.log" || { echo "serve without a config failed, but not over the missing config:" >&2; cat "$t/noconf.log" >&2; exit 1; }
if timeout 20 "$py" -m mecon_core --check-config > "$t/noconf-check.log" 2>&1; then echo "--check-config passed without a config" >&2; exit 1; fi

# 2. The example config, with a fresh data directory and a loopback port.
mkdir -m 700 "$t/data"
sed -e "s#^data_dir = \"/data\"\$#data_dir = \"$t/data\"#" -e 's#^host = "0.0.0.0"$#host = "127.0.0.1"#' \
    -e "s#^port = 8080\$#port = $port#" "$repo/core/config.example.toml" > "$t/config.toml"
grep -q "^data_dir = \"$t/data\"\$" "$t/config.toml" && grep -q '^host = "127.0.0.1"$' "$t/config.toml" \
  && grep -q "^port = $port\$" "$t/config.toml" \
  || { echo "the example config's data_dir, host or port line changed" >&2; exit 1; }
export MECON_CORE_CONFIG="$t/config.toml"
"$py" -m mecon_core --check-config

# What the image build stamps (core/Dockerfile).
export MECON_BUILD_VERSION=9.9.9 MECON_BUILD_COMMIT=0123456789abcdef MECON_BUILD_AT=2026-01-02T03:04:05Z

start() {
  "$py" -m mecon_core serve > "$t/core.log" 2>&1 &
  pid=$!
  for _ in $(seq 1 30); do
    # Our process must be alive both when the probe fails and when it answers: a probe answered while our core has
    # exited (on a bind error, say) came from some other listener.
    kill -0 "$pid" 2>/dev/null || { echo "the core exited" >&2; return 1; }
    if "$py" -c "import urllib.request,sys; urllib.request.urlopen('http://127.0.0.1:$port/healthz', timeout=2)" 2>/dev/null; then
      sleep 1; kill -0 "$pid" 2>/dev/null || { echo "/healthz answered, but our core has exited" >&2; return 1; }
      grep -q "ready on 127.0.0.1:$port," "$t/core.log" || { echo "/healthz answered, but our core never said it is ready on :$port" >&2; return 1; }
      return 0
    fi
    sleep 1
  done
  echo "no /healthz within 30 s" >&2; return 1
}
get() { "$py" -c "import urllib.request,sys; print(urllib.request.urlopen(sys.argv[1], timeout=5).read().decode())" "$1"; }
instance() { "$py" -m mecon_core status | "$py" -c 'import json,sys; print(json.load(sys.stdin)["instance_id"])'; }

# 3. Serves, ready, and names an instance.
start
get "http://127.0.0.1:$port/readyz" | grep -q '"status":"ready"'
get "http://127.0.0.1:$port/healthz" | grep -q '"status":"ok"'
get "http://127.0.0.1:$port/version" | grep -qF '"version":"9.9.9","commit":"0123456789abcdef","built_at":"2026-01-02T03:04:05Z"'
SMOKE_CORE_URL="http://127.0.0.1:$port" "$repo/scripts/smoke.sh" --no-reader --commit 0123456789
if SMOKE_CORE_URL="http://127.0.0.1:$port" "$repo/scripts/smoke.sh" --no-reader --commit fedcba9876 > "$t/smoke.out"; then
  echo "smoke.sh passed a core of another commit" >&2; exit 1
fi
grep -q '^smoke: FAIL core-version: ' "$t/smoke.out"
first=$(instance)
test -n "$first"

# 4. The same instance after a restart on the same data directory.
stop
start
second=$(instance)
test "$first" = "$second" || { echo "instance id changed across a restart: $first -> $second" >&2; exit 1; }

# 5. check, backup, restore-check.
"$py" -m mecon_core check
"$py" -m mecon_core backup "$t/data/backups-ci"
"$py" -m mecon_core restore-check "$t"/data/backups-ci/*/core.sqlite3
stop
echo "core process check: refuses without a config; serves ready; same instance $first after a restart; check, backup and restore-check pass"
