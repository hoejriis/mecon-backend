#!/usr/bin/env bash
# Seeds the running throwaway stack (deploy/throwaway/README.md) and writes what a test needs to use it:
#   deploy/throwaway/out/.env     origin, a user's session cookie, an agent token, the fleet's and the device's ids
#   deploy/throwaway/out/ca.pem   the CA to trust for the origin
# Both are valid for this stack only. Running it again writes the same stack's files again and seeds nothing twice.
set -euo pipefail

here=$(cd "$(dirname "$0")/../deploy/throwaway" && pwd)
compose=(docker compose -f "$here/compose.yml")
out=$here/out
umask 077
mkdir -p "$out"
tmp=$(mktemp -d "$out/.new.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

"${compose[@]}" run --rm --no-deps -T seed > "$tmp/.env"
"${compose[@]}" exec -T reader cat /stack/reader/ca.pem > "$tmp/ca.pem"
printf 'THROWAWAY_CA_FILE="%s"\n' "$out/ca.pem" >> "$tmp/.env"
mv -f "$tmp/ca.pem" "$tmp/.env" "$out/"
echo "seeded: $out/.env" >&2
