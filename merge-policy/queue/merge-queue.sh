#!/usr/bin/env bash
# Serial merge queue for a repository without the native one.
# The queue is the open pull requests with auto-merge enabled, oldest first. GitHub itself merges, under the
# branch rules; this script only brings the first pull request up to date, lets CI run on it and removes
# the ones that cannot merge. Needs GH_TOKEN, GH_REPO.
set -euo pipefail
BASE=${BASE:-master}
TIMEOUT=${TIMEOUT:-1800}

eject() {
  gh pr merge "$1" --disable-auto
  gh pr comment "$1" --body "Removed from the merge queue: $2. Enable auto-merge again to re-queue."
  echo "::warning::#$1 removed: $2"
}

while :; do
  pr=$(gh pr list --base "$BASE" --json number,isDraft,isCrossRepository,reviewDecision,autoMergeRequest --jq '
    [.[] | select(.autoMergeRequest != null and (.isDraft or .isCrossRepository | not)
      and (.reviewDecision == "APPROVED" or .reviewDecision == ""))]
    | sort_by(.autoMergeRequest.enabledAt) | .[0].number // empty')
  [ -n "$pr" ] || { echo "Queue is empty"; exit 0; }
  read -r head branch mergeable < <(gh pr view "$pr" --json headRefOid,headRefName,mergeable \
    --jq '"\(.headRefOid) \(.headRefName) \(.mergeable)"')
  echo "#$pr at $head"
  if [ "$mergeable" = CONFLICTING ]; then eject "$pr" "it conflicts with $BASE"; continue; fi

  if [ "$(gh api "repos/$GH_REPO/compare/$BASE...$head" --jq .behind_by)" -gt 0 ]; then
    if ! gh api -X PUT "repos/$GH_REPO/pulls/$pr/update-branch" -f expected_head_sha="$head" --silent; then
      eject "$pr" "it could not be updated from $BASE"; continue
    fi
    new=$head
    for _ in $(seq 30); do
      sleep 2
      new=$(gh pr view "$pr" --json headRefOid --jq .headRefOid)
      [ "$new" = "$head" ] || break
    done
    if [ "$new" = "$head" ]; then eject "$pr" "the update from $BASE did not complete"; continue; fi
    head=$new
    echo "#$pr updated to $head"
    # Runs started by a bot's push wait for approval. The pull request's own commits already ran CI and the
    # rest is the base branch, so approve them.
    runs=
    for _ in $(seq 15); do
      sleep 4
      runs=$(gh api "repos/$GH_REPO/actions/runs?head_sha=$head&event=pull_request" \
        --jq '.workflow_runs[] | select(.conclusion == "action_required") | .id')
      [ -z "$runs" ] || break
    done
    for run in $runs; do gh api -X POST "repos/$GH_REPO/actions/runs/$run/approve" --silent; done
  fi

  reason="it did not merge within ${TIMEOUT}s (required checks still running or another requirement unmet)"
  deadline=$((SECONDS + TIMEOUT))
  while [ "$SECONDS" -lt "$deadline" ]; do
    sleep 10
    now=$(gh pr view "$pr" --json state,headRefOid,autoMergeRequest \
      --jq '"\(.state) \(.headRefOid) \(.autoMergeRequest != null)"')
    # Merged, closed, taken out of the queue or pushed to: look at the queue again.
    if [ "$now" != "OPEN $head true" ]; then echo "#$pr is now: $now"; reason=; break; fi
    failed=$(gh pr checks "$pr" --required --json name,bucket \
      --jq '[.[] | select(.bucket == "fail" or .bucket == "cancel") | .name] | join(", ")' 2>/dev/null || true)
    if [ -n "$failed" ]; then reason="required check failed on $BASE + this pull request: $failed"; break; fi
  done
  [ -z "$reason" ] || eject "$pr" "$reason"
done
