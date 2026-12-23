# Merge policy runbook

- **What blocks a merge** into the default branch of core, public and private: no pull request, an
  unresolved review conversation, or a required check that is not green (the repo's build check and
  `claude / review`). Nothing else blocks: no approval, no code-owner review. `.github` has no required checks.
- **Source:** the `*.json` files here, applied by an org admin after the change is merged here:
  `gh api -X PUT orgs/datagrok-ai/rulesets/<id> --input merge-policy/<file>` with `org.json` = 29182881,
  `checks-core.json` = 29182883, `checks-js.json` = 29182885.
- **Check for drift** (prints nothing when live equals the file; for `org.json`, only defaults GitHub adds):
  `diff <(gh api orgs/datagrok-ai/rulesets/<id> --jq '{name,target,enforcement,conditions,bypass_actors,rules}' | jq -S .) <(jq -S . merge-policy/<file>)`
- **A required check is red or stuck:** re-run it first. If the review or GitHub Actions cannot run at all
  (model outage, expired review token, Actions billing), an org admin merges that one pull request with
  "Merge without waiting for requirements to be met (bypass rules)" and writes why in the pull request.
- **Never disable a ruleset:** that drops the rules in every repo for everyone; a bypass covers one pull request and is recorded.
- **Where bypasses are recorded:** `gh api 'repos/datagrok-ai/<repo>/rulesets/rule-suites?rule_suite_result=bypass&time_period=month'`.
- **Review token:** org secret `CLAUDE_CODE_OAUTH_TOKEN` (core also has a repo secret of that name), a Claude
  subscription login. Owner and expiry: not recorded yet; the org owner writes them here.
