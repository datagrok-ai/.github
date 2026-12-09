# Merge policy

Rulesets for `core`, `public` and `private`, the script that compares and applies them, and a baseline report.
Nothing here is active until someone runs `rulesets.sh apply`. (S): proven in a sandbox.

## What the Team plan gives

| Need | core, private | public |
|---|---|---|
| Rulesets, required approvals, dismiss stale approvals, last-push approval | native (S) | native |
| Author cannot approve their own pull request | native (S) | native |
| Author cannot merge their own pull request | not native: see "Objective 7" | same |
| Logged override | bypass "for pull requests only", in rule insights for one month (S) | same |
| Evaluate (dry-run) mode | no (S) | no |
| Merge queue | no: Enterprise Cloud only (S) | native (S) |
| Audit log API | no | no |
| Reviewer per risk tier | the `merge-policy` gate (J) | same |
| `pull_request_target` | runs | needs an Actions policy (S) |

`core` and `private` get no merge queue and no "up to date" rule: a logical conflict between two green pull
requests can reach master, and Jenkins nightly is the net. A native queue would need Enterprise Cloud
(+$17 per user a month).

**Approvers.** Any approval by an account or App with pull request write access counts. Apps with that access
(2026-12-09): `atlassian` (14320), `exalate-issue-sync` (18431), `board-genius-sync` (27633),
`chatgpt-codex-connector` (1144995), `claude` (1236702), `datagrokci` (4595447). The workflow token approves
too where "Allow GitHub Actions to create and approve pull requests" is on (`core`, `private`) (S). Only the
`merge-policy` gate (J) can restrict who approves, so it is a required check from stage 2.

## Stages

| Stage | Applied | Effect |
|---|---|---|
| 1 | nothing; the gate reports, `baseline.sh` | the team sees what stage 2 would block |
| 2 | `rulesets/<repo>/stage2.json`: pull requests only, squash, 1 approval, stale approvals dismissed, last push approved by someone else, required `merge-policy` | nobody merges without a second person |
| 3 | `stage3.json`: stage 2 + CI checks; `public` also the native queue | blocked: see "Required checks" |
| opt. | `core/strict.json`, `private/strict.json`: only a merging App updates master | the author cannot click merge |

`baseline.sh`, last 100 merged pull requests, 2026-12-09:

| | merged by their author | approved by someone else | merged with a check not green | no check |
|---|---|---|---|---|
| core | 84 | 2 | 0 | 100 |
| public | 91 | 2 | 40 | 0 |
| private (16 in all) | 14 | 0 | 10 | 2 |

Direct pushes to master (Jenkins among them): `private` 36 of 44, `public` 52 of 100. Stage 2 rejects every
one without a bypass.

| Bypass actor | core | public | private | Why |
|---|---|---|---|---|
| Team `merge-override` (`BYPASS_TEAM_ID`), pull requests only | yes | yes | yes | the logged override |
| Jenkins-only App (`JENKINS_APP_ID`) | pull requests only | always | no | codegen sync; Release Datagrok pushes to public master |
| `datagrokci` (4595447), always | no | yes | no | `js-api.yml`, `misc.yaml` push after publishing |

## Before stage 2

`rulesets.sh` refuses while a placeholder is unset or not numeric, while two placeholders share an id, while
any App id is `datagrokci`, and, for a file that names `datagrokci`, while `DATAGROKCI_APP_KEY` is an org
secret or a repository secret, or cannot be checked.

1. **Jenkins gets its own App** (ops task). Today Jenkins writes as `datagrokci`, whose key is an org secret of
   `public` and `help`: any developer could mint its token. Create "datagrok-jenkins" (Contents and Pull
   requests: write), install it where Jenkins writes, keep its key only in Jenkins, point
   `LIBS.GIT.WITH_GITHUB` at it, export its id as `JENKINS_APP_ID`.
