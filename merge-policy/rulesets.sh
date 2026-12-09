#!/usr/bin/env bash
# Compare a ruleset file with the live ruleset of the same name, and apply it only after the comparison was seen.
#   rulesets.sh diff     <owner/repo> <file.json>                 what apply would change, and the token that allows it
#   rulesets.sh apply    <owner/repo> <file.json> <token>         apply, if the live ruleset still is what diff showed
#   rulesets.sh disable  <owner/repo> <ruleset name> [<token>]    rollback: enforcement off; without a token, a dry run
#   rulesets.sh live     <owner/repo>                             every rule that guards the default branch today
#   rulesets.sh history  <owner/repo> <ruleset name>              who changed, disabled or enabled it, and when
#   rulesets.sh bypasses <owner/repo> [day|week|month]            pushes and merges that bypassed a rule, and the rule
# A file belongs to the repository in its _meta.repo; the sandboxes datagrok-ai/sdlc-sandbox-* take any file.
# Placeholders: MERGE_POLICY_APP_ID, JENKINS_APP_ID, BYPASS_TEAM_ID, MERGE_QUEUE_APP_ID (README, "Before stage 2").
# The script never deletes a ruleset. Sourced, it only defines the functions (test.sh).
set -euo pipefail
GH=${GH:-gh}
DATAGROKCI_APP=4595447
die() { echo "rulesets.sh: $*" >&2; exit 1; }

# File -> the JSON to send, on stdout. Refuses a file for another repository and any unset placeholder.
desired() {
  local repo=$1 file=$2 owner json p v
  owner=$(jq -er '._meta.repo' "$file") || die "$file has no _meta.repo"
  [ "$owner" = "$repo" ] || [[ $repo == datagrok-ai/sdlc-sandbox-* ]] || die "$file is for $owner, not $repo"
  json=$(jq -e 'del(._meta)' "$file") || die "$file is not JSON"
  v=$(jq -r '._meta.blocked_on // empty' "$file")
  [ -z "$v" ] || echo "::warning::$file is blocked on: $v" >&2
  for p in MERGE_POLICY_APP_ID JENKINS_APP_ID BYPASS_TEAM_ID MERGE_QUEUE_APP_ID; do
    grep -q "\"$p\"" <<<"$json" || continue
    v=${!p:-}
    [[ $v =~ ^[0-9]+$ ]] || die "$file needs $p: a numeric id (README, \"Before stage 2\")"
    json=$(jq -e --arg p "$p" --argjson v "$v" 'walk(if . == $p then $v else . end)' <<<"$json")
  done
  [ "${JENKINS_APP_ID:-}" != "$DATAGROKCI_APP" ] || die "JENKINS_APP_ID is the DatagrokCI App, whose key any workflow in public and help can read"
  printf '%s\n' "$json"
}

# Warnings and refusals that need the live organization: run before every apply.
preconditions() {
  local repo=$1 json=$2 vis repos
  if jq -e --argjson d "$DATAGROKCI_APP" 'any(.bypass_actors[]?; .actor_id == $d)' <<<"$json" >/dev/null; then
    # The DatagrokCI key must live only in an environment for the default branch (README, checklist step 2).
    if vis=$("$GH" api orgs/datagrok-ai/actions/secrets/DATAGROKCI_APP_KEY --jq .visibility 2>&1); then
      [ "$vis" = selected ] || die "DATAGROKCI_APP_KEY is an org secret visible to $vis repositories"
      repos=$("$GH" api --paginate orgs/datagrok-ai/actions/secrets/DATAGROKCI_APP_KEY/repositories --jq '.repositories[].name')
      ! grep -qxE 'public|help' <<<"$repos" || die "DATAGROKCI_APP_KEY is still an org secret of public or help"
    else
      [[ $vis == *"Not Found"* ]] || die "cannot read the org secret DATAGROKCI_APP_KEY: $vis"
    fi
    ! "$GH" api "repos/$repo/actions/secrets" --jq '.secrets[].name' | grep -qx DATAGROKCI_APP_KEY ||
      die "DATAGROKCI_APP_KEY is a repository secret of $repo"
  fi
  if jq -e 'any(.rules[]; .type == "merge_queue") and any(.rules[]; .parameters.required_status_checks[]?.context == "merge-policy")' \
    <<<"$json" >/dev/null; then
    echo "::warning::merge-policy is required with a merge queue: the gate must report on merge_group commits, or every group is ejected (README, contract)" >&2
  fi
}

