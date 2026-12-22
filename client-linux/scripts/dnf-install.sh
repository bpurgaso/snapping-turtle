#!/usr/bin/env bash
# dnf install with a bounded retry, for CI and the release workflow.
#
# On 2026-12-21 most runs of the client-linux job sat in `dnf install` (the
# prerequisites step and the RPM-install step alike) until cancelled by hand.
# The log of one such run shows the pattern: dependencies resolved, then
# nothing — and a plain retry on the same runner stalled the same way three
# times, while the same commit on a fresh runner finished in seconds. That is
# a mirror that keeps the connection open and trickles: dnf's default floor
# (minrate 1000 B/s over 30 s) never trips, and from one runner dnf picks the
# same mirror again. So two things, in this order of importance:
#
#   - a real speed floor (MINRATE over LOW_SPEED_SECONDS), so dnf itself
#     drops a slow mirror and moves to the next one in the metalink;
#   - a bounded retry around the whole command as the backstop.
#
# Progress is printed (no -q) so a future stall shows where it stopped.
#
# This is a retry, not a bypass: every attempt is the same command, an
# attempt that does not finish inside the limit is killed, and when all of
# them fail the step fails with dnf's own exit status.
#
#   scripts/dnf-install.sh <package-or-rpm>...
set -euo pipefail

ATTEMPTS=${DNF_ATTEMPTS:-3}
LIMIT_SECONDS=${DNF_ATTEMPT_SECONDS:-240}
MINRATE=${DNF_MINRATE:-200k}
LOW_SPEED_SECONDS=${DNF_LOW_SPEED_SECONDS:-15}

status=1
for attempt in $(seq 1 "$ATTEMPTS"); do
  status=0
  timeout --kill-after=15 "$LIMIT_SECONDS" dnf -y \
    --setopt=minrate="$MINRATE" --setopt=timeout="$LOW_SPEED_SECONDS" \
    install "$@" || status=$?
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
