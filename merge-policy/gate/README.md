# merge-policy gate and merges by agents

The check that a ruleset cannot express: who must approve a pull request depends on the risk tier of the
paths it changes ([risk/README.md](../../risk/README.md)). The gate posts the answer as the commit status
`merge-policy` on the head commit; the ruleset of [stage 2](../README.md) requires that status from the
policy App. On top of it: a second agent that can approve small changes, and the rule by which an agent may
ask GitHub to merge its own pull request.

Nothing here is active until a repository adds the callers from [examples/](examples) and its ruleset
requires the status. The default mode is `report`.

## Rules

| Risk decision | Mergeable by policy when |
|---|---|
| `required_review: agent` (tier 0), `human_or_agent` (tier 1) | approved by a human with write access, or by the reviewer App |
| `required_review: human` (tier 2, 3) | approved by a human with write access |
| `risk_note_required` (tier 3) | and the description has a non-empty `**Risk note:**` |
| `status: fallback`, or no decision | never: blocked |

- An approval counts only on the head commit, in its latest state for that reviewer, and never from someone
  who wrote the pull request: its author, the author or committer of any of its commits, or a person its
  `Co-authored-by:` trailers name when GitHub ties the address to an account (a noreply address, or an address
  of a commit in the repository). A trailer address no account owns is reported in `notes`, not blocking: a
  trailer is free text, and agents add their own. Two Apps are the same account only by numeric id and login
  together.
- An approval by the reviewer App counts only within `agent_approval` (files and changed lines); a larger
  pull request needs a human, whatever the reviewer workflow did.
- A human is an account of type `User` with `write`, `maintain` or `admin` on the repository. A bot is never a
  human. The only bot whose approval counts is `reviewer_app` of the policy file.
- A pull request opened by a bot merges without a human approval only when it is eligible for agent merge
  (`agent_prs_without_human: eligible_only`, the default). `by_tier` lets the reviewer App approve a bot's tier 1
  pull request, as `SDLC.md` reads; then a person, or any App with write access, can merge it.
- A request for changes from a human with write access or from the reviewer App blocks, on any commit, until
  that reviewer approves, or a human with write access who did not write the pull request dismisses it. The
  dismisser comes from the `review_dismissed` event of the timeline: a dismissal by a bot (the agent App has
  pull requests write and can dismiss), by the author or a committer, by a reader, or one the timeline does not
  explain leaves it blocking. A dismissed approval counts for nothing, whoever dismissed it.
- Required checks are listed in the policy file. Missing or running: the gate waits. Failed, cancelled, timed
  out, neutral or skipped: blocked. `"optional": true` accepts missing, skipped and neutral, never failed.
- The base must be the default branch of the repository. Draft: blocked.
- Any failed API call, an incomplete list (files over 3000, commits over 250, more pages than the gate reads),
  a commit whose author or committer GitHub cannot name, an invalid policy file, a head commit that moved:
  blocked. An unnamed commit author blocks rather than voiding one approver: nobody can tell whose approval it
  voids; the fix is to link the address to the account, or `commit_emails` for an agent.
- A pull request with no changed files is tier 3 (`no-changes`): blocked without a risk note and a human.
- `agent_merge_eligible` = mergeable by policy, and the risk decision allows agent merge (tier 0 today), and
  the author is one of `agent_authors`, and the pull request is not from a fork, and the variable
  `MERGE_POLICY_AGENT_MERGE` is `on`. The variable is the kill switch: unset means off.

The rules are [decide.js](decide.js), a pure function with table tests ([decide.test.js](decide.test.js)).
Tiers and what each requires stay in `risk/tiers.json` and each repository's `RISK.yaml`.

## Policy file

`.github/merge-policy.json` on the default branch of each repository. Without it there is no reviewer App, no
agent and no required check: humans only. Unknown keys are errors.

