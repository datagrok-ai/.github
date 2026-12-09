# Merge policy: reviews and the merge queue

Rulesets for `core`, `public` and `private`, the script that compares and applies them, a baseline report, and a
merge queue for the private repositories. Nothing here is active until someone runs `rulesets.sh apply`.
(S) marks a statement proven in a sandbox listed at the end.

## What GitHub gives us on the Team plan

| Need | core, private (private repos) | public |
|---|---|---|
| Rulesets, required approvals, dismiss stale approvals, last-push approval | native (S) | native |
| Author cannot approve their own pull request | native (S) | native |
| Author cannot merge their own pull request | not native: see "Objective 7: two readings" | same |
| Override that is logged | bypass "for pull requests only", listed in rule insights for one month (S) | same |
| Evaluate (dry-run) mode | no: the API accepts it, nothing is evaluated (S) | no |
| Merge queue | no: Enterprise Cloud only (S: `Invalid rule 'merge_queue'`) | native (S) |
| Auto-merge | native (S) | native |
| Audit log API | no (404); the audit log page and its export exist | same |
| Different reviewer per risk tier | not native: the `merge-policy` check (workstream J) | same |
| `pull_request_target` | runs | restricted by default: needs an Actions policy (S, below) |

**Who counts as an approver.** Any approving review from an account or App with pull request write access
counts toward the one approval, natively. Apps installed in the organization with pull requests: write
(`gh api orgs/datagrok-ai/installations`, 2026-12-09): `atlassian` (14320), `exalate-issue-sync` (18431),
`board-genius-sync` (27633), `chatgpt-codex-connector` (1144995), `claude` (1236702), `datagrokci` (4595447).
`grok-pulse` (4822850) has read only. The workflow token approves too where "Allow GitHub Actions to create and
approve pull requests" is on (`core`, `private` today): a workflow added in a pull request approves that pull
request, and the approval counts (S). A ruleset cannot say "a human" or "not this App": the `merge-policy` gate
(J) restricts who the approver may be, and must be a required check from stage 2.

## Stages

| Stage | What is applied | Effect |
|---|---|---|
| 1 | no ruleset. The `merge-policy` gate (J) reports without blocking; `baseline.sh` | the team sees what stage 2 would block |
| 2 | `rulesets/<repo>/stage2.json`: pull requests only, squash, 1 approval, stale approvals dismissed, last push approved by someone else, required check `merge-policy` | nobody merges without a second person |
| 3 | `stage3.json`: stage 2 + CI checks + up to date. `public`: native queue. `core`, `private`: branch up to date, `queue/` keeps it so | blocked: see "Required checks" |
| opt. | `core/strict.json`, `private/strict.json`: only the queue App updates master | the author cannot click merge |

Stage 1 is no disabled ruleset: a disabled ruleset is not evaluated, and evaluate mode is Enterprise only (S).
`baseline.sh` measured on 2026-12-09, last 100 merged pull requests:

| | merged by their author | approved by someone else | merged with a check not green | no check at all |
|---|---|---|---|---|
| core | 84 | 2 | 0 | 100 (no pull request CI yet) |
| public | 91 | 2 | 40 | 0 |
| private (16 merged in all) | 14 | 0 | 10 | 2 |

Direct pushes to master, first-parent commits without a pull request: `private` 36 of 44, `public` 52 of 100
(Jenkins among them). Stage 2 rejects every one that has no bypass.

Bypass actors (`rulesets.sh` fills in the ids):

| Actor | core | public | private | Why |
|---|---|---|---|---|
| Team `merge-override` (`BYPASS_TEAM_ID`), pull requests only | yes | yes | yes | the logged override, by a few named people instead of all six org admins |
| Jenkins-only App (`JENKINS_APP_ID`) | pull requests only | always | no | core: the nightly codegen sync opens and merges its own pull request (`metadata-rebuild.groovy:152-158`). public: the codegen sync (`:187`) and Release Datagrok (`release-datagrok.groovy:689`) push to master |
| `datagrokci` (4595447), always | no | yes | no | `js-api.yml:229` and `misc.yaml:256` push follow-up commits to master after publishing |

`core` had a `DeployKey` bypass: removed, `core`, `public` and `private` have no deploy keys and Jenkins uses
HTTPS App tokens (`ops/infra/jenkins/_libs/git.groovy:269`). Jenkins pushes to `release/**` and to `help` are
outside these rulesets.

## Before stage 2: ordered checklist

