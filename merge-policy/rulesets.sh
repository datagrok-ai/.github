#!/usr/bin/env bash
# Compare a ruleset file with the live ruleset of the same name, or apply it.
#   rulesets.sh diff     <owner/repo> <file.json>
#   rulesets.sh apply    <owner/repo> <file.json> --yes-change-<repo>
#   rulesets.sh live     <owner/repo>              every rule that guards the default branch today
#   rulesets.sh bypasses <owner/repo> [day|week|month]   merges and pushes that bypassed a rule
# Files that require the merge-policy check need MERGE_POLICY_APP_ID: the id of the GitHub App that posts it.
set -euo pipefail
cmd=${1:?command}; repo=${2:?owner/repo}

desired() {
  if grep -q MERGE_POLICY_APP_ID "$1"; then
    : "${MERGE_POLICY_APP_ID:?set MERGE_POLICY_APP_ID to the id of the App that posts merge-policy}"
    sed "s/\"MERGE_POLICY_APP_ID\"/$MERGE_POLICY_APP_ID/" "$1"
  else
    cat "$1"
  fi
}
# Only what a file sets, in a stable order: ids, dates and links are not compared.
normal() { jq -S '{name, target, enforcement, conditions, bypass_actors: (.bypass_actors // [] | sort_by(.actor_type)), rules: (.rules | sort_by(.type))}'; }
live_id() { gh api "repos/$repo/rulesets" --jq ".[] | select(.name == \"$1\") | .id"; }

case $cmd in
  diff|apply)
    file=${3:?file}
    want=$(desired "$file"); name=$(jq -r .name <<<"$want")
    id=$(live_id "$name")
    if [ -n "$id" ]; then have=$(gh api "repos/$repo/rulesets/$id"); else have='{"rules": []}'; fi
    echo "$repo: ruleset \"$name\" ${id:+is live as $id}${id:-does not exist yet}"
    if diff -u --label live <(normal <<<"$have") --label "$file" <(normal <<<"$want"); then
      echo "No difference"; exit 0
    fi
    [ "$cmd" = apply ] || exit 0
    [ "${4:-}" = "--yes-change-${repo#*/}" ] || { echo "Not applied: pass --yes-change-${repo#*/}"; exit 1; }
    if [ -n "$id" ]; then gh api -X PUT "repos/$repo/rulesets/$id" --input - <<<"$want" --jq '"updated \(.id): \(.enforcement)"'
    else gh api -X POST "repos/$repo/rulesets" --input - <<<"$want" --jq '"created \(.id): \(.enforcement)"'; fi
    ;;
  live)
    gh api "repos/$repo/rulesets?includes_parents=true" --jq '.[] | "ruleset \(.id) \(.source_type) \(.enforcement) \(.name)"'
    branch=$(gh api "repos/$repo" --jq .default_branch)
    gh api "repos/$repo/rules/branches/$branch" --jq '.[] | "  \(.type) from \(.ruleset_id)"'
    if classic=$(gh api "repos/$repo/branches/$branch/protection" 2>/dev/null); then
      jq -r '"classic protection: enforce_admins=\(.enforce_admins.enabled) reviews=\(.required_pull_request_reviews != null) checks=\(.required_status_checks != null)"' <<<"$classic"
    else echo "classic protection: none"; fi
    gh api "repos/$repo/actions/permissions/workflow" --jq '"workflow token may approve pull requests: \(.can_approve_pull_request_reviews)"'
    ;;
  bypasses)
    gh api --paginate "repos/$repo/rulesets/rule-suites?rule_suite_result=bypass&time_period=${3:-month}" \
      --jq '.[] | "\(.pushed_at) \(.actor_name) \(.ref) \(.after_sha[0:7]) https://github.com/'"$repo"'/commit/\(.after_sha)"'
    ;;
  *) echo "unknown command $cmd"; exit 1 ;;
esac
