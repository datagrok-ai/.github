# Merge policy: reviews and the merge queue

Rulesets for `core`, `public` and `private`, the script that compares and applies them, and a merge queue
for the private repositories. Nothing here is active until someone runs `rulesets.sh apply`.
Evidence for every statement marked (S) is in the sandboxes listed at the end.

## What GitHub gives us on the Team plan

| Need | core, private (private repos) | public |
|---|---|---|
| Rulesets, required approvals, dismiss stale approvals, last-push approval | native (S) | native |
| Author cannot approve their own pull request | native (S) | native |
| Admin override that is logged | native: bypass "for pull requests only", listed in rule insights (S) | same |
| Required reviewers by path (teams) | native (S: blocks; approval by a team member not exercised) | same |
| Evaluate (dry-run) mode | no: the API accepts it, nothing is evaluated (S) | no |
| Merge queue | no: Enterprise Cloud only (S: `Invalid rule 'merge_queue'`) | native (S) |
| Auto-merge | native (S) | native |
| Audit log API | no (404); the audit log page and export exist | same |
| "Different reviewer per risk tier" | not native: needs the `merge-policy` check | same |

## Target configuration

One ruleset per repository, `master: merge policy`, in three stages (`rulesets/<repo>/stageN.json`):

| Stage | Ruleset | Effect |
|---|---|---|
| 1 | stage 2 rules, `enforcement: disabled` | none. Review the rules in the UI; `merge-policy` runs as a report. |
| 2 | pull requests only, squash, 1 approval, stale approvals dismissed, last push approved by someone else, required check `merge-policy` | nobody merges alone |
| 3 | stage 2 + required CI checks + queue | `public`: native merge queue. `core`, `private`: branch must be up to date, `queue/merge-queue.yaml` keeps it so |

Bypass in every stage: organization admins, for pull requests only. `core` keeps its deploy-key bypass.

### What is not native

- **`merge-policy`**: a required check posted by a dedicated GitHub App and pinned to it in the ruleset
  (`integration_id`). It adds what a ruleset cannot say: tier 2 and 3 need a human approval, tier 3 a risk note.
  A check pinned to GitHub Actions is not enough: any workflow in a pull request can post it (S).
- **The second-agent approval** is a normal approving review by that App, or by a second App. It must not come
  from the workflow token: with "Allow GitHub Actions to create and approve pull requests" on (`core`,
  `private` today) a workflow added in a pull request approves that pull request, and the approval counts (S).
- **The queue for `core` and `private`**: `queue/merge-queue.yaml` + `merge-queue.sh`. A developer enables
  auto-merge; the workflow updates the oldest queued pull request from master, CI runs on the result, GitHub
  merges it, or the workflow removes it with a comment (S).

## Before each stage

Stage 2, every repository:
1. Create the GitHub App for `merge-policy` (permissions: commit statuses write, pull requests write, contents
   read), install it on the three repositories, keep its key in an environment limited to `master` (S: a
   pull request workflow cannot read such a secret). Export its id as `MERGE_POLICY_APP_ID`.
2. Turn off "Allow GitHub Actions to create and approve pull requests" on `core` and `private`.
3. `merge-policy` reports on every pull request, from a trigger that runs master's code.
4. `public` and `private` take direct pushes to master today (52 and 80 of the last 100 commits), Jenkins among
   them on `public` (nightly codegen sync). Stage 2 rejects them: move them to pull requests or give the Jenkins
   identity a bypass first.
5. `public`, `private`: delete the classic branch protection of `master` after the ruleset is active (the
   ruleset carries linear history for `public`).

Stage 3:
1. Each required CI check must report on every pull request. Today all of them are filtered by path
   (`paths`, `paths-ignore`), and a required check that never starts blocks the pull request (S). Move the
   filter into the job: a job skipped by `if` counts as passed (S).
2. `core`: core#2174 merged (`Dart analysis`, `Dart unit tests`).
3. `public`: public PR "CI: Workspace runs for merge groups" merged. Only `workspace.yaml` gets `merge_group`.
   Do not add it to `packages.yaml`, `libraries.yaml`, `js-api.yml`, `tools.yml`, `misc.yaml`, `python-api.yml`,
   `docusaurus.yaml`, `linter.yaml`: they treat every event except `pull_request` as a release and would
   publish from a merge group. A required check whose workflow lacks `merge_group` never reports in the queue.
4. `core`, `private`: enable auto-merge in the repository settings; copy `queue/` in.

## Commands

```sh
export MERGE_POLICY_APP_ID=<id>
./rulesets.sh live datagrok-ai/core                                   # what guards master now
./rulesets.sh diff datagrok-ai/core rulesets/core/stage2.json         # live against the file
./rulesets.sh apply datagrok-ai/core rulesets/core/stage2.json --yes-change-core
./rulesets.sh bypasses datagrok-ai/core month                         # every override
```

After `core` stage 2 is active, delete the old ruleset `master: PRs only` (24076837): its rules are included.

## Override

An organization admin opens the pull request, writes the reason in a comment, ticks "Merge without waiting
for requirements to be met (bypass rules)" or runs `gh pr merge --admin`. Direct pushes stay rejected, for
admins too (S). GitHub records who, when and which rule failed in Settings > Rules > Insights and in
`rulesets.sh bypasses`; it does not record a reason, so the comment is the reason. Rule insights reach back
one month: a scheduled job should copy `bypasses` into an issue or Slack to keep them longer (not built).

## Rollback

`./rulesets.sh apply <repo> rulesets/<repo>/stage1.json --yes-change-<repo>` disables the ruleset in one call
(or set it to Disabled in the UI). For `core`, do it only while `master: PRs only` still exists, or apply
stage 1 and re-create that ruleset. Queue: delete `merge-queue.yaml`; pull requests then merge by hand again.

## Costs

- GitHub App: free, no seat. A machine user would take a seat ($4 a month).
- Native queue for `core` and `private` needs Enterprise Cloud: $21 per user a month against $4 now,
  14 seats: $294 against $56 a month.
- The queue job waits while CI runs, on a metered runner for `core` and `private`: about one runner minute
  per minute of CI for each queued pull request that was behind master.

## The queue for core and private: limits

- Proven with the workflow token only. A bot's update leaves the pull request's runs waiting for approval;
  the script approves them. With an App token the runs may start on their own: not tested.
- One pull request at a time, no batching. An approval that arrives after auto-merge was enabled does not
  start the queue: the next merge or a manual run of the workflow does.
- Once in five green passes GitHub did not merge an up-to-date, approved, green pull request within the
  timeout; it merged after re-queueing. Cause unknown.

## Sandboxes

- `datagrok-ai/sdlc-sandbox-private`: ruleset as stage 3 for a private repository, the queue workflow,
  pull requests 1 to 18 with the experiments.
- `datagrok-ai/sdlc-sandbox-public`: native merge queue, pull requests 1 to 8.
