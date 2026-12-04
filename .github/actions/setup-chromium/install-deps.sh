#!/usr/bin/env bash
# Installs Chromium's system packages (Linux). An apt mirror can stall for the whole job, so
# each attempt is bounded and retried rather than left to hang.
set -uo pipefail
for attempt in 1 2 3; do
  if timeout --kill-after=15 300 pnpm --dir examples/tv-app exec playwright install-deps chromium; then
    exit 0
  fi
  echo "::warning::installing Chromium's system packages failed or stalled (attempt $attempt of 3)"
  sleep 5
done
exit 1
