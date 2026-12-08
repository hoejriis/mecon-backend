#!/bin/sh
# Disk alarm and ingestion stop for the first block. Run every 5 minutes from cron or a systemd timer (runbook).
# Usage: disk-guard.sh [path]   (default /var/lib). Exit 0 below 70%, 1 at 70% or more (alarm), and above 90%
# it stops capture so the archive stops growing (processing and the feed keep running). Starting capture again is manual.
set -eu
path=${1:-/var/lib}
dir=$(cd "$(dirname "$0")" && pwd)
used=$(df -P "$path" | awk 'NR==2 {gsub("%","",$5); print $5}')
if [ "$used" -gt 90 ]; then
  echo "disk $path at ${used}%: stopping capture"
  docker compose --project-directory "$dir" stop capture
  exit 2
elif [ "$used" -ge 70 ]; then
  echo "disk $path at ${used}%: above the 70% alarm"
  exit 1
fi
echo "disk $path at ${used}%: ok"
