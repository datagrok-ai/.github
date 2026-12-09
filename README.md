# .github

## Pull request description check

`.github/pull_request_template.md` is the organization's pull request template.
`.github/workflows/pr-description.yaml` checks a description against it; core, public and private
call it from their own `pr-description.yaml`. The check is advisory: it never fails, a finding is a
warning that says so. The workflow's header lists what it accepts, including the answers that count
as `none`.

The "Co-authored-by" line is asked for when an AI agent is ticked under Author. Whether agents are
named there is a team decision; the check only warns.

## Tests

`.github/workflows/tests.yaml` runs `node --test .github/scripts/*.test.js` on pull requests and on
`main`. It has a `paths` filter, so it does not run on a pull request that changes none of those
files: never make it a required check, or such pull requests wait for it forever.
