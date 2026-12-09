#!/usr/bin/env bash
# Tests of merge-queue.sh: the decision from recorded states, and the run against a fake `gh`.
set -euo pipefail
cd "$(dirname "$0")"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
failed=0
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1"; echo "  expected: $3"; echo "  got:      $2"; failed=1; fi; }

# pr <number> <enabledAt or -> <behind> <checks> [field=value ...]: one pull request of a recorded state.
pr() {
  local n=$1 at=$2 behind=$3 checks=$4; shift 4
  jq -c -n --argjson n "$n" --arg at "$at" --argjson b "$behind" --argjson c "$checks" '{number: $n, isDraft: false,
    isCrossRepository: false, reviewDecision: "APPROVED", mergeable: "MERGEABLE", headRefOid: "sha\($n)", baseRefName: "master",
    autoMergeRequest: (if $at == "-" then null else {enabledAt: $at, mergeMethod: "SQUASH"} end), behind: $b, checks: $c}
    | reduce $ARGS.positional[] as $kv (.; ($kv | split("=")) as $p | .[$p[0]] = $p[1])' --args "$@"
}
state() { jq -c -s '{base: "master", prs: .}' >"$T/state.json"; }
plan() { ./merge-queue.sh --dry-run "$T/state.json" | tr '\n' ' ' | sed 's/ $//'; }
PASS='[{"name":"build","bucket":"pass"}]'; RED='[{"name":"build","bucket":"fail"}]'; RUNNING='[{"name":"build","bucket":"pending"}]'

{ pr 3 2026-01-01T10:02:00Z 1 "$PASS"; pr 1 2026-01-01T10:01:00Z 2 "$PASS"; pr 2 2026-01-01T10:03:00Z 1 "$PASS"; } | state
ok "the first enabled is updated, and only it" "$(plan)" "update|1|sha1|-"

{ pr 1 2026-01-01T10:01:00Z 0 "$RUNNING"; pr 2 2026-01-01T10:02:00Z 3 "$PASS"; } | state
ok "an up-to-date pull request with running checks holds the queue" "$(plan)" "wait|1|sha1|-"

{ pr 1 2026-01-01T10:01:00Z 0 '[]'; pr 2 2026-01-01T10:02:00Z 3 "$PASS"; } | state
ok "no check reported yet on the updated commit: wait" "$(plan)" "wait|1|sha1|-"

{ pr 1 2026-01-01T10:01:00Z 0 "$RED"; pr 2 2026-01-01T10:02:00Z 3 "$PASS"; } | state
ok "red after the update: removed, the next is taken" "$(plan)" "eject|1|sha1|a required check failed: build update|2|sha2|-"

{ pr 1 2026-01-01T10:01:00Z 4 "$PASS" mergeable=CONFLICTING; pr 2 2026-01-01T10:02:00Z 0 "$PASS"; } | state
ok "a conflict is removed; a green up-to-date one is merged" "$(plan)" "eject|1|sha1|it conflicts with master merge|2|sha2|squash"

{ pr 1 2026-01-01T10:01:00Z 5 "$PASS" baseRefName=release/1.2; pr 2 - 5 "$PASS"; pr 3 2026-01-01T10:01:00Z 5 "$PASS" reviewDecision=REVIEW_REQUIRED
  pr 4 2026-01-01T10:01:00Z 5 "$PASS" isDraft=true | jq -c '.isDraft = true'; pr 5 2026-01-01T10:01:00Z 5 "$PASS" isCrossRepository=x | jq -c '.isCrossRepository = true'; } | state
ok "release base, no auto-merge, not approved, draft, fork: never touched" "$(plan)" ""

for i in $(seq 1 40); do pr "$i" "2026-01-01T10:$(printf %02d $((59 - i))):00Z" 1 "$PASS"; done | state
ok "forty queued: the first enabled, not the lowest number" "$(plan)" "update|40|sha40|-"

