#!/usr/bin/env bash
# shellcheck disable=SC2317,SC2329  # stub() is called through $GH
# Tests of the pure parts of rulesets.sh. No network: `gh` is a stub.
set -uo pipefail
cd "$(dirname "$0")" || exit 1
# shellcheck source=merge-policy/rulesets.sh
. ./rulesets.sh
set +e
fails=0
ok() { if [ "$1" = "$2" ]; then echo "ok: $3"; else echo "FAIL: $3: got [$1], want [$2]"; fails=$((fails + 1)); fi; }
refused() { local out; if ! out=$( (desired "$@") 2>&1 >/dev/null); then echo "$out"; fi; }

unset MERGE_POLICY_APP_ID JENKINS_APP_ID BYPASS_TEAM_ID MERGE_QUEUE_APP_ID
ok "$(refused datagrok-ai/public rulesets/core/stage2.json)" "rulesets.sh: rulesets/core/stage2.json is for datagrok-ai/core, not datagrok-ai/public" "a file applies only to its repository"
ok "$(refused datagrok-ai/core rulesets/core/stage2.json | grep -c MERGE_POLICY_APP_ID)" 1 "an unset placeholder refuses"
export MERGE_POLICY_APP_ID=11 BYPASS_TEAM_ID=22 JENKINS_APP_ID=4595447
ok "$(refused datagrok-ai/core rulesets/core/stage2.json | grep -c DatagrokCI)" 1 "the DatagrokCI App is not the Jenkins App"
export JENKINS_APP_ID=x33
ok "$(refused datagrok-ai/core rulesets/core/stage2.json | grep -c numeric)" 1 "a placeholder must be numeric"
export JENKINS_APP_ID=33
want=$(desired datagrok-ai/core rulesets/core/stage2.json 2>/dev/null)
ok "$(jq -c '[.bypass_actors[] | [.actor_id, .actor_type, .bypass_mode]]' <<<"$want")" '[[22,"Team","pull_request"],[33,"Integration","pull_request"]]' "core: team and Jenkins bypass on pull requests only"
ok "$(jq -c '[.rules[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].integration_id]' <<<"$want")" '[11]' "the gate's App id is substituted"
ok "$(jq 'has("_meta")' <<<"$want")" false "_meta is not sent"
ok "$(desired datagrok-ai/public rulesets/public/stage2.json 2>/dev/null | jq -c '[.bypass_actors[] | select(.bypass_mode == "always") | .actor_id]')" '[33,4595447]' "public: Jenkins and DatagrokCI push directly"
ok "$(desired datagrok-ai/private rulesets/private/stage3.json 2>&1 >/dev/null | grep -c 'blocked on')" 1 "a blocked file warns"
ok "$(desired datagrok-ai/sdlc-sandbox-private rulesets/private/stage2.json 2>/dev/null | jq -r .name)" "master: merge policy" "a sandbox takes any file"
for f in rulesets/*/*.json; do
  ok "$(jq -r '._meta.repo | split("/")[1]' "$f")" "$(basename "$(dirname "$f")")" "$f names its directory's repository"
done
a=$(normal <<<'{"name":"n","rules":[{"type":"b"},{"type":"a"}],"id":1,"updated_at":"x"}')
b=$(normal <<<'{"name":"n","rules":[{"type":"a"},{"type":"b"}],"id":2}')
ok "$(token r "$a" w)" "$(token r "$b" w)" "the token ignores ids, dates and rule order"
ok "$([ "$(token r "$a" w)" != "$(token r "$a" w2)" ] && echo differs)" differs "the token changes with the wanted ruleset"

# preconditions with a stubbed gh: the DatagrokCI key still an org secret of public refuses.
stub() { case "$*" in *DATAGROKCI_APP_KEY/repositories*) echo public ;; *DATAGROKCI_APP_KEY*) echo selected ;; *) echo '' ;; esac; }
GH=stub
ok "$( (preconditions datagrok-ai/public "$(desired datagrok-ai/public rulesets/public/stage2.json 2>/dev/null)") 2>&1 | grep -c 'org secret of public')" 1 "DatagrokCI bypass refused while its key is an org secret of public"
stub() { case "$*" in *DATAGROKCI_APP_KEY*) echo 'gh: Not Found (HTTP 404)'; return 1 ;; *) echo OTHER ;; esac; }
ok "$( (preconditions datagrok-ai/public "$(desired datagrok-ai/public rulesets/public/stage3.json 2>/dev/null)") 2>&1 | grep -c merge_group)" 1 "stage 3 with a queue warns about merge_group"
lv() { live datagrok-ai/x "master: merge policy"; }
stub() { echo 5; echo 6; }
ok "$( (lv) 2>&1 | grep -c 'has 2 rulesets')" 1 "two rulesets of one name refuse"
exit $((fails > 0))
