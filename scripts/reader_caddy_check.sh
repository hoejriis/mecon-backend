#!/bin/sh
# Serves a stub site with the Reader image's real Caddy configuration (deploy/Caddyfile and deploy/reader-headers.caddy)
# and checks what the image's own smoke test checked, without a Docker daemon: `/` answers 200 with the strict
# `default-src 'self'` Content-Security-Policy and `X-Content-Type-Options: nosniff`, and an app route falls back to
# index.html. CI runs it inside the Caddy image the Reader image is built from (a step container pinned by digest), so
# the Caddy version is the image's. POSIX sh and busybox wget, both in that image.
#
#     sh scripts/reader_caddy_check.sh        (needs caddy and wget on PATH; exits 0 when every check passes)
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
t=$(mktemp -d)
pid=
cleanup() { [ -n "$pid" ] && kill "$pid" 2>/dev/null; rm -rf "$t"; }
trap cleanup EXIT

mkdir -p "$t/srv" "$t/etc" "$t/data" "$t/config"
printf '<!doctype html><title>reader stub</title>\n' > "$t/srv/index.html"
cp "$repo/deploy/reader-headers.caddy" "$t/etc/reader-headers.caddy"
# The image copies both files to /etc/caddy and the app to /srv; here they live in the temporary directory.
sed -e "s#^import /etc/caddy/reader-headers.caddy\$#import $t/etc/reader-headers.caddy#" \
    -e "s#root \* /srv\$#root * $t/srv#" "$repo/deploy/Caddyfile" > "$t/etc/Caddyfile"
grep -q "^import $t/etc/reader-headers.caddy\$" "$t/etc/Caddyfile" || { echo "the Caddyfile's import line changed" >&2; exit 1; }
grep -q "root \* $t/srv\$" "$t/etc/Caddyfile" || { echo "the Caddyfile's root line changed" >&2; exit 1; }

export XDG_DATA_HOME="$t/data" XDG_CONFIG_HOME="$t/config"
caddy validate --config "$t/etc/Caddyfile" --adapter caddyfile
# The Caddyfile turns the admin API off, so `caddy stop` cannot work: run it in the background and kill it.
caddy run --config "$t/etc/Caddyfile" --adapter caddyfile > "$t/caddy.log" 2>&1 &
pid=$!

up=
for _ in $(seq 1 30); do
  if wget -q -O /dev/null http://127.0.0.1:8080/ 2>/dev/null; then up=1; break; fi
  sleep 1
done
[ -n "$up" ] || { echo "Caddy did not answer on :8080" >&2; cat "$t/caddy.log" >&2; exit 1; }

fail=0
check() {  # path, then grep -i patterns the response headers must each match
  path=$1; shift
  wget -S -O /dev/null "http://127.0.0.1:8080$path" 2> "$t/h.txt" || true
  for want in "$@"; do
    if ! grep -qiE "$want" "$t/h.txt"; then echo "FAIL $path: no header line matching: $want" >&2; fail=1; fi
  done
}
check / '^ *HTTP/1\.1 200' "^ *content-security-policy: default-src 'self'; " '^ *x-content-type-options: nosniff'
check /chats '^ *HTTP/1\.1 200' "^ *content-security-policy: default-src 'self'; " '^ *x-content-type-options: nosniff'
# The strict policy, not the widened one: no endpoint origins are configured here.
if grep -qiE '^ *content-security-policy:.*frame-src' "$t/h.txt"; then echo "FAIL: the widened policy applied" >&2; fail=1; fi
[ "$fail" = 0 ] || { cat "$t/h.txt" >&2; exit 1; }
echo "reader caddy check: / and /chats answer 200 with the strict CSP and nosniff"