`rulesets.sh` refuses stage 2 and 3 files while a placeholder is unset, while `JENKINS_APP_ID` is the
`datagrokci` App, and, for a file that names `datagrokci`, while `DATAGROKCI_APP_KEY` is still an org or
repository secret visible to `public` or `help`.

1. **Jenkins gets its own App** (ops task, not part of this rollout; Jenkins' nightly and release behaviour must
   not change). Today Jenkins writes as `datagrokci`, whose key `DATAGROKCI_APP_KEY` is an org Actions secret of
   `public` and `help`: any developer can add a workflow in a same-repository branch and mint that App's
   token, so a bypass for it would let anyone push to master.
   1. Create an organization App "datagrok-jenkins": Contents and Pull requests: read and write, Metadata:
      read; no webhook. Install it on `core`, `public`, `help`, `private` (all repositories Jenkins writes to:
      list them from the `WITH_GITHUB` calls).
   2. Generate a private key; store it only in Jenkins, as a new credential of the same kind as `github_app`
      (App id + key). Never as a GitHub secret.
   3. Point `LIBS.GIT.WITH_GITHUB` (`ops/infra/jenkins/_libs/git.groovy`) at the new credential; run the
      codegen sync and a dry Release Datagrok against a test branch; check commit authorship.
   4. Export the App's id as `JENKINS_APP_ID`.
2. **`DATAGROKCI_APP_KEY` leaves the org secrets**: move it into an environment `publish` of `public`
   (deployment branches: `master` only) used by the publish jobs of `js-api.yml` and `misc.yaml`, and delete it
   from the org secrets (`help` does not use it today). The alternative: those jobs open a pull request instead
   of pushing; then remove `datagrokci` from `public/stage2.json` and `stage3.json`.
3. **The team `merge-override`**: two or three people; export its id (`gh api orgs/datagrok-ai/teams/merge-override
   --jq .id`) as `BYPASS_TEAM_ID`.
4. **The `merge-policy` App** (J): Commit statuses: write, Pull requests: read; key in an environment limited to
   `master` (S: a pull request workflow cannot read it). Export its id as `MERGE_POLICY_APP_ID`.
5. Turn off "Allow GitHub Actions to create and approve pull requests" on `core` and `private`.
6. The gate reports on every pull request, from a trigger that runs master's code. On `public`,
   `pull_request_target` needs an Actions policy (below).
7. Only then: `rulesets.sh diff` and `apply` stage 2, one repository at a time. On `public` and `private`, delete
   the classic branch protection of `master` afterwards; on `core`, the old ruleset `master: PRs only` (24076837).

### `pull_request_target` on public repositories: verified 2026-12-09

With no Actions policy on `sdlc-sandbox-public`, a `pull_request_target` workflow ended in `startup_failure`
(run 48287926444): "GitHub restricts `pull_request_target` on public repositories by default. To allow the event
trigger, configure an Actions policy." With the policy restored (`restrict_action_events`, allowed events
`pull_request_target`, workflow path `.github/workflows/prt-probe.yaml`) the same workflow ran (48288066779).
Source: https://github.blog/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2.
`datagrok-ai/public` has no Actions policy today: a gate on `pull_request_target` there needs one first. Not
established: whether the policy's workflow path limits which workflows may use the event (the reviewer saw a
second workflow outside the path run while the policy existed; not re-tested).

## Required checks (stage 3)

A required check must report on every pull request. A workflow filtered by `paths` or `paths-ignore` never
starts for some pull requests, and its required check then blocks them forever (S); a job skipped by `if`
counts as passed (S). So stage 3 requires only always-reporting gate jobs:

- `core`: `PR checks` (the gate job of `pr.yaml`). **Blocked on** core#2174 merged and its
  `paths-ignore: ['**/*.[mM][dD]']` removed: a Markdown-only pull request starts no run today.
- `private`: only `merge-policy`. **Blocked on** `workspace.yaml` (private) dropping its `pull_request:
  paths:` filter, moving the path test into the job (`if`), and gaining an always-running gate job; then that
  job becomes the required check.
- `public`: only `merge-policy`. **Blocked on** the same change in `public`'s `workspace.yaml` (its
  `pull_request` trigger has `paths:` too), and on the gate reporting on merge-group commits (contract below). public#4868 adds `merge_group` to `workspace.yaml`; even
  then the queue would catch compile breaks only: type-check and lint are `continue-on-error`, and no tests run.

