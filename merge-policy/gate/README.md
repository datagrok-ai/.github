# merge-policy gate

Posts the commit status `merge-policy` on a pull request's head: who must approve depends on the risk tier of
the changed paths ([risk/README.md](../../risk/README.md)). The stage 2 ruleset ([../README.md](../README.md))
requires that status from the policy App. Nothing is active until a repository adds the callers from
[examples/](examples). The default mode is `report`.

## What it enforces

- Tier 0-1: approval by a human with write access or by `reviewer_app`. Tier 2-3: a human. Tier 3 also needs a
  `**Risk note:**` in the description. Any resolver fallback (a link or submodule, unclassified path, a pull
  request with no files, an unreadable tree) is tier 3 and blocks.
- An approval counts only on the head commit, never from someone who wrote the pull request (author, commit
  author or committer, linked `Co-authored-by:`). A request for changes blocks whoever made it, a writer too,
  until a human with write access who did not write the pull request dismisses it.
- `reviewer_app` approves only within `agent_approval` (files, lines). A bot's pull request needs a human unless
  it is eligible for agent merge.
- Checks named in `.github/merge-policy.json`: running waits, failed blocks.
- Base must be the default branch; drafts, failed API reads, incomplete lists and unnamed commit authors block.
- `merge-policy/agent-merge` passes when the pull request is mergeable, its tier allows agent merge (tier 0),
  the author is in `agent_authors`, it is not a fork, and the kill switch is on. Agents run
  [eligible.js](eligible.js) (it reads the kill switch variable itself), then
  `gh pr merge --auto --match-head-commit <sha>`.
- [verdict.js](verdict.js) turns the review run's verdict into the reviewer App's review, tier 0-1 only.
- [audit.js](audit.js) comments on every merged bot pull request and every merge without the App's pass.

A stalled status (a check finished without starting a run, an API error): re-run the gate from the Actions
tab or push to re-evaluate. A push of `RISK.yaml` or the policy file to the default branch re-decides every open
pull request whose head passes.

## Activation

1. **Admin**: App `datagrok-merge-policy`: contents read (RISK.yaml, the policy, trees), pull requests read,
   checks read, commit statuses write; issues write for the audit. No ruleset bypass. The only list of its
   permissions.
2. **Admin**: App `datagrok-reviewer` (pull requests write, contents read, checks read, commit statuses read),
   used by nothing else.
3. **Admin**: give `datagrokci` commit statuses read and variables read (for `eligible.js`).
4. **Admin**, per repository: environment `merge-policy` limited to the default branch with
   `MERGE_POLICY_APP_KEY`, `AGENT_REVIEW_APP_KEY`; variables `MERGE_POLICY_APP_ID`, `AGENT_REVIEW_APP_ID`.
5. **Admin**: move `DATAGROKCI_APP_KEY` into such an environment; turn off "Allow GitHub Actions to create and
   approve pull requests".
6. Commit `.github/merge-policy.json` ([example](examples/merge-policy.json), ids from
   `gh api users/<slug>[bot] --jq .id`) and the callers in `report` mode. `public` has no
   `pull_request_target`: use `workflow_run` of the ping only. Claude workflow change:
   [examples/claude-verdict.md](examples/claude-verdict.md). Read the reports for a few weeks.
7. Switch the caller to `enforce`; re-run it for each open pull request (`gh workflow run merge-policy.yaml -f pr=<n>`).
8. **Admin**: ruleset requires `merge-policy` with `integration_id` = the policy App.
9. Kill switch: variable `MERGE_POLICY_AGENT_MERGE=on` lets agents merge. Unset, `eligible.js` refuses at once;
   re-run the gate for open bot pull requests to revoke their passes. Only after step 5 and 8.

Not exercised until the Apps exist: separate status, reviewer and agent Apps (the sandbox uses the workflow
token for all three), the ruleset pinned to the App, audit with App tokens.

```sh
node --test merge-policy/gate/*.test.js
```
