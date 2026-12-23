# .github

## Pull request template

`.github/pull_request_template.md` is the organization's pull request template: five fields, `Goes with` and
`Risk` optional. Tools that write a description read it from here at run time. Nothing checks a description.

## Merge policy

`merge-policy/*.json` are the org rulesets. An org admin applies a merged change with
`gh api -X PUT orgs/datagrok-ai/rulesets/<id> --input merge-policy/<file>`:
`org.json` 29182881, `checks-core.json` 29182883, `checks-js.json` 29182885.

If a required check cannot run, an org admin merges that one pull request with "bypass rules".
Never disable a ruleset.
