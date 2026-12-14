# Docker helpers for CI steps that may themselves run inside a container (the forge's docker runner talks to a
# daemon outside the job container): that daemon cannot see the job's workspace, so a bind mount of "$PWD/..."
# fails, and a port published with -p lands on the daemon's host, not on the job's 127.0.0.1. These helpers work
# the same on a hosted VM runner. Source this file; it defines functions only.

CURL_IMAGE=curlimages/curl:8.17.0@sha256:935d9100e9ba842cdb060de42472c7ca90cfe9a7c96e4dacb55e79e560b3ff40

# vol_from NAME SRC[:DEST]...
# A fresh named volume holding copies of the given files or directories (DEST defaults to SRC's basename).
# Mount it read-only where the bind mount used to go: -v NAME:/etc/mecon:ro
vol_from() {
  _v=$1; shift
  docker volume rm -f "$_v" >/dev/null 2>&1 || true
  docker volume create "$_v" >/dev/null
  _c=$(docker create -v "$_v:/v" "$CURL_IMAGE")
  for _spec in "$@"; do
    _src=${_spec%%:*}; _dst=${_spec#*:}
    [ "$_dst" = "$_spec" ] && _dst=$(basename "$_src")
    docker cp "$_src" "$_c:/v/$_dst" || { docker rm "$_c" >/dev/null; return 1; }
  done
  docker rm "$_c" >/dev/null
}

# probe NAME CURL-ARGS...
# Run curl inside the network namespace of the running container NAME, so http://127.0.0.1:<its port>/ is it.
probe() {
  _n=$1; shift
  docker run --rm --network "container:$_n" "$CURL_IMAGE" "$@"
}

# wait_http NAME URL [TRIES]
# Wait until NAME answers URL with any HTTP status (one try per second).
wait_http() {
  for _ in $(seq "${3:-30}"); do
    probe "$1" -s -o /dev/null "$2" && return 0
    sleep 1
  done
  return 1
}