Other `public` workflows would not publish from a merge group: npm publishing is gated on
`github.ref == 'refs/heads/master'`. The exception is the deploy job of `python-api.yml:145`, which would run.
Do not add `merge_group` there.

## Contract with the `merge-policy` gate (J)

- Posts the status `merge-policy` with its own App (the ruleset pins `integration_id`), on every pull request,
  from code on master.
- Decides who may approve: a ruleset counts any App's approval (see "Who counts as an approver").
- On `public` stage 3: reports `merge-policy` on the merge-group commit too (`merge_group` event), or the native
  queue waits and ejects every group. `rulesets.sh` warns when it applies such a file.
- The durable audit job (J): rule insights keep a bypass for one month, with no reason, and disabling a ruleset
  is a silent override: merges while it is disabled leave no rule-suite entry, and six of the 13 org members
  are admins who can disable it. The job, daily: reads bypass rule suites with their `rule_evaluations`
  (`rulesets.sh bypasses`) and the history of each ruleset (`rulesets.sh history`: every edit, disable and
  enable, with actor and time); appends new entries to one audit issue; flags a bypass whose pull request has
  no comment starting with `override:`.

## Commands

```sh
export MERGE_POLICY_APP_ID=<id> JENKINS_APP_ID=<id> BYPASS_TEAM_ID=<id>
./baseline.sh 100                                                     # stage 1 report
./rulesets.sh live datagrok-ai/core                                   # what guards master now
./rulesets.sh diff datagrok-ai/core rulesets/core/stage2.json         # live against the file, and a token
./rulesets.sh apply datagrok-ai/core rulesets/core/stage2.json <token>
./rulesets.sh history datagrok-ai/core 'master: merge policy'
./rulesets.sh bypasses datagrok-ai/core month                         # every override and the rule it broke
./test.sh && queue/test.sh                                            # no network
```

`apply` takes the token `diff` printed: a hash of the repository, the live ruleset and the file. If anyone
changed the live ruleset since, the token no longer matches and nothing is applied. A file applies only to the
repository in its `_meta.repo`. Two rulesets of the same name stop the script. It never deletes.

## Override

A member of `merge-override` writes `override: <reason>` on the pull request, then ticks "Merge without waiting
for requirements to be met (bypass rules)" or runs `gh pr merge --admin`. Direct pushes stay rejected for them
(S). GitHub records who, when and which rule failed (`rulesets.sh bypasses`) for one month, never the reason.

## Rollback

`./rulesets.sh disable <repo> 'master: merge policy'`, then again with the token it prints. It needs no App ids.
For `core`, only while `master: PRs only` still exists. Queue: delete `merge-queue.yaml`.

## Objective 7: two readings

