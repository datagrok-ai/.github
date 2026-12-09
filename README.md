# .github

## Pull request description check

`.github/pull_request_template.md` is the organization's pull request template.
`.github/workflows/pr-description.yaml` checks a description against it; core, public and private
call it from their own `pr-description.yaml`. The check is advisory: it never fails, a finding is a
warning that says so.

The "Co-authored-by" line names the AI agent when one is ticked under Author; commits carry only the
human author.
