#!/usr/bin/env bash
# Post-deploy smoke probe: a few cheap requests that show a deployment is up and serving the expected build.
#
# Usage:
#   scripts/smoke.sh [--commit <sha>] [--no-reader] <reader-base-url>
#
#   <reader-base-url>  Where the Reader is served, e.g. https://reader.example.org (required unless --no-reader).
#   --commit <sha>     The commit the Reader's /version.json must report: equal to <sha>, or starting with it when
#                      <sha> is a shorter prefix of at least 7 characters (never the other way round). The Reader API
#                      facade, core and coverage must report it too, each when its URL is set below; probe parts that
#                      run another release in a run of their own.
#   --no-reader        Skip the Reader checks (the component checks below still run).
#
# Environment (all optional; a component check runs only when its URL is set):
#   SMOKE_CURL                 The curl command used for every request, split on spaces (default: curl). To probe
#                              from inside a container's network namespace:
#                              SMOKE_CURL="docker run --rm --network container:NAME IMAGE".
#   SMOKE_TIMEOUT              Seconds allowed per request (default 10); the public map nodes check always uses 2.
#   SMOKE_READER_BACKEND_URL   Reader API: GET /api/reader/v1/health is 200 with status "ok", and GET
#                              /api/reader/v1/session answers 401 without a session. With --commit, the health answer's
#                              facade_commit must match (a proxy that forwards only the API does not show /version).
#   SMOKE_ALLOW_DEGRADED=1     Also accept status "degraded" from that health route.
#   SMOKE_CORE_URL             GET /healthz and GET /readyz are 200. With --commit, GET /version must name it.
#   SMOKE_PUBLIC_MAP_URL       GET /api/public/v1/nodes answers within 2 seconds with 200 and {"nodes": [...]}.
#   SMOKE_PUBLIC_MAP_OFF=1     Accept 404 from that route (the feed is switched off).
#   SMOKE_CAPTURE_URL, SMOKE_PROCESSING_URL, SMOKE_COVERAGE_URL, SMOKE_CONNECTOR_URL
#                              GET /healthz is 200. With --commit, coverage's GET /version must name it.
#
# Reader checks: reader-index (GET / is 200 and holds a <script tag), reader-sw (GET /sw.js is 200 and not empty),
# reader-version (GET /version.json is 200 JSON with a non-null "commit", matching --commit when given).
# Checks run in this order: reader, reader-backend, core, public-map, capture, processing, coverage, connector.
#
# Output: "ok <check>" per passing check; on the first failure one line "smoke: FAIL <check>: <detail>" and exit 1
# (nothing after it runs). On success the last line is "smoke: ok (<N> checks)" and the exit status is 0.
# A usage error prints the usage to stderr and exits 2.

usage() {
  echo "usage: scripts/smoke.sh [--commit <sha>] [--no-reader] <reader-base-url>" >&2
  exit 2
}

want_commit=""
reader=1
base=""
while [ $# -gt 0 ]; do
  case $1 in
    --commit) [ $# -ge 2 ] || usage; want_commit=$2; [ ${#want_commit} -ge 7 ] || usage; shift 2 ;;
    --no-reader) reader=0; shift ;;
    -h|--help) usage ;;
    -*) usage ;;
    *) [ -z "$base" ] || usage; base=$1; shift ;;
  esac
done
if [ "$reader" = 1 ] && [ -z "$base" ]; then usage; fi
base=${base%/}

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
read -r -a curl_cmd <<<"${SMOKE_CURL:-curl}"
timeout_s=${SMOKE_TIMEOUT:-10}
count=0
status=""

fail() { # check detail
  printf 'smoke: FAIL %s: %s\n' "$1" "$2"
  exit 1
}

passed() { count=$((count + 1)); printf 'ok %s\n' "$1"; }

