# Risk tiers

Every path of a repository has a risk tier and an owner, written in `RISK.yaml` at the root of the
repository. The tier of a pull request is the highest tier of the paths it changes, and it decides who
must review the pull request and whether an agent may merge it. The policy is the Autonomy section of
`core/docs/dev/processes/SDLC.md`.

`RISK.yaml` is where the owner of a path is decided. It cannot silently disagree with the two other places
that name owners: the `author` of a `package.json` is checked against it on every push, and the reviewer
rules of the autofix pipeline are generated from it ([Owners](#owners)).

A repository without a `RISK.yaml` resolves to tier 3 for every path. core, public, private and .github
have one. Follow-ups, not started: help, grok-connect, data, landing, ops, crux, misc.

## Tiers

[tiers.json](tiers.json) defines them once for all repositories.

| Tier | What | Review by | Risk note | Agent may merge without a human |
|---|---|---|---|---|
| 0 | docs, tests, help, release notes | a second agent | no | yes |
| 1 | plugins, non-core packages | a human or a second agent | no | no |
| 2 | JS API, grid, viewers, core client and server | a human | no | no |
| 3 | security, auth, migrations, infra | a human | yes | no |

An agent may implement a change of any tier. The author never counts as the reviewer. Who merges: tier 0,
an agent or a human, after the review; tier 1, a human, after a review by a human or a second agent;
tiers 2 and 3, a human.

## RISK.yaml

The file is JSON, which is also YAML, with whole-line `#` comments. Node reads it without a YAML
library, and any YAML tool reads it too. Nothing else of YAML is allowed.

```yaml
{
"version": 1,
"rules": [
  # General rules first.
  {"path": "packages/**",               "tier": 1, "owner": "@LaykDimon"},
  {"path": "packages/Chem/**",                     "owner": "@drizhina"},
  {"path": "packages/*/dockerfiles/**", "tier": 3, "note": "images that run on the server"},
  {"path": ".github/**",                "tier": 3, "owner": "@alex-aprm"},
  {"path": "RISK.yaml",                 "tier": 3, "owner": "@Aleksashka11"}
]
}
```

| Key | Value |
|---|---|
| `path` | Pattern, from the repository root, case-sensitive. `*` matches inside one path segment. A `**` segment matches any number of segments. No other wildcards. |
| `tier` | 0 to 3. |
| `owner` | `@login` or `@datagrok-ai/team`: who answers for the path and is asked to review. One owner. |
| `review` | Optional, with `tier`: `human_or_agent` or `human`, when stricter than the tier. |
| `agent_merge` | Optional, with `tier`: `false`, when the tier would allow it. |
| `note` | Optional: why the tier. |
| `owner_note` | Optional, with `owner`: why the owner is not the author a package manifest names (a departure, a hand-over). The owners check accepts nothing else for that. |

A rule gives a tier, an owner, or both. The file holds at most 2000 rules, a pattern at most 256
characters, and a key may appear once in an object: a repeated key makes the file invalid.

### Samples

```yaml
"samples": [
  {"path": "server/datlas/lib/src/grok_server.dart", "min_tier": 3, "note": "authentication of every request"},
  {"path": "server/datlas/test/users/saml_test.dart", "min_tier": 0, "agent_merge": false}
]
```

Optional, after `rules`: paths that must never fall below a tier, or never be merged by an agent. They are
checked every time the file is read. A file whose rules break a sample is invalid as a whole, so a later
rule cannot lower a sensitive path unseen: the pull request that adds it is told so in its comment.

### Precedence

- A path takes its tier from the **last** rule that matches it and gives a tier.
- It takes its owner from the last rule that matches it and gives an owner.
- Order is the only precedence. A longer pattern does not win over a shorter one.
- `.github/**` and `RISK.yaml` are tier 3 whatever the file says: they decide the tier.
- A pattern that matches every path, such as `**`, is refused. Classify each top-level area.
- A pattern that is not tied to one top-level name (`**/*.md`, `*/README.md`) only refines paths that
  another rule already covers. On its own it classifies nothing: a new top-level directory is
  unclassified even if it holds only `.md` files.
- A path is classified when it has a tier and an owner.
- `review` and `agent_merge` can only tighten a tier. A pull request takes the strictest of its paths.

### When there is no answer

The resolver then gives the safest answer: tier 3, review by a human, no merge by an agent, and
`"status": "fallback"` with the reason:

| Reason | When |
|---|---|
| `unclassified-paths` | A changed path has no tier. New top-level directories land here. |
| `no-owner` | A changed path has a tier and no owner. |
| `unsafe-path` | A path has a control or format character, a line separator or an empty, `.` or `..` segment. |
| `link-changed` | A changed path is a symbolic link or a submodule pointer. |
| `risk-file-invalid` | `RISK.yaml` is missing or invalid. |
| `changed-paths-incomplete` | The list of changed files is incomplete: GitHub lists at most 3000. |
| `inputs-changed` | The head or the base of the pull request moved while the report was computed. |
| `file-modes-unknown` | The file modes could not be read, so links cannot be told from files. |

Two reasons leave the tier as computed, with status `ok`, and only forbid a merge by an agent:
`base-not-default` (the pull request targets a branch other than the default one, whose `RISK.yaml`
anyone with write access could have written) and `no-changes` (no changed paths).

`base-not-default` is intended: a pull request into a release branch is never merged by an agent, whatever
its tier. To allow it later for chosen branches, the resolver would judge such a pull request by the
`RISK.yaml` of the default branch (the reviewed one) instead of the base branch, and `pr.js` would pass
`base-not-default` only for branches outside a list kept in this repository; both are a change here, tier 3.

A path listed twice by GitHub (a file that becomes a link or a submodule is `removed`, then `added`) is
one entry with the stricter answer of the two; the file mode is read from both the base and the head.

## Resolver

[resolve.js](resolve.js) is plain Node, with no dependencies.

```bash
set -o pipefail   # without it a failed git reads as "no paths"
# The decision for a set of paths. --raw carries the file modes, which show links.
git diff --raw -z --no-renames origin/master...HEAD | node resolve.js --risk RISK.yaml --raw

# Paths without a tier or an owner. Exit code 1 if there are any, or if RISK.yaml is invalid.
git ls-files -s -z | node resolve.js --coverage --risk RISK.yaml -s -z
```

Input is one path per line, NUL-separated paths with `-z`, `git ls-files -s -z` records with `-s -z`, or
`git diff --raw -z` records with `--raw`. No paths at all is an error (exit 1) unless `--allow-empty`.
Matching takes time proportional to pattern length times path length: no regular expressions.

### Decision

```json
{
  "schema": 1,
  "status": "ok",
  "reasons": [],
  "tier": 2,
  "required_review": "human",
  "risk_note_required": false,
  "agent_implement_allowed": true,
  "agent_merge_allowed": false,
  "owners": ["@skalkin", "@drizhina"],
  "tiers": {"1": 1, "2": 1},
  "unclassified": [],
  "paths": [
    {"path": "js-api/src/grid.ts", "change": "modified", "tier": 2, "owner": "@skalkin",
      "pattern": "js-api/**", "rule": 7, "floor": false, "fallback": null},
    {"path": "packages/Chem/src/package.ts", "change": "modified", "tier": 1, "owner": "@drizhina",
      "pattern": "packages/**", "rule": 37, "floor": false, "fallback": null}
  ]
}
```

| Field | Meaning |
|---|---|
| `status` | `ok`, or `fallback` when the tier is 3 for one of the reasons above. |
| `reasons` | Why the answer is stricter than the paths alone. With status `ok`: only `base-not-default`, `no-changes`. |
| `tier` | Highest tier of the paths. 0 when nothing changed. |
| `required_review` | `agent`, `human_or_agent` or `human`. |
| `agent_merge_allowed` | `true` only with status `ok`, no reasons, and when the tier and every matched rule allow it. |
| `owners` | Owners of the changed paths, highest tier first. |
| `tiers` | Number of paths in each tier. |
| `unclassified` | Changed paths without a tier. |
| `paths[].change` | `added`, `modified`, `removed`, `renamed`, or `renamed-from` for the old path of a rename. |
| `paths[].pattern`, `rule` | The rule that gave the tier, and its number in the file; `null` for an unclassified path. |
| `paths[].floor` | `true` when the path was raised to tier 3 as a protected path. |
| `paths[].fallback` | The reason this path is tier 3 whatever its rule says, or `null`. |

The workflow adds, for a pull request:

| Field | Meaning |
|---|---|
| `declared_tier` | Tier ticked in the description, or `null` unless exactly one is ticked. |
| `tier_mismatch` | `true` when it differs from `tier`; `null` when none is declared. |
| `base_is_default` | `false` when the pull request targets a branch other than the default one. |
| `pull_request` | `repository`, `number`, `base_ref`, `default_branch`, `base_sha`, `risk_sha` (the commit `RISK.yaml` was read at), `head_sha`, `changed_files`, `listed_files`. |
| `proposed_risk_file` | Only when the pull request changes `RISK.yaml`: `valid`, `error`, `unclassified_count`, `unclassified` (first 50) for its version of the file. `valid` is `null` when the check could not run (an API error, or more than 5 s). |

`schema` rises when a field is removed, renamed or changes its meaning. New fields do not raise it.

**A decision is for one commit.** `pull_request.head_sha` says which. Whoever acts on a decision must
compare it with the head of the pull request at that moment. Nothing re-runs the report of open pull
requests when `RISK.yaml` changes on the base branch: a merge gate must compute the decision again at
merge time, from the base branch, with this resolver.

## Workflow

[risk-tier.yaml](../.github/workflows/risk-tier.yaml) is a reusable workflow. A repository calls it:

```yaml
name: Risk tier
on:
  pull_request_target:
    types: [opened, synchronize, reopened, edited, ready_for_review]
  push:
    branches: [master]

permissions: {}

jobs:
  risk:
    uses: datagrok-ai/.github/.github/workflows/risk-tier.yaml@main
    permissions:
      contents: read
      pull-requests: write
```

On a pull request it writes the job summary, one comment that it keeps up to date, the artifact
`risk-tier-<head sha>` (`risk-tier.json`, the whole decision) and the outputs `tier`,
`agent_merge_allowed`, `head_sha` and `decision` (the decision without `paths`). It never fails the pull
request. Every way out of the job that did not compute a decision (no resolver at `ref`, an error, a
timeout) gives the outputs `tier=3` and `agent_merge_allowed=false`, no artifact, and a comment that says
"not computed for `<sha>`: treated as tier 3". No decision means tier 3.

The comment names the commit it is for. The job rewrites the comment of an earlier commit as soon as it
starts. Artifacts of earlier runs stay downloadable for 30 days: take the one named after
`pull_request.head_sha`, never the newest by date.

On a push it checks out the file list and the `package.json` files, and fails when a path has no tier or
no owner, when `RISK.yaml` is invalid, or when an owner disagrees with a manifest.

### What a pull request can change

The job never checks out or runs anything of the pull request. It reads the file list, the file modes
and the description through the API, as data. It reads `RISK.yaml` at the head of the base branch and
the resolver from this repository. A pull request that lowers a tier in `RISK.yaml` is still judged by
the file it wants to replace, and the comment says whether its version is valid. Keep it so: no
checkout of the head, no step that runs a script, an install or a build from it, no `${{ }}` of its text
in a `run:`.

On `pull_request_target` GitHub takes the calling workflow from the default branch, so a pull request
cannot edit or remove its own report. The run's own commit is then the base commit: the `head_sha` of
the JSON is the one that counts. On `pull_request` the workflow comes from the pull request itself, and
one that edits `.github/workflows/risk-tier.yaml` can change the report; an honest run reports it as
tier 3.

A pull request from a fork, and one from Dependabot, gets a read-only token on `pull_request`: the
comment is skipped, the summary and the artifact stay.

The callers in core, public and private still run on `pull_request`: `pull_request_target` is the
target, but no run has verified it yet (it needs the caller on a default branch). Whether public
repositories of the organization allow `pull_request_target` is an open point.

### Before anything merges by this report

- Merge this repository first. Until the workflow is on `main`, a caller with `@main` fails with "workflow
  file issue" and reports nothing. A `RISK.yaml` with `owner_note` is invalid for an older resolver, which
  would then give tier 3 to every pull request of that repository.
- Then switch the callers to `pull_request_target` and verify it with one real run per repository: a
  pull request that edits the caller and `RISK.yaml` must be judged by the base copies of both.
- Pin it. `@main` follows whatever is on `main` of this repository. After this workflow is merged, either
  set the `uses:` of every caller and its `ref` input to the merged commit SHA (with the version in a
  comment), or protect `main` here with required review. Until then, whoever can push to `main` here
  decides every tier.
- A caller that pins the workflow to a commit passes the same commit as `ref`, so the resolver comes from
  that commit too.
- The report is not a gate. The gate runs the resolver itself, from the base branch, at merge time.

## Owners

```bash
# In a repository: every package.json author is the owner RISK.yaml gives, or the rule says why not.
git ls-files -z | node owners.js --check --risk RISK.yaml

# The owner rules of RISK.yaml as first-match rules, for tools that read them top-down.
node owners.js --emit --risk RISK.yaml --prefix public/ --people owners.json
```

`--check` runs on every push to the default branch. [authors.json](authors.json) maps the e-mail or name
in a manifest to a GitHub login: the one place for that. An owner may differ from the manifest author only
when the rule that gives it is for that package and has an `owner_note` that says why; a `note` does not count.

`--emit` prints `{pattern, owner}` rules in the shape of `rules` in `autofix/cfg/owners.json` of
`datagrok-ai/ops-agents`; with `--people` the owner is the key of that file's `people`. Follow-up there,
not done: generate its `rules` with this command (core without a prefix, public with `public/`) and keep
only `component` by hand.

## Changing an owner or a tier

1. Edit `RISK.yaml` in a pull request. It is tier 3: a human approves, and the description carries
   a risk note that says why the tier or the owner changes.
2. The owner of `RISK.yaml` approves.
3. The comment on the pull request says whether the new file is valid and what it leaves unclassified.
4. The new file applies to pull requests from their next run after the merge. Open pull requests keep
   their old report until then: the merge gate does not rely on it.

A new top-level directory needs a rule in the same pull request. Until then its paths are tier 3.

`tiers.json` and the resolver change the same way, in this repository.

## Tests

```bash
node --test risk/resolve.test.js
```

[risk-tests.yaml](../.github/workflows/risk-tests.yaml) runs them on every change to `risk/`.
