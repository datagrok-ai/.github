# .github

## Pull request description check

`.github/pull_request_template.md` is the organization's pull request template.
`.github/workflows/pr-description.yaml` checks a description against it; core, public and private
call it from their own `pr-description.yaml`. The check is advisory: it never fails, a finding is a
warning that says so.

The "Co-authored-by" line names the AI agent when one is ticked under Author; commits carry only the
human author.

## Merge policy

`merge-policy/*.json` are the org rulesets. An org admin applies a merged change with
`gh api -X PUT orgs/datagrok-ai/rulesets/<id> --input merge-policy/<file>`:
`org.json` 29182881, `checks-core.json` 29182883, `checks-js.json` 29182885.

If a required check cannot run, an org admin merges that one pull request with "bypass rules".
Never disable a ruleset.
