# Merge policy

- **Blocks a merge** in core, public and private: no pull request, an unresolved review conversation, or a red
  required check (the build check, `claude / review`). No approval is required.
- **Apply** (org admin, after the change is merged here): `gh api -X PUT orgs/datagrok-ai/rulesets/<id> --input merge-policy/<file>`;
  `org.json` 29182881, `checks-core.json` 29182883, `checks-js.json` 29182885.
- **A required check cannot run** (model outage, review token, Actions billing): re-run it first; then an org admin
  merges that one pull request with "bypass rules" and writes why in it. Never disable a ruleset.
- **Bypasses are recorded:** `gh api 'repos/datagrok-ai/<repo>/rulesets/rule-suites?rule_suite_result=bypass'`.
- **Review token:** secret `CLAUDE_CODE_OAUTH_TOKEN`, a Claude login owned by dkovalyov (@LaykDimon).
