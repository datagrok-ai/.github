#!/usr/bin/env bash
# Stage 1 report: what stage 2 would have blocked among the last N merged pull requests of each repository.
#   baseline.sh [N] [owner/repo ...]        default: 100 of datagrok-ai/core, public, private
# A pull request counts as approved when someone other than its author left an APPROVED review; its checks count
# as not green when any check of the head commit is neither success, neutral nor skipped. Direct pushes are not
# pull requests: the README counts those.
set -euo pipefail
n=${1:-100}; shift || true
[ $# -gt 0 ] || set -- datagrok-ai/core datagrok-ai/public datagrok-ai/private
# shellcheck disable=SC2016  # jq program
REPORT='length as $all
  | [.[] | .author.login as $a | {
      self: (.mergedBy.login == $a),
      approved: any(.reviews[]; .state == "APPROVED" and .author.login != $a),
      none: ((.statusCheckRollup // []) | length == 0),
      red: ((.statusCheckRollup // []) | any(.[]; (.conclusion // .state) as $c
        | $c != "SUCCESS" and $c != "NEUTRAL" and $c != "SKIPPED")) }]
  | "\($all) merged: \(map(select(.self)) | length) merged by their author, \(map(select(.approved)) | length) approved by someone else, \(map(select(.approved | not)) | length) not, \(map(select(.red)) | length) merged with a check not green, \(map(select(.none)) | length) with no check at all"'
for repo in "$@"; do
  printf '%s: ' "$repo"
  q=(pr list -R "$repo" --state merged -L "$n" --json "number,author,mergedBy,reviews,statusCheckRollup")
  { gh "${q[@]}" || { sleep 10; gh "${q[@]}"; }; } | jq -r "$REPORT"
done
