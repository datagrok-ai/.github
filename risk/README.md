# Risk tiers

Every path of a repository has a risk tier and an owner, written in `RISK.yaml` at the root of the
repository. The tier of a pull request is the highest tier of the paths it changes, and it decides who
must review the pull request and whether an agent may merge it. The policy is the Autonomy section of
`core/docs/dev/processes/SDLC.md`.

`RISK.yaml` is the one place that says who owns a path. Other lists of owners are derived from it or
are being retired.

## Tiers

[tiers.json](tiers.json) defines them once for all repositories.

| Tier | What | Review by | Risk note | Agent may merge without a human |
|---|---|---|---|---|
| 0 | docs, tests, help, release notes | a second agent | no | yes |
| 1 | plugins, non-core packages | a human or a second agent | no | no |
| 2 | JS API, grid, viewers, core client and server | a human | no | no |
| 3 | security, auth, migrations, infra | a human | yes | no |

An agent may implement a change of any tier. The author never counts as the reviewer.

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
| `note` | Optional: why. |

A rule gives a tier, an owner, or both.

### Precedence

- A path takes its tier from the **last** rule that matches it and gives a tier.
- It takes its owner from the last rule that matches it and gives an owner.
- Order is the only precedence. A longer pattern does not win over a shorter one.
- `.github/**` and `RISK.yaml` are tier 3 whatever the file says: they decide the tier.
- A pattern that matches every path, such as `**`, is refused. Classify each top-level area.
- `review` and `agent_merge` can only tighten a tier. A pull request takes the strictest of its paths.

### When there is no answer

The resolver then gives the safest answer: tier 3, review by a human, no merge by an agent, and
`"status": "fallback"` with the reason. This happens when:

- a changed path has no tier (`unclassified-paths`). New top-level directories land here;
- `RISK.yaml` is missing or invalid (`risk-file-invalid`);
- the list of changed files is incomplete (`changed-paths-incomplete`): GitHub lists at most 3000.

## Resolver

[resolve.js](resolve.js) is plain Node, with no dependencies.

```bash
# The decision for a set of paths. A rename is two paths: the old one and the new one.
git diff --name-only -z --no-renames origin/master...HEAD | node resolve.js --risk RISK.yaml -z

# Paths without a tier or an owner. Exit code 1 if there are any, or if RISK.yaml is invalid.
git ls-files -z | node resolve.js --coverage --risk RISK.yaml -z
```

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
      "pattern": "js-api/**", "rule": 7, "floor": false},
    {"path": "packages/Chem/src/package.ts", "change": "modified", "tier": 1, "owner": "@drizhina",
      "pattern": "packages/**", "rule": 37, "floor": false}
  ]
}
```

| Field | Meaning |
|---|---|
| `status` | `ok`, or `fallback` when the tier is 3 for one of the `reasons` above. |
| `tier` | Highest tier of the paths. 0 when nothing changed. |
| `required_review` | `agent`, `human_or_agent` or `human`. |
| `agent_merge_allowed` | `true` only with status `ok`, and when the tier and every matched rule allow it. |
| `owners` | Owners of the changed paths, highest tier first. |
| `tiers` | Number of paths in each tier. |
| `unclassified` | Changed paths without a tier. |
| `paths[].change` | `added`, `modified`, `removed`, `renamed`, or `renamed-from` for the old path of a rename. |
| `paths[].pattern`, `rule` | The rule that gave the tier, and its number in the file; `null` for an unclassified path. |
| `paths[].floor` | `true` when the path was raised to tier 3 as a protected path. |

The workflow adds, for a pull request:

| Field | Meaning |
|---|---|
| `declared_tier` | Tier ticked in the description, or `null` unless exactly one is ticked. |
| `tier_mismatch` | `true` when it differs from `tier`; `null` when none is declared. |
| `pull_request` | `repository`, `number`, `base_ref`, `risk_sha` (the commit `RISK.yaml` was read at), `head_sha`, `changed_files`, `listed_files`. |
| `proposed_risk_file` | Only when the pull request changes `RISK.yaml`: `valid`, `error`, `unclassified_count`, `unclassified` (first 50) for its version of the file. |

A change that adds, removes or renames a field raises `schema`.

## Workflow

[risk-tier.yaml](../.github/workflows/risk-tier.yaml) is a reusable workflow. A repository calls it:

```yaml
name: Risk tier
on:
  pull_request:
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

On a pull request it writes the job summary, one comment that it keeps up to date, the `risk-tier`
artifact (`risk-tier.json`, the whole decision) and the outputs `tier`, `agent_merge_allowed` and
`decision` (the decision without `paths`). It never fails the pull request. If it cannot compute a
decision, it warns and gives the outputs `tier=3` and `agent_merge_allowed=false`, with no artifact:
no decision means tier 3.

On a push it runs the coverage check on the whole repository and fails when a path has no tier or no
owner.

### What a pull request can change

The job never checks out or runs anything of the pull request. It reads the file list and the
description through the API, as data. It reads `RISK.yaml` at the head of the base branch and the
resolver from this repository. A pull request that lowers a tier in `RISK.yaml` is still judged by
the file it wants to replace, and the comment says whether its version is valid. Keep it so: no
checkout of the head, no step that runs a script, an install or a build from it.

A pull request from a fork, and one from Dependabot, gets a read-only token: the comment is skipped,
the summary and the artifact stay.

One thing is left open. On `pull_request`, GitHub takes the calling workflow from the pull request
itself, so a pull request that edits `.github/workflows/risk-tier.yaml` of its repository can change
or remove the report. Such a pull request needs write access, and an honest run reports it as tier 3.
Before any automation merges by this report, close the gap in one of two ways:

- switch the callers to `pull_request_target`. GitHub then takes the workflow from the default
  branch. The job needs no change: it already runs nothing of the pull request, which is the
  condition for that event to be safe with a token that can write. Forks then get the comment too;
- or make this workflow a required workflow in an organization ruleset.

A caller that pins this workflow to a commit passes the same commit as the `ref` input, so the
resolver comes from that commit too.

## Changing an owner or a tier

1. Edit `RISK.yaml` in a pull request. It is tier 3: a human approves, and the description carries
   a risk note that says why the tier or the owner changes.
2. The owner of `RISK.yaml` approves.
3. The comment on the pull request says whether the new file is valid and what it leaves unclassified.
4. The new file applies to pull requests from the next run after the merge.

A new top-level directory needs a rule in the same pull request. Until then its paths are tier 3.

`tiers.json` and the resolver change the same way, in this repository.

## Tests

```bash
node --test risk/resolve.test.js
```

[risk-tests.yaml](../.github/workflows/risk-tests.yaml) runs them on every change to `risk/`.
