#!/usr/bin/env bash
# dnf install with a bounded retry, for CI and the release workflow.
#
# A Fedora mirror that accepts the connection and then stalls leaves
# `dnf install` sitting until the job's own timeout: on 2026-12-21 that
# happened on most runs of the client-linux job (the prerequisites step and
# the RPM-install step alike), each needing a manual cancel + re-run. dnf
# picks a mirror per attempt, so a fresh attempt is the cure.
#
# This is a retry, not a bypass: every attempt is the same command, an
# attempt that does not finish inside the limit is killed, and when all of
# them fail the step fails with dnf's own exit status.
#
#   scripts/dnf-install.sh <package-or-rpm>...
set -euo pipefail

ATTEMPTS=${DNF_ATTEMPTS:-3}
LIMIT_SECONDS=${DNF_ATTEMPT_SECONDS:-240}

status=1
for attempt in $(seq 1 "$ATTEMPTS"); do
  status=0
  timeout --kill-after=15 "$LIMIT_SECONDS" dnf -y -q install "$@" || status=$?
  [ "$status" -eq 0 ] && exit 0
  if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
    echo "dnf-install: attempt $attempt/$ATTEMPTS stalled past ${LIMIT_SECONDS}s and was stopped" >&2
  else
    echo "dnf-install: attempt $attempt/$ATTEMPTS failed with status $status" >&2
  fi
  # A killed transaction can leave partial metadata behind; start the next attempt clean.
  dnf -q clean all >/dev/null 2>&1 || true
done
exit "$status"
