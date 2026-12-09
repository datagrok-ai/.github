# Merge policy

One ruleset per repository ([core](core.json), [public](public.json), [private](private.json)) on master: no deletion or
force-push, a pull request with one approval by someone other than the author on its last push (a push dismisses it).
The author then merges, or sets auto-merge. Tiers 0-1 may be approved by the reviewer App ([agent review](../.github/workflows/agent-review.yaml) on #5); tiers 2-3 need a person. CODEOWNERS only requests reviews.

1. Fill in `BYPASS_TEAM_ID` (emergency team, `gh api orgs/datagrok-ai/teams/<slug> --jq .id`; bypass on pull requests only)
   and `JENKINS_APP_ID` (bypass always). **Jenkins needs its own App first**: it pushes to public master nightly and at
   release as `datagrokci` (4595447, also bypass on public for `js-api.yml`), whose key is an org secret any developer can use.
2. Turn off "Allow GitHub Actions to create and approve pull requests" and turn on "Allow auto-merge" in each repository.
3. `gh api -X POST repos/datagrok-ai/<repo>/rulesets --input <repo>.json`, then remove the classic protection of master
   (public, private) and the ruleset `master: PRs only` (24076837, core).
4. Rollback: `gh api -X PUT repos/datagrok-ai/<repo>/rulesets/<id> -f enforcement=disabled`.

Staging: `enforcement: evaluate` is accepted on our Team plan, but no rule suite is recorded for it (sandbox): there is no
dry run. Apply to `private` first, then `core`, then `public`.

When core#2174 lands (its `paths-ignore` removed), add to `core.json`:
`{"type": "required_status_checks", "parameters": {"strict_required_status_checks_policy": false, "required_status_checks": [{"context": "PR checks", "integration_id": 15368}]}}`.
`public` and `private` get a required check once their `workspace.yaml` runs on every pull request (a `paths` filter never reports).

A member of the emergency team bypasses on any merge through the API, `gh pr merge` without `--admin` included (sandbox): keep it small.
Audit of bypasses: rule insights, or `gh api "repos/datagrok-ai/<repo>/rulesets/rule-suites?rule_suite_result=bypass&time_period=month"`.
Any App with pull request write access counts as an approver (`claude`, `chatgpt-codex-connector`, ...): remove that access
or accept it.
