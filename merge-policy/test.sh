#!/usr/bin/env bash
# shellcheck disable=SC2317,SC2329  # stub() is called through $GH
# The refusals of rulesets.sh. No network: `gh` is a stub.
set -uo pipefail
cd "$(dirname "$0")" || exit 1
# shellcheck source=merge-policy/rulesets.sh
. ./rulesets.sh
set +e
fails=0
ok() { if [ "$1" = "$2" ]; then echo "ok: $3"; else echo "FAIL: $3: got [$1], want [$2]"; fails=$((fails + 1)); fi; }
refused() { local out; if ! out=$( (desired "$@") 2>&1 >/dev/null); then echo "$out"; fi; }
core() { refused datagrok-ai/core rulesets/core/stage2.json; }

unset MERGE_POLICY_APP_ID JENKINS_APP_ID BYPASS_TEAM_ID MERGE_QUEUE_APP_ID
ok "$(refused datagrok-ai/public rulesets/core/stage2.json | grep -c 'is for datagrok-ai/core')" 1 "a file applies only to its repository"
ok "$(core | grep -c MERGE_POLICY_APP_ID)" 1 "an unset placeholder refuses"
export MERGE_POLICY_APP_ID=11 BYPASS_TEAM_ID=22 JENKINS_APP_ID=x33
ok "$(core | grep -c numeric)" 1 "a placeholder must be numeric"
for v in 4595447 04595447; do
  JENKINS_APP_ID=$v; ok "$(core | grep -c 'JENKINS_APP_ID is the DatagrokCI')" 1 "Jenkins App id $v is DatagrokCI"
  JENKINS_APP_ID=33 MERGE_POLICY_APP_ID=$v; ok "$(core | grep -c 'MERGE_POLICY_APP_ID is the DatagrokCI')" 1 "gate App id $v is DatagrokCI"
  MERGE_POLICY_APP_ID=11
done
JENKINS_APP_ID=011; ok "$(core | grep -c 'repeats an id')" 1 "duplicate ids refuse, after normalising"
JENKINS_APP_ID=33; ok "$(core)" "" "valid ids pass"

# preconditions: the DatagrokCI key, with a stubbed gh.
pre() { (preconditions datagrok-ai/public '{"bypass_actors":[{"actor_id":4595447}],"rules":[]}') 2>&1; }
GH=stub
stub() { case "$*" in *orgs/*) echo '{"name":"DATAGROKCI_APP_KEY"}' ;; *) echo '' ;; esac; }
ok "$(pre | grep -c 'is an org secret')" 1 "an org secret refuses, whatever its visibility"
stub() { case "$*" in *orgs/*) echo 'HTTP 403'; return 1 ;; *) echo '' ;; esac; }
ok "$(pre | grep -c 'cannot read the org secret')" 1 "a failed org read refuses"
stub() { case "$*" in *orgs/*) echo 'Not Found (HTTP 404)'; return 1 ;; *) echo 'HTTP 500'; return 1 ;; esac; }
ok "$(pre | grep -c 'cannot read the secrets')" 1 "a failed repository read refuses"
stub() { case "$*" in *orgs/*) echo 'Not Found (HTTP 404)'; return 1 ;; *) echo DATAGROKCI_APP_KEY ;; esac; }
ok "$(pre | grep -c 'repository secret')" 1 "a repository secret refuses"
stub() { case "$*" in *orgs/*) echo 'Not Found (HTTP 404)'; return 1 ;; *) echo OTHER ;; esac; }
ok "$(pre)" "" "no key anywhere passes"

# live: a failed read must not look like "no ruleset" (apply would POST a duplicate).
lv() { (live datagrok-ai/x "master: merge policy") 2>&1; }
stub() { return 1; }
ok "$(lv | grep -c 'cannot read the rulesets')" 1 "a failed list read refuses"
stub() { case "$*" in *rulesets/5*) return 1 ;; *) echo 5 ;; esac; }
ok "$(lv | grep -c 'cannot read ruleset 5')" 1 "a failed ruleset read refuses"
stub() { echo 5; echo 6; }
ok "$(lv | grep -c 'has 2 rulesets')" 1 "two rulesets of one name refuse"
exit $((fails > 0))