```json
{
  "version": 1,
  "status_app": {"login": "datagrok-merge-policy[bot]", "id": 0},
  "reviewer_app": {"login": "datagrok-reviewer[bot]", "id": 0},
  "agent_authors": [{"login": "datagrokci[bot]", "id": 317022721,
    "commit_emails": ["dg-fix-reports@noreply.datagrok.ai"]}],
  "checks": [{"name": "Dart analysis", "app_id": 15368}, {"name": "docs", "optional": true}],
  "agent_prs_without_human": "eligible_only",
  "agent_approval": {"max_changed_files": 20, "max_changed_lines": 400},
  "audit_issue": 123
}
```

`id` is the id of the bot user (`gh api 'users/<slug>[bot]' --jq .id`), not the App id. `commit_emails`:
addresses the agent commits under when GitHub cannot map the commit to an account. `app_id` of a check: only
check runs of that App count (GitHub Actions is 15368); a commit status cannot satisfy such a check.

## Decision

`merge-policy-<number>.json` in the artifact `merge-policy` of each run (kept 90 days), the job summary, and
the statuses. Schema 1:

| Field | Meaning |
|---|---|
| `mode` | `report` or `enforce` |
| `pull_request` | `number`, `author`, `author_is_agent`, `base_ref`, `base_sha`, `head_sha`, `draft`, `fork` |
| `risk` | `status`, `tier`, `required_review`, `risk_note_required`, `agent_merge_allowed`, `reasons`, `owners`, `risk_sha` (the base commit `RISK.yaml` was read at) |
| `required_review` | what this pull request needs: the tier's, or `human` for a bot's pull request that is not eligible |
| `reviews[]` | latest review of each reviewer: `reviewer`, `state`, `commit_id`, `kind` (`human`, `reviewer_app`, `other`), `counted`, `objects` (blocks as a request for changes), `dismissed_by`, `why` |
| `checks[]` | `name`, `app_id`, `optional`, `result` (`success`, `pending`, `missing`, `failed`, `neutral`, `skipped`, `unknown`), `ok` |
| `mergeable_by_policy`, `agent_merge_eligible` | the two answers |
| `state` | `success`, `pending` (waiting for an approval or a check) or `failure` |
| `reasons[]` | `code`, `detail`, `blocks` (false: waits) |
| `notes[]` | reported, never blocking: co-author addresses no account owns |
| `agent_merge_reasons[]` | why the agent may not merge |
| `statuses[]` | what was posted |

Statuses, on the head commit:

| Mode | Context | State |
|---|---|---|
| enforce | `merge-policy` | the decision |
| enforce | `merge-policy/agent-merge` (bots' pull requests only) | success when eligible |
| report | `merge-policy (report)`, `merge-policy/agent-merge (report)` | always success; the text starts with `report only: would pass`, `would wait` or `would block` |

A report status has another name, so no ruleset can require it and it never reads as a pass. A new commit has
no status: a required status that is absent blocks. The gate posts nothing on a commit that is no longer the
head, and nothing twice.

Fail closed (enforce): before reading anything else the gate turns a `success` on the head into `pending`
(`evaluating…`), so a run that dies leaves no pass behind; when reading fails it posts `failure` with the error
on the event's commit (`error: GET ...: HTTP 502`) and the run fails. Report mode posts no error.

## When it runs

Only code of the default branch may decide. `pull_request` and `pull_request_review` take the workflow from
the pull request, so they are never callers.

| Repository | Trigger |
|---|---|
| private (`core`, `private`) | `pull_request_target` for the pull request itself; `workflow_run` of a do-nothing ping for reviews and of the CI workflows for checks |
| `public` | `workflow_run` only: of a ping on `pull_request` and `pull_request_review`, and of the CI workflows (`pull_request_target` is off there by default) |
| all | `push` to the default branch touching `RISK.yaml` or `.github/merge-policy.json`: every open pull request is decided again (`risk_sha` moves) |
| all | `schedule`, every 30 minutes (the sweep): every open pull request whose status is not a pass is decided again |
| all | `workflow_dispatch` with a number |

Callers: [examples/](examples). The ping workflow decides nothing; a pull request that deletes it only loses
re-evaluation on its own reviews (a stale pass after a dismissal is then possible; the audit catches the merge).

`workflow_run.workflows` of the caller must name every CI workflow whose checks the policy requires: a check
completing in an unlisted workflow starts no run, and the pull request waits. The sweep is the backstop for
that, for statuses posted from outside Actions (which start no workflow) and for runs that failed on an API
error. `check_suite` cannot do it: GitHub starts no workflow for a check suite that Actions created. A pass is
never swept, so passing pull requests get no repeated statuses (GitHub keeps at most 1000 per commit and context).

Order: the caller runs one evaluation at a time per head commit. Runs of other groups (push, manual, the sweep)
can overlap: before posting, the gate checks whether another run posted a decision on the commit while it was
reading, and if so reads again (up to three times), so an older reading does not overwrite a newer one.

The event's head commit is only compared: the gate reads the pull request again, and if the head moved it posts
nothing. A re-run of an old run therefore posts nothing on the new head and nothing on the old one. A re-run
with the head unchanged decides the pull request as it is now, but with the caller of the original run's commit
(its mode and gate ref): see Bypasses.

### Merge queue (public): designed, not built, not run

With the native queue a required status must also be reported on the `gh-readonly-queue/...` commit, or every
group waits forever. Design: a ping on `merge_group` → `workflow_run` from the default branch → the gate lists
the queue entries of the group (GraphQL `mergeQueue.entries`, head commit of each), decides each pull request as
above against its own head, and posts `merge-policy` = success on the group commit only if every pull request in
the group passes and none moved; otherwise failure, which drops the group. Not exercised: the sandboxes are
private and on Team the native queue needs a public repository. Until it exists, do not require `merge-policy`
on a repository with the native queue.

## Second-agent review

The review workflow (Claude) reads the pull request and has no credential that can approve. It uploads
`agent-review-verdict/verdict.json`:

```json
{"verdict": "approve", "head_sha": "<40 hex>", "summary": "...", "findings": []}
```

[agent-review.yaml](../../.github/workflows/agent-review.yaml) runs after it, from the default branch, with
the reviewer App's key and without any code of the pull request. [verdict.js](verdict.js) takes one word from
the file and decides the rest itself. It approves only when all hold:

- the commit of the review run, the commit in the verdict and the head are the same;
- the gate's own risk decision is clean and does not ask for a human: tier 0 or 1. For tier 2 and 3 it submits
  nothing; the findings are already comments of the review job;
- the reviewer App did not write the pull request; base is the default branch; not a draft, not a fork;
- `findings` is empty and the diff is within `agent_approval`.

`request_changes` with findings is submitted under the same tier rule. The review is pinned to the commit.

**Residual risk.** A pull request can talk the model into `approve`. Then a tier 0 or 1 change of at most
`agent_approval` size merges with no human having read it; for a bot's pull request, tier 0 only. Nothing in a
tier 2 or 3 path, in `.github/**` or in `RISK.yaml` can merge this way, whatever the model says.

Change for the Claude workflow: [examples/claude-verdict.md](examples/claude-verdict.md).

## Merge by an agent

An agent never merges. It runs

```sh
GH_TOKEN=... node merge-policy/gate/eligible.js datagrok-ai/<repo> <number>
```

and on exit 0 runs `gh pr merge <number> --auto --squash --match-head-commit <head_sha>`. GitHub merges when
the ruleset is met. [eligible.js](eligible.js) reads the two statuses on the head commit and accepts them only
from `status_app`. It needs `statuses: read`.

## Audit

[merge-audit.yaml](../../.github/workflows/merge-audit.yaml), from the default branch: when a pull request
closes, daily, and by hand. Each run looks at the pull requests merged in the last 3 days, so a missed event is
caught. One record per pull request, a comment starting with `<!-- merge-audit -->` plus a line in
`audit_issue`, for:

- every merged pull request opened by a bot;
- every merge without a successful `merge-policy` status of the policy App on its head commit: an **override**;
- a merge by a bot without a successful `merge-policy/agent-merge`;
- a pass that the policy, evaluated again against the base as it was before the merge, does not confirm.

The record holds the statuses as they were, who merged, the commits and that second evaluation with its
reviews and checks. Comments stay with the pull request; run artifacts are kept 90 days. A refusal is the
`merge-policy/agent-merge` status itself: it stays on the commit. In report mode nothing is an override, so the
records go to the run only.

The same run copies to `audit_issue` what GitHub forgets: direct pushes to the default branch, rule bypasses
(rule suites, kept one month by GitHub) and every change of a ruleset (its history: disabling a ruleset leaves
no rule suite, so this is the only record of that override). Lines are keyed (`<!-- key -->`), so a re-run adds
nothing twice. Reading rule suites and ruleset history needs `administration: read`; the workflow token gets
403, which the run records as a line.

## Activation

In this order; each step is a separate change reviewed on its own. **User** marks org-admin actions. A step
that names a dependency must not start before it.

1. **User**: create App `datagrok-merge-policy`: repository permissions commit statuses write, pull requests
   read, contents read, checks read, administration read, issues write (audit comments and issue); no events.
   Install on the target repositories only. It must not be a bypass actor of any ruleset.
2. **User**: create App `datagrok-reviewer`, dedicated to the second-agent review and used by nothing else (no
   other workflow, agent or person holds its key): pull requests write, contents read. Never the same App as an
   agent author. Its approvals count, so anything else holding the key could approve.
3. **User**: give `datagrokci` commit statuses read (for `eligible.js`).
4. **User**, per repository: environment `merge-policy` limited to the default branch, holding
   `MERGE_POLICY_APP_KEY` and `AGENT_REVIEW_APP_KEY`; variables `MERGE_POLICY_APP_ID`, `AGENT_REVIEW_APP_ID`.
5. **User**: move `DATAGROKCI_APP_KEY` out of the org secrets readable by `public` and `help` workflows into such
   an environment. Until then any same-repository branch can mint that App's token, so "the author is the agent
   App" proves nothing. **Hard dependency of step 13.**
6. **User**: turn off "Allow GitHub Actions to create and approve pull requests" (on in core and private today).
7. Commit `.github/merge-policy.json` with the real ids (`gh api users/<slug>[bot] --jq .id`), and the callers
   in `report` mode, on the default branch:
   - `.github/workflows/merge-policy.yaml` from [examples/](examples), with `workflow_run.workflows` listing
     `Merge policy ping` and the `name:` of every workflow whose checks `checks` of the policy file names;
   - `.github/workflows/merge-policy-ping.yaml`; it must be on the default branch, or reviews and dismissals
     start no run;
   - `.github/workflows/agent-review.yaml` with `workflows:` naming the review workflow (Claude), and the change
     of the Claude workflow in [examples/claude-verdict.md](examples/claude-verdict.md) that uploads the verdict.
   On `public`, the caller uses `workflow_run` only (ping on `pull_request`): `pull_request_target` on a public
   repository ends in `startup_failure` unless an org Actions policy allows it (measured in
   sdlc-sandbox-public, runs 48287926444 and 48288066779), and `public` has no such policy. Keep it that way, or
   **User** adds that policy first.
   Read the reports for a few weeks.
8. Switch the caller to `enforce` (on the default branch) while the ruleset does not yet require the status:
   the `merge-policy` status starts to appear, nothing is blocked by it yet.
9. Re-evaluate every open pull request so each head has an enforcing status: `gh workflow run merge-policy.yaml
   -f pr=<n>` for each (`gh pr list --state open --json number --jq '.[].number'`), or wait for the sweep.
10. **User**: ruleset on the default branch: pull request, dismiss stale approvals, approval of the last push,
    required status `merge-policy` with `integration_id` = the merge-policy App's id. No bypass for
    `datagrokci`, the merge-policy App, the reviewer App or any agent App (none has one today).
11. Autofix (ops-agents): `DG_AUTOFIX_POLICY_DIR` = a checkout of `datagrok-ai/.github` at `main`, and the
    pipeline App's key (`GITHUB_APP_ID`, `GITHUB_APP_KEY_FILE`): auto-merge runs only with that App's token and
    refuses `GITHUB_TOKEN`/`GH_TOKEN`.
12. Autofix: `DG_AUTOFIX_AUTO_MERGE=1`.
13. **User**: set `MERGE_POLICY_AGENT_MERGE=on` when agents may merge; unset is the kill switch. **Only after
    step 5** (the key move) and steps 10-12.

Not required by GitHub and so a policy only: "the author does not merge their own pull request".

## Bypasses

What an agent with the author App's rights (contents write, pull requests write) could try:

| Attempt | What stops it | Shown |
|---|---|---|
| Edit the gate or its caller in the pull request | the default branch's workflow runs; `.github/**` is tier 3 | sandbox #14 |
| Post a fake `merge-policy` status | ruleset pins the status to the policy App; `eligible.js` and the audit accept it only from `status_app` | stand-in only (#14): needs the App |
| Approve its own pull request | GitHub refuses; the gate ignores the author, commit authors and committers | sandbox #5, #6 |
| Approve with the workflow token | not the reviewer App; the setting must be off (step 6) | unit test; setting reasoned |
| Approve through another installed App with PR write (`claude`, `chatgpt-codex-connector`, `atlassian`, `exalate-issue-sync`, `board-genius-sync`) | only `reviewer_app` counts, by id and login | unit test |
| Push after the approval | status keyed to the head commit; dismiss stale; approval of the last push | sandbox #1 |
| Dismiss a human's request for changes (the agent App has pull requests write) | the gate reads who dismissed it from the timeline; only a human with write access who did not write the pull request lifts it | unit test; live: a dismissal re-runs the gate, which reads the timeline (sandbox `fx-*`) |
| Approve a large change through the reviewer App | `agent_approval` caps are applied by the gate, not only by the reviewer workflow | unit test |
| Hold the reviewer App's key elsewhere | dedicated App (activation step 2); its key only in the default-branch environment | reasoned |
| Lower its tier in `RISK.yaml` | read from the base; `RISK.yaml` is tier 3 | sandbox #8 |
| Retarget to a branch with a laxer `RISK.yaml` | base must be the default branch | sandbox #3 |
| Path with a line separator to slip past a rule | gate and resolver refuse: tier 3, blocked | sandbox #15 |
| Re-run an old gate run | needs actions write, which the agent App lacks. It re-reads the pull request and posts nothing if the head moved; with the head unchanged it posts a fresh decision, but with the caller and gate ref of the original run's commit: after a caller change (mode, `ref`, `stand_in`) an old run re-run by a person uses the old ones. Callers take the gate from `@main`; keep `stand_in` out of real callers | sandbox #1 (head moved); unchanged-head case reasoned |
| Race two runs so an older reading posts last (a push or manual run beside an event run) | one run per head commit; across groups the gate reads again when another run posted meanwhile | unit test of the sweep; ordering by reasoning |
| Make the gate fail so an older pass stays | a pass turns `pending` before reading; an error posts `failure` | unit test; sandbox `fx-*` |
| Merge with admin rights | `datagrokci` is no bypass actor; an admin merge is an audited override | sandbox #4, #13, #16 |
| Disable the ruleset | ruleset history copied to the audit issue | needs the App (403 with the workflow token) |
| Mint the agent App's token from a public workflow | step 5 | reasoned |
| Stacked pull request, base another PR branch | base must be the default branch | unit test |
| Draft, fork | blocked / never eligible | unit test |

## Limits

- An approval counts only on the head commit. A queue that updates the branch (`update-branch`) voids human
  approvals; carrying one over when the changed files are identical is designed, not built.
- If the gate cannot read the pull request on a manual run or the sweep before it knows the head, it posts
  nothing (the run fails); for every event that names the commit it posts `failure` there.
- Each evaluation of a passing pull request posts `pending` then `success` again (fail closed), two statuses
  per evaluation; the sweep skips passes.
- Not exercised: distinct author, reviewer and policy Apps (the sandbox uses the workflow token for all three),
  a human approving a human's pull request, or one human dismissing another's request for changes (one human),
  an agent's tier 1 pull request, forks and drafts (unit tests only), the merge queue, the sweep on a schedule.

## Tests

```sh
node --test merge-policy/gate/*.test.js
```