# get URL SECONDS: sets $status, leaves the body in $tmp
# The body comes over stdout, never through -o: with SMOKE_CURL running curl in a container, a file curl wrote
# would land inside that container, not on this host. The status code follows the body on its own last line.
get() {
  : >"$tmp"
  local out
  if out=$("${curl_cmd[@]}" -sS -w '\n%{http_code}' --max-time "$2" "$1" 2>"$tmp.err"); then
    status=${out##*$'\n'}
    printf '%s' "${out%$'\n'*}" >"$tmp"
  else
    status="request failed: $(head -c 200 "$tmp.err" | tr '\n' ' ')"
  fi
  rm -f "$tmp.err"
}

# expect_status CHECK URL WANT [SECONDS]
expect_status() {
  get "$2" "${4:-$timeout_s}"
  [ "$status" = "$3" ] || fail "$1" "$2 answered $status, wanted $3"
}

bodyhint() { printf 'body is not the expected JSON: %s' "$(head -c 200 "$tmp" | tr '\n' ' ')"; }

# json EXPR: evaluates a python expression on the parsed body ($tmp) as `d` and prints its value;
# fails when the body is not JSON or the expression raises.
json() {
  python3 - "$tmp" "$1" <<'PY' 2>/dev/null
import json, sys
d = json.load(open(sys.argv[1]))
print(eval(sys.argv[2]))
PY
}

# same_commit CHECK MEMBER: with --commit, the string MEMBER of the JSON body in $tmp must start with it.
same_commit() {
  local served
  served=$(json "d[\"$2\"] if isinstance(d, dict) and isinstance(d.get(\"$2\"), str) else \"\"") || fail "$1" "$(bodyhint)"
  [ -n "$served" ] || fail "$1" "no $2 in $(head -c 200 "$tmp" | tr '\n' ' ')"
  case $served in
    "$want_commit"*) ;;
    *) fail "$1" "serves commit $served, wanted $want_commit" ;;
  esac
}

# version_check NAME URL: with --commit only, URL/version must answer 200 and name that commit.
version_check() {
  [ -n "$want_commit" ] || return 0
  expect_status "$1-version" "${2%/}/version" 200
  same_commit "$1-version" commit
  passed "$1-version"
}

if [ "$reader" = 1 ]; then
  expect_status reader-index "$base/" 200
  grep -q '<script' "$tmp" || fail reader-index "no <script tag in the index page"
  passed reader-index

  expect_status reader-sw "$base/sw.js" 200
  [ -s "$tmp" ] || fail reader-sw "empty body"
  passed reader-sw

  expect_status reader-version "$base/version.json" 200
  served=$(json 'd["commit"] if isinstance(d, dict) and isinstance(d.get("commit"), str) and d["commit"] else ""') ||
    fail reader-version "$(bodyhint)"
  [ -n "$served" ] || fail reader-version "no commit in $(head -c 200 "$tmp" | tr '\n' ' ')"
  if [ -n "$want_commit" ]; then
    case $served in
      "$want_commit"*) ;;
      *) fail reader-version "serves commit $served, wanted $want_commit" ;;
    esac
  fi
  passed reader-version
fi

if [ -n "${SMOKE_READER_BACKEND_URL:-}" ]; then
  u=${SMOKE_READER_BACKEND_URL%/}/api/reader/v1
  expect_status reader-backend-health "$u/health" 200
  st=$(json 'd["status"]') || fail reader-backend-health "$(bodyhint)"
  if [ "$st" != ok ] && ! { [ "${SMOKE_ALLOW_DEGRADED:-}" = 1 ] && [ "$st" = degraded ]; }; then
    fail reader-backend-health "status is $st"
  fi
  passed reader-backend-health
  if [ -n "$want_commit" ]; then
    same_commit reader-backend-version facade_commit
    passed reader-backend-version
  fi
  expect_status reader-backend-session "$u/session" 401
  passed reader-backend-session
fi

if [ -n "${SMOKE_CORE_URL:-}" ]; then
  expect_status core-healthz "${SMOKE_CORE_URL%/}/healthz" 200
  passed core-healthz
  expect_status core-readyz "${SMOKE_CORE_URL%/}/readyz" 200
  passed core-readyz
  version_check core "$SMOKE_CORE_URL"
fi

if [ -n "${SMOKE_PUBLIC_MAP_URL:-}" ]; then
  get "${SMOKE_PUBLIC_MAP_URL%/}/api/public/v1/nodes" 2
  if [ "$status" = 404 ] && [ "${SMOKE_PUBLIC_MAP_OFF:-}" = 1 ]; then
    :
  else
    [ "$status" = 200 ] || fail public-map-nodes "answered $status within 2 s, wanted 200"
    isl=$(json 'isinstance(d, dict) and isinstance(d.get("nodes"), list)') || fail public-map-nodes "$(bodyhint)"
    [ "$isl" = True ] || fail public-map-nodes "\"nodes\" is not a list"
  fi
  passed public-map-nodes
fi

for pair in "capture:SMOKE_CAPTURE_URL" "processing:SMOKE_PROCESSING_URL" \
            "coverage:SMOKE_COVERAGE_URL" "connector:SMOKE_CONNECTOR_URL"; do
  name=${pair%%:*}
  var=${pair#*:}
  url=${!var:-}
  if [ -n "$url" ]; then
    expect_status "$name-healthz" "${url%/}/healthz" 200
    passed "$name-healthz"
    if [ "$name" = coverage ]; then version_check coverage "$url"; fi
  fi
done

printf 'smoke: ok (%s checks)\n' "$count"
