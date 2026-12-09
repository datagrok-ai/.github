#!/usr/bin/env bash
# One step of a serial merge queue for a repository without the native one. It never polls and never waits:
# a run reads the queue once, changes at most one pull request, and exits. GitHub's auto-merge does the merging.
# The queue: open pull requests against the default branch with auto-merge enabled, approved, not draft, from
# this repository; first enabled, first served.
#   merge-queue.sh                    act on $GH_REPO with $GH_TOKEN
#   merge-queue.sh --record           print the state the decision is taken from, as JSON
#   merge-queue.sh --dry-run [file]   print the decision for $GH_REPO or for a recorded state; change nothing
# Decision lines are action|number|head|detail: every `eject`, then the first of `update`, `wait`, `merge`.
set -euo pipefail
shopt -s inherit_errexit 2>/dev/null || true  # bash 4.4+; the code below does not depend on it
GH=${GH:-gh}
fail() { echo "::error::$*" >&2; exit 1; }
g() { "$GH" "$@" || { sleep "${RETRY_SLEEP:-5}"; "$GH" "$@"; }; }  # every call is tried twice

# shellcheck disable=SC2016  # jq programs
QUEUE='[.[] | select(.baseRefName == $base and .autoMergeRequest != null and .reviewDecision == "APPROVED"
  and (.isDraft or .isCrossRepository | not))] | sort_by(.autoMergeRequest.enabledAt, .number)'
# shellcheck disable=SC2016
PLAN='.base as $base | .prs | '"$QUEUE"' | .[] | (.checks // []) as $c
  | ([$c[] | select(.bucket == "fail" or .bucket == "cancel") | .name] | join(", ")) as $bad
  | (if .mergeable == "CONFLICTING" then ["eject", "it conflicts with \($base)"]
     elif $bad != "" then ["eject", "a required check failed: \($bad)"]
     elif .behind > 0 then ["update", "-"]
     elif ($c | length) == 0 or any($c[]; .bucket == "pending") then ["wait", "-"]
     else ["merge", (.autoMergeRequest.mergeMethod | ascii_downcase)] end) as $a
  | [$a[0], .number, .headRefOid, $a[1]] | join("|")'

# Sets STATE. Everything is read before anything is written: a failure here leaves the repository as it was.
# Not to be called as $(state): bash switches `set -e` off inside a command substitution.
state() {
  local base prs n sha behind checks extra='{}'
  base=$(g api "repos/$GH_REPO" --jq .default_branch)
  prs=$(g pr list --base "$base" --state open -L 1000 \
    --json number,isDraft,isCrossRepository,reviewDecision,autoMergeRequest,mergeable,headRefOid,baseRefName)
  while read -r n sha; do
    behind=$(g api "repos/$GH_REPO/compare/$base...$sha" --jq .behind_by)
    checks=$("$GH" pr checks "$n" --required --json name,bucket 2>&1) ||
      checks=$(sleep "${RETRY_SLEEP:-5}"; "$GH" pr checks "$n" --required --json name,bucket 2>&1) || case $checks in
      *'checks reported on the'*) checks='[]' ;;
      *) fail "#$n: cannot read the required checks: $checks" ;;
    esac
    extra=$(jq -c --arg n "$n" --argjson b "$behind" --argjson c "$checks" '.[$n] = {behind: $b, checks: $c}' <<<"$extra")
  done < <(jq -r --arg base "$base" "$QUEUE"' | .[] | "\(.number) \(.headRefOid)"' <<<"$prs")
  STATE=$(jq -n --arg base "$base" --argjson prs "$prs" --argjson x "$extra" '{base: $base, prs: [$prs[] | . + ($x["\(.number)"] // {})]}')
}

# One comment for a head commit, then out of the queue. Run again after a failure, it does not comment twice.
eject() {
  local n=$1 mark="<!-- merge-queue $2 -->" body
  body="Removed from the merge queue: $3. Fix it and enable auto-merge again. $mark"
  said() {
    local c
    c=$(g pr view "$n" --json comments --jq "any(.comments[]; .body | contains(\"$mark\"))") || fail "#$n: cannot read its comments"
    [ "$c" = true ]
  }
  said || "$GH" pr comment "$n" --body "$body" >/dev/null || { sleep "${RETRY_SLEEP:-5}"; said || "$GH" pr comment "$n" --body "$body" >/dev/null; }
  g pr merge "$n" --disable-auto >/dev/null
  echo "::warning::#$n removed from the queue: $3"
}

run() {
  local act n sha why out now
  while IFS='|' read -r -u 3 act n sha why; do
    case $act in
      eject) eject "$n" "$sha" "$why" ;;
      update)
        if out=$(g api -X PUT "repos/$GH_REPO/pulls/$n/update-branch" -f expected_head_sha="$sha" 2>&1); then
          echo "#$n updated from the base branch: its checks run on the result and GitHub merges it"; return
        fi
        case $out in
          *onflict*) eject "$n" "$sha" "it conflicts with the base branch" ;;
          *) fail "#$n: the update from the base branch failed: $out" ;;
        esac ;;
      wait) echo "#$n is up to date and its required checks are running"; return ;;
      merge) # Up to date, approved and green, and still open: auto-merge did not fire. Merge under the same rules.
        if out=$(g pr merge "$n" "--$why" --match-head-commit "$sha" 2>&1); then echo "#$n merged"; return; fi
        now=$(g pr view "$n" --json state --jq .state)
        [ "$now" != MERGED ] || { echo "#$n merged"; return; }
        eject "$n" "$sha" "it is approved, green and up to date, and GitHub refuses to merge it: ${out%%$'\n'*}" ;;
    esac
  done 3<<<"$1"
  echo "No pull request to update or merge"
}

case ${1:-} in
  --record) state; echo "$STATE" ;;
  --dry-run) if [ -n "${2:-}" ]; then STATE=$(cat "$2"); else state; fi
    jq -r "$PLAN" <<<"$STATE" | awk -F'|' '{ print } $1 != "eject" { exit }' ;;
  '') state; p=$(jq -r "$PLAN" <<<"$STATE"); run "$p" ;;
  *) fail "unknown argument $1" ;;
esac