- **Native** (stages 2 and 3): a second person must approve; the author may still click merge.
- **Strict** (`strict.json`, optional, `core` and `private`): a second ruleset with the `update` rule ("Restrict
  updates") whose only bypass is the queue App (and Jenkins on `core`). It is separate so that the App's
  bypass covers only that rule: what the App merges still needs the approval and checks of `master: merge
  policy`. Humans enable auto-merge; the queue App merges (the `merge` step of the queue). Sandbox result below.
  On `public` the native queue already does the merging once stage 3 is active.

## The queue for core and private

`queue/merge-queue.yaml` with `queue/merge-queue.sh` (copied to `.github/`):

1. Triggers: a push to master (a merge: the next one's turn); `pull_request_target` `auto_merge_enabled`;
   an approval of a queued pull request (job `kick` starts a dispatch, since that event cannot open the
   environment); a required-check workflow that did not succeed; manual dispatch.
2. One run reads all open pull requests against the default branch (`-L 1000`), then changes at most one, and
   ends. Nothing polls or waits. Concurrency group `merge-queue`, never cancelled in progress.
3. Queue: auto-merge on, approved, not draft, same repository, in the order auto-merge was enabled.
4. Every queued pull request that conflicts or whose required check failed: one comment (marker per head commit),
   auto-merge off.
5. Then the first one: behind master, `update-branch` with the App token (expected head commit); up to date and
   checks running, nothing; up to date, approved, green and still open (auto-merge did not fire),
   `gh pr merge --match-head-commit` under the rules, and if GitHub refuses, the refusal goes into the
   comment and the pull request leaves the queue.
6. GitHub's auto-merge merges it when its checks pass; that push starts the next run.
7. Every `gh` call is tried twice; the state is read completely before anything is written; a failure ends
   the run red.
8. `release/**` and other bases are never touched.
9. `merge-queue.sh --dry-run [state.json]` prints the decision; `--record` prints the state; `queue/test.sh`.

The App (`MERGE_QUEUE_APP_ID`, `MERGE_QUEUE_APP_KEY` in the environment `merge-queue`, deployment branch master):
Contents, Pull requests and Workflows: write; Actions, Checks, Commit statuses: read. It is not a bypass actor
of `master: merge policy`.

Limits: one pull request at a time, no batching. A required check that never finishes on the first pull request
holds the queue. More than 1000 open pull requests are not supported. GitHub keeps one pending run per
concurrency group: extra triggers are cancelled, harmless since each run reads everything.

### Cost: three options for `core` (about 400 merged pull requests in 30 days) and `private`

| Option | Extra cost a month | What it gives |
|---|---|---|
| A. This queue with "up to date" required | CI re-runs once per queued pull request that is behind: ~9 billed min each with affected-test selection (core#2207, a model, not measured) + 2 queue jobs of under 30 s, billed 1 min each (measured): ~400 x 11 = ~4,400 min. The 3,000 included minutes are shared by all private repositories; beyond them, at $0.006/min (Linux 2-core list price, check the billing page) ~$26 | serial, every merge tested on top of the previous one |
| B. Enterprise Cloud | +$17 per user, 14 seats: $238 (50,000 min included) | native queue with batching, evaluate mode, audit-log API |
| C. No "up to date" requirement on `core`, `private` | $0 | approvals and checks as stage 2; a logical conflict between two green pull requests reaches master; Jenkins nightly is the net |

Recommendation: C until core#2174 makes `PR checks` required, then A on `core`; C on `private` (16 merged pull
requests a month). The choice is the user's.

## Sandboxes

- `datagrok-ai/sdlc-sandbox-private`: ruleset as stage 3 for a private repository, the queue (the workflow
  token stands in for the App, see "Sandbox results").
- `datagrok-ai/sdlc-sandbox-public`: native merge queue; `pull_request_target` probe.

### Sandbox results

`datagrok-ai/sdlc-sandbox-private`, 2026-12-09. The workflow token stands in for the App: its updates start
CI runs that wait for approval, approved by hand (the App's behaviour here is unproven).

| Scenario | Pull requests | Result |
|---|---|---|
| Three good ones, all behind master, enabled together | #43, #44, #45 (master moved by #46) | updated and merged in order, each on top of the previous: runs 48290103505, 48290291789, 48290464477; ~1 min wall clock and 2 billed min (1 queue job, 1 CI run) per merged pull request |
| Up to date when enabled | #49 | merged by auto-merge with no update |
| Logical conflict: green alone, red on top of #49 | #50 | updated (240bec8), red; master moved twice quickly (#90, #91): updated again (dbc3abf), red; removed with one comment, auto-merge off (run 48292155145) |
| Merge conflict | #51, #52 | #51 merged; #52 removed with one comment; auto-merge enabled again on the same commit: removed again, still one comment |
| Approved after auto-merge was enabled | #54 (authored by the workflow token, approved by a person) | job `kick` (48292276160) dispatched the queue; updated (48292275695), merged 11:35:39 |
| 36 open filler pull requests newer than the queued ones | #53, #55-#89 | the queued ones (older than the 30 newest) were found and handled |
| Transient failure | #95 | update call failing twice (simulated `gh`): run red, exit 1, pull request unchanged; next run updated it, merged |
| Strict reading (`private/strict.json`, bypass: the `claude` App as a stand-in) | #97 | a person: `gh pr merge` "the base branch policy prohibits the merge"; `--admin` "Cannot update this protected ref"; auto-merge can be enabled, the pull request stays BLOCKED (auto-merge merges as the person who enabled it). The queue's merge with a token that is no bypass actor was refused (48293764574). A merge by the bypass App itself: not proven (no key). Ruleset removed after the probe. |
| `rulesets.sh` on the sandbox | ruleset 29092687 | `apply` with a stale token refused; `private/stage2.json` applied with its token (a Team actor is `{"actor_id": <team id>, "actor_type": "Team", "bypass_mode": "pull_request"}`, accepted), `diff` then showed no difference; the original restored. GitHub Actions (15368) cannot be a bypass actor: "must be part of the ruleset source or owner organization" |

Not proven: the App token (runs start without approval; `workflow_run` fires after a run the App's update
started: after a run started by the workflow token it did not, so the red #50 waited for a manual dispatch);
billed minutes on `core`'s real CI.