# Only what a file sets, in a stable order: ids, dates and links are not compared.
normal() { jq -S '{name, target, enforcement, conditions, bypass_actors: (.bypass_actors // [] | sort_by(.actor_type, .actor_id)), rules: (.rules // [] | sort_by(.type))}'; }
token() { printf '%s\n%s\n%s\n' "$1" "$2" "$3" | shasum -a 256 | cut -c1-12; }  # repo, live, wanted

# The live ruleset of that exact name: its JSON, or {} when there is none. Two of the same name is an error.
live() {
  local ids n
  ids=$("$GH" api --paginate "repos/$1/rulesets" --jq ".[] | select(.name == \"$2\") | .id")
  n=$(grep -c . <<<"$ids" || true)
  case $n in
    0) echo '{}' ;;
    1) "$GH" api "repos/$1/rulesets/$ids" ;;
    *) die "$1 has $n rulesets named \"$2\": resolve by hand" ;;
  esac
}

main() {
  local cmd=${1:?command} repo=${2:?owner/repo} file want have id name tok d
  case $cmd in
    diff|apply)
      file=${3:?file}
      want=$(desired "$repo" "$file")
      preconditions "$repo" "$want"
      name=$(jq -r .name <<<"$want")
      have=$(live "$repo" "$name")
      id=$(jq -r '.id // empty' <<<"$have")
      tok=$(token "$repo" "$(normal <<<"$have")" "$(normal <<<"$want")")
      echo "$repo: ruleset \"$name\": ${id:-does not exist yet}"
      d=0; diff -u --label live <(normal <<<"$have") --label "$file" <(normal <<<"$want") || d=$?
      [ "$d" -le 1 ] || die "diff failed"
      [ "$d" = 1 ] || { echo "No difference"; return 0; }
      if [ "$cmd" = diff ]; then echo "To apply exactly this: rulesets.sh apply $repo $file $tok"; return 0; fi
      [ "${4:-}" = "$tok" ] || die "the live ruleset or the file is not what the token was given for: run diff again"
      if [ -n "$id" ]; then "$GH" api -X PUT "repos/$repo/rulesets/$id" --input - --jq '"updated \(.id): \(.enforcement)"' <<<"$want"
      else "$GH" api -X POST "repos/$repo/rulesets" --input - --jq '"created \(.id): \(.enforcement)"' <<<"$want"; fi
      ;;
    disable)
      name=${3:?ruleset name}
      have=$(live "$repo" "$name")
      id=$(jq -er '.id' <<<"$have") || die "$repo has no ruleset \"$name\""
      tok=$(token "$repo" "$(normal <<<"$have")" disabled)
      if [ "${4:-}" != "$tok" ]; then echo "$repo: would disable ruleset $id \"$name\". To do it: rulesets.sh disable $repo '$name' $tok"; return 0; fi
      "$GH" api -X PUT "repos/$repo/rulesets/$id" -f enforcement=disabled --jq '"disabled \(.id)"'
      ;;
    live)
      "$GH" api "repos/$repo/rulesets?includes_parents=true" --jq '.[] | "ruleset \(.id) \(.source_type) \(.enforcement) \(.name)"'
      d=$("$GH" api "repos/$repo" --jq .default_branch)
      "$GH" api "repos/$repo/rules/branches/$d" --jq '.[] | "  \(.type) from \(.ruleset_id)"'
      if have=$("$GH" api "repos/$repo/branches/$d/protection" 2>/dev/null); then
        jq -r '"classic protection: enforce_admins=\(.enforce_admins.enabled) reviews=\(.required_pull_request_reviews != null) checks=\(.required_status_checks != null)"' <<<"$have"
      else echo "classic protection: none"; fi
      ;;
    history)
      id=$(live "$repo" "${3:?ruleset name}" | jq -er .id) || die "$repo has no ruleset \"$3\""
      "$GH" api --paginate "repos/$repo/rulesets/$id/history" --jq '.[] | "\(.updated_at) version \(.version_id) by \(.actor.type) \(.actor.id)"'
      ;;
    bypasses)
      "$GH" api --paginate "repos/$repo/rulesets/rule-suites?rule_suite_result=bypass&time_period=${3:-month}" --jq '.[] | "\(.id) \(.pushed_at) \(.actor_name) \(.ref) \(.after_sha)"' |
        while read -r id at who ref sha; do
          d=$("$GH" api "repos/$repo/rulesets/rule-suites/$id" --jq '[.rule_evaluations[] | select(.result == "fail") | "\(.rule_type) (\(.rule_source.name))"] | join(", ")')
          echo "$at $who $ref https://github.com/$repo/commit/$sha bypassed: ${d:-?}"
        done
      ;;
    *) die "unknown command $cmd" ;;
  esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
