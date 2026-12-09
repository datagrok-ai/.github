#!/usr/bin/env bash
# Show and apply rulesets: diff|apply|disable|live|history|bypasses (README, "Commands"). Never deletes.
set -euo pipefail
GH=${GH:-gh}
DATAGROKCI_APP=4595447
die() { echo "rulesets.sh: $*" >&2; exit 1; }

# File -> the JSON to send, with the ids filled in.
desired() {
  local repo=$1 file=$2 owner json p v seen=' '
  owner=$(jq -er '._meta.repo' "$file") || die "$file has no _meta.repo"
  [ "$owner" = "$repo" ] || [[ $repo == datagrok-ai/sdlc-sandbox-* ]] || die "$file is for $owner, not $repo"
  json=$(jq -e 'del(._meta)' "$file") || die "$file is not JSON"
  v=$(jq -r '._meta.blocked_on // empty' "$file")
  [ -z "$v" ] || echo "::warning::$file is blocked on: $v" >&2
  for p in MERGE_POLICY_APP_ID JENKINS_APP_ID BYPASS_TEAM_ID MERGE_QUEUE_APP_ID; do
    grep -q "\"$p\"" <<<"$json" || continue
    v=${!p:-}
    [[ $v =~ ^[0-9]+$ ]] || die "$file needs $p: a numeric id (README, \"Before stage 2\")"
    v=$((10#$v))
    [ "$p" = BYPASS_TEAM_ID ] || [ "$v" != "$DATAGROKCI_APP" ] || die "$p is the DatagrokCI App, whose key any workflow in public and help can read"
    [[ $seen != *" $v "* ]] || die "$p repeats an id given to another placeholder: $v"
    seen+="$v "
    json=$(jq -e --arg p "$p" --argjson v "$v" 'walk(if . == $p then $v else . end)' <<<"$json")
  done
  printf '%s\n' "$json"
}

preconditions() {
  local repo=$1 json=$2 out names
  if jq -e --argjson d "$DATAGROKCI_APP" 'any(.bypass_actors[]?; .actor_id == $d)' <<<"$json" >/dev/null; then
    # The DatagrokCI key may live only in an environment (README, checklist step 2).
    if out=$("$GH" api orgs/datagrok-ai/actions/secrets/DATAGROKCI_APP_KEY 2>&1); then
      die "DATAGROKCI_APP_KEY is an org secret"
    fi
    [[ $out == *"Not Found"* ]] || die "cannot read the org secret DATAGROKCI_APP_KEY: $out"
    names=$("$GH" api --paginate "repos/$repo/actions/secrets" --jq '.secrets[].name') || die "cannot read the secrets of $repo"
    ! grep -qx DATAGROKCI_APP_KEY <<<"$names" || die "DATAGROKCI_APP_KEY is a repository secret of $repo"
  fi
  if jq -e 'any(.rules[]; .type == "merge_queue") and any(.rules[]; .parameters.required_status_checks[]?.context == "merge-policy")' \
    <<<"$json" >/dev/null; then
    echo "::warning::merge-policy is required with a merge queue: the gate must report on merge_group commits (README, contract)" >&2
  fi
}

# Only what a file sets, in a stable order.
normal() { jq -S '{name, target, enforcement, conditions, bypass_actors: (.bypass_actors // [] | sort_by(.actor_type, .actor_id)), rules: (.rules // [] | sort_by(.type))}'; }
token() { printf '%s\n%s\n%s\n' "$1" "$2" "$3" | shasum -a 256 | cut -c1-12; }  # repo, live, wanted

# The live ruleset of that name, or {} when there is none.
live() {
  local ids n
  ids=$("$GH" api --paginate "repos/$1/rulesets" --jq ".[] | select(.name == \"$2\") | .id") || die "cannot read the rulesets of $1"
  n=$(grep -c . <<<"$ids" || true)
  case $n in
    0) echo '{}' ;;
    1) "$GH" api "repos/$1/rulesets/$ids" || die "cannot read ruleset $ids of $1" ;;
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
