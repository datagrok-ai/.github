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
  who wrote the pull request: its author, the author or committer of any of its commits. Two Apps are the same
  account only by numeric id and login together.
- A human is an account of type `User` with `write`, `maintain` or `admin` on the repository. A bot is never a
  human. The only bot whose approval counts is `reviewer_app` of the policy file.
- A pull request opened by a bot merges without a human approval only when it is eligible for agent merge
  (`agent_prs_without_human: eligible_only`, the default). `by_tier` lets the reviewer App approve a bot's tier 1
  pull request, as `SDLC.md` reads; then a person, or any App with write access, can merge it.
- A request for changes from a human with write access or from the reviewer App blocks, on any commit, until
  that reviewer approves or the review is dismissed.
- Required checks are listed in the policy file. Missing or running: the gate waits. Failed, cancelled, timed
  out, neutral or skipped: blocked. `"optional": true` accepts missing, skipped and neutral, never failed.
- The base must be the default branch of the repository. Draft: blocked.
- Any failed API call, an incomplete list (files over 3000, commits over 250, more pages than the gate reads),
  a commit whose author GitHub cannot name, an invalid policy file, a head commit that moved: blocked.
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
| `reviews[]` | latest review of each reviewer: `reviewer`, `state`, `commit_id`, `kind` (`human`, `reviewer_app`, `other`), `counted`, `why` |
| `checks[]` | `name`, `app_id`, `optional`, `result` (`success`, `pending`, `missing`, `failed`, `neutral`, `skipped`, `unknown`), `ok` |
| `mergeable_by_policy`, `agent_merge_eligible` | the two answers |
| `state` | `success`, `pending` (waiting for an approval or a check) or `failure` |
| `reasons[]` | `code`, `detail`, `blocks` (false: waits) |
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

## When it runs

Only code of the default branch may decide. `pull_request` and `pull_request_review` take the workflow from
the pull request, so they are never callers.

| Repository | Trigger |
|---|---|
| private (`core`, `private`) | `pull_request_target` for the pull request itself; `workflow_run` of a do-nothing ping for reviews and of the CI workflows for checks |
| `public` | `workflow_run` only: of a ping on `pull_request` and `pull_request_review`, and of the CI workflows (`pull_request_target` is off there by default) |
| all | `workflow_dispatch` with a number |

Callers: [examples/](examples). The ping workflow decides nothing; a pull request that deletes it only loses
re-evaluation on its own reviews.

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

## Tests

```sh
node --test merge-policy/gate/*.test.js
```