2. **`DATAGROKCI_APP_KEY` leaves the org secrets**: into an environment `publish` of `public` (master only), or
   the publish jobs open a pull request and `datagrokci` leaves `public/stage*.json`.
3. **Team `merge-override`**, two or three people: `BYPASS_TEAM_ID`.
4. **The `merge-policy` App** (J): Commit statuses: write, Pull requests: read; key in a master-only
   environment. `MERGE_POLICY_APP_ID`.
5. Turn off "Allow GitHub Actions to create and approve pull requests" on `core` and `private`.
6. The gate reports on every pull request from master's code; on `public`, `pull_request_target` needs an
   Actions policy first (none today).
7. `rulesets.sh diff`, then `apply`, one repository at a time. Then remove the classic protection of master on
   `public` and `private`, and the ruleset `master: PRs only` (24076837) on `core`.

## Required checks (stage 3)

A required check must report on every pull request: a workflow filtered by `paths` never starts for some and
blocks them forever (S); a job skipped by `if` counts as passed (S).

- `core`: `PR checks`, a commit status posted by core's `pr.yaml`. **Blocked on** core#2174 merged and its
  `paths-ignore` removed.
- `private`: only `merge-policy`. **Blocked on** `workspace.yaml` dropping `paths:` and gaining an always-running
  gate job, which then becomes required.
- `public`: only `merge-policy`. **Blocked on** the same change in its `workspace.yaml`, and the gate reporting
  on merge-group commits (public#4868). Do not add `merge_group` to `python-api.yml`: its deploy job would run.

## Contract with the `merge-policy` gate (J)

- Posts the status `merge-policy` with its own App (the ruleset pins `integration_id`) on every pull request.
- Decides who may approve.
- On `public` stage 3, also reports on the `merge_group` commit, or the queue ejects every group.
- Audit, daily: bypasses (`rulesets.sh bypasses`) and ruleset history (`rulesets.sh history`) into one issue;
  flags a bypass without an `override:` comment. Rule insights keep a bypass one month, and disabling a
  ruleset leaves no trace there.

## Commands

```sh
export MERGE_POLICY_APP_ID=<id> JENKINS_APP_ID=<id> BYPASS_TEAM_ID=<id>
./baseline.sh 100                                                # stage 1 report
./rulesets.sh live datagrok-ai/core                              # what guards master now
./rulesets.sh diff datagrok-ai/core rulesets/core/stage2.json    # the difference, and a token
./rulesets.sh apply datagrok-ai/core rulesets/core/stage2.json <token>
./rulesets.sh history datagrok-ai/core 'master: merge policy'
./rulesets.sh bypasses datagrok-ai/core month
./test.sh                                                        # no network
```

The token is a hash of the repository, the live ruleset and the file: if the live ruleset changed since
`diff`, nothing is applied. A file applies only to its `_meta.repo` (and to `datagrok-ai/sdlc-sandbox-*`).

## Override

A member of `merge-override` comments `override: <reason>`, then merges with "bypass rules" or
`gh pr merge --admin`. Direct pushes stay rejected (S).

## Rollback

`./rulesets.sh disable <repo> 'master: merge policy'`, then again with the token it prints.

## Objective 7

- **Native** (stages 2, 3): a second person approves; the author may still click merge.
- **Strict** (`strict.json`, optional): a separate ruleset with "Restrict updates", bypassed only by a merging
  App (`MERGE_QUEUE_APP_ID`), Jenkins on `core`, and `merge-override`. No such App exists: the self-built
  queue was dropped. Sandbox: a person's `gh pr merge` and `--admin` were both refused.

## Sandboxes

`datagrok-ai/sdlc-sandbox-private` (stage 3 for a private repository, strict reading, `rulesets.sh` apply,
stale-token refusal and restore on ruleset 29092687) and `datagrok-ai/sdlc-sandbox-public` (native queue,
`pull_request_target` probe: `startup_failure` without an Actions policy, run 48287926444; runs with it,
48288066779).
