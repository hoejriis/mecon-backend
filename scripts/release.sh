#!/usr/bin/env bash
# Cut a release by hand from origin/main, under the same rules as the
# automatic tag except the 2-hour throttle: main's `gate` must be green at
# the commit and something must be unreleased. The version is the last tag
# with the third number raised, or a higher Release-As trailer.
#
#   scripts/release.sh          # show the decision, then tag and push on yes
#   scripts/release.sh --plan   # show the decision only
#
# FORGE_TOKEN, if set, is used to read commit statuses; the repository is
# public, so it is optional. The tag is pushed to `origin` with your own
# git credentials.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
git fetch --quiet --tags origin main
if [ "${1:-}" = "--plan" ]; then
  exec python3 scripts/release_next.py plan --manual
fi
python3 scripts/release_next.py plan --manual
read -r -p "Create and push this tag? [y/N] " answer
[ "$answer" = "y" ] || { echo "not tagged"; exit 1; }
exec python3 scripts/release_next.py tag --manual