# A fake gh that serves $T/state.json, logs every call and fails the calls whose ordinal is listed in $T/fail.
cat >"$T/gh" <<'FAKE'
#!/usr/bin/env bash
echo "$*" >>"$T/calls"
if grep -qx "$(wc -l <"$T/calls" | tr -d ' ')" "$T/fail" 2>/dev/null; then echo "HTTP 502" >&2; exit 1; fi
case "$*" in
  "api repos/o/r --jq .default_branch") echo master ;;
  "pr list "*) jq -c '[.prs[] | del(.behind, .checks)]' "$T/state.json" ;;
  "api repos/o/r/compare/"*) jq --arg s "${2##*...}" '.prs[] | select(.headRefOid == $s) | .behind' "$T/state.json" ;;
  "pr checks "*) jq -c --argjson n "$3" '.prs[] | select(.number == $n) | .checks' "$T/state.json" ;;
  "api -X PUT "*) if [ -e "$T/conflict" ]; then echo "merge conflict between base and head (HTTP 422)" >&2; exit 1; fi ;;
  "pr view "*comments*) if grep -qs "merge-queue sha$3 " "$T/comments"; then echo true; else echo false; fi ;;
  "pr comment "*) echo "$*" >>"$T/comments" ;;
  "pr merge "*--match-head-commit*) if [ -e "$T/refuse" ]; then printf 'X not mergeable: the base branch policy prohibits the merge.\nmore\n' >&2; exit 1; fi ;;
  "pr merge "*) ;;
  "pr view "*"--json state"*) echo OPEN ;;
  *) echo "fake gh: unexpected $*" >&2; exit 2 ;;
esac
FAKE
chmod +x "$T/gh"
export T
run() { : >"$T/calls"; GH="$T/gh" GH_REPO=o/r RETRY_SLEEP=0 ./merge-queue.sh >"$T/out" 2>&1; }
writes() { grep -cE '^(api -X|pr comment|pr merge)' "$T/calls" || true; }

{ pr 1 2026-01-01T10:01:00Z 2 "$PASS"; pr 2 2026-01-01T10:02:00Z 2 "$PASS"; } | state
run; ok "run: one update" "$(grep -E '^(api -X|pr comment|pr merge)' "$T/calls")" "api -X PUT repos/o/r/pulls/1/update-branch -f expected_head_sha=sha1"

seq 1 2 30 >"$T/fail"   # the first attempt of every call fails
run; ok "run: every call fails once and is retried" "$(writes) $(tail -1 "$T/out")" "2 #1 updated from the base branch: its checks run on the result and GitHub merges it"

printf '2\n3\n' >"$T/fail"   # the list of pull requests fails twice
if run; then code=0; else code=$?; fi
ok "run: a call that fails twice ends the run red, with nothing written" "$code $(writes)" "1 0"
printf '9\n10\n' >"$T/fail"  # the comments cannot be read
touch "$T/conflict"
if run; then code=0; else code=$?; fi
ok "run: unreadable comments end the run red before a comment is posted" "$code $(grep -c '^pr comment' "$T/calls" || true)" "1 0"
rm "$T/fail" "$T/conflict"

touch "$T/conflict"
run; run
ok "run: an update that conflicts gives one comment per head commit, in two runs" \
  "$(grep -c 'merge-queue sha1 ' "$T/comments") $(grep -c 'merge-queue sha2 ' "$T/comments")" "1 1"
ok "run: and auto-merge is disabled" "$(grep -c -- '--disable-auto' "$T/calls")" "2"

rm -f "$T/conflict" "$T/comments"; touch "$T/refuse"
{ pr 1 2026-01-01T10:01:00Z 0 "$PASS"; pr 2 2026-01-01T10:02:00Z 2 "$PASS"; } | state
run; ok "run: a green, up-to-date pull request GitHub refuses to merge is removed with the reason; the next is updated" \
  "$(grep -c 'base branch policy prohibits' "$T/comments") $(grep -c -- '--disable-auto' "$T/calls") $(grep -c 'pulls/2/update-branch' "$T/calls")" "1 1 1"

exit $failed
