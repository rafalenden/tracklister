#!/usr/bin/env bash
# Starts a run on GitHub again if it never got a Mac. GitHub has too few of them and gives up
# after 15 minutes. Such a run has not done anything yet. One that failed for another reason,
# or that somebody cancelled, is left alone. For the workflow "Retry".
#
#   scripts/retry.sh <run id> [--dry-run]
#   scripts/retry.sh --tidy     removes the finished runs of that workflow from the list
set -euo pipefail

run=$1
most=${MOST_ATTEMPTS:-20} # some five hours; GitHub allows 50
repo=${GITHUB_REPOSITORY:-rafalenden/tracklister}
say() { tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}" <<< "$1"; }

if [ "$run" = --tidy ]; then
  # The one that this is running in has not finished, so it stays.
  old=$(gh run list --repo "$repo" --workflow retry.yml --status completed --limit 100 --json databaseId --jq '.[].databaseId')
  for id in $old; do gh run delete "$id" --repo "$repo" || true; done
  exit 0
fi

read -r attempt workflow < <(gh api "repos/$repo/actions/runs/$run" --jq '"\(.run_attempt) \(.workflow_id)"')

without=0
jobs=$(gh api "repos/$repo/actions/runs/$run/jobs" --jq '.jobs[] | select(.conclusion == "cancelled") | .id')
for job in $jobs; do
  notes=$(gh api "repos/$repo/check-runs/$job/annotations" --jq '.[].message')
  if grep -q 'not acquired by Runner' <<< "$notes"; then without=1; fi
done
if [ "$without" = 0 ]; then
  say "Not started again: a missing Mac was not the reason."
  exit 0
fi

# A newer run has the newer code, and the older one would only take its Mac.
newest=$(gh api "repos/$repo/actions/workflows/$workflow/runs?per_page=1" --jq '.workflow_runs[0].id')
if [ "$newest" != "$run" ]; then
  say "Not started again: there is a newer run."
  exit 0
fi
if [ "$attempt" -ge "$most" ]; then
  say "Not started again: GitHub had no Mac for $attempt attempts. Start it by hand later."
  exit 0
fi

if [ "${2:-}" = --dry-run ]; then
  say "Would start attempt $((attempt + 1)) of $most."
else
  gh api --method POST "repos/$repo/actions/runs/$run/rerun" > /dev/null
  say "GitHub had no Mac. Started attempt $((attempt + 1)) of $most."
fi
