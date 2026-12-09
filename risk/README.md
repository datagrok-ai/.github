# Risk tiers

Every path of a repository has a risk tier and an owner, set in `RISK.yaml` at its root. A pull request
takes the highest tier of the paths it changes; the tier decides who reviews it and whether an agent may
merge it. A repository without `RISK.yaml` is tier 3 everywhere.

## Tiers

Defined once in [tiers.json](tiers.json).

| Tier | What | Review by | Risk note | Agent may merge |
|---|---|---|---|---|
| 0 | docs, tests, help, release notes | a second agent | no | yes |
| 1 | plugins, non-core packages | a human or a second agent | no | no |
| 2 | JS API, grid, viewers, core client and server | a human | no | no |
| 3 | security, auth, migrations, infra | a human | yes | no |

## Format

JSON (which is also YAML) with whole-line `#` comments.

```yaml
{
"version": 1,
"rules": [
  {"path": "packages/**",               "tier": 1, "owner": "@LaykDimon"},
  {"path": "packages/Chem/**",                     "owner": "@drizhina"},
  {"path": "packages/*/dockerfiles/**", "tier": 3, "note": "images that run on the server"}
],
"samples": [
  {"path": "server/datlas/lib/src/grok_server.dart", "min_tier": 3}
]
}
```

| Key | Value |
|---|---|
| `path` | From the repository root, case-sensitive. `*` stays in one segment, a `**` segment spans any number. |
| `tier` | 0 to 3. |
| `owner` | `@login` or `@datagrok-ai/team`. |
| `review`, `agent_merge` | Optional, with `tier`: only stricter (`human_or_agent`/`human`, `false`). |
| `note` | Optional: why the tier. |
| `owner_note` | Optional, with `owner`: why the owner is not the `package.json` author. |

- The **last** matching rule that gives a tier wins; the same for the owner.
- `.github/**` and `RISK.yaml` are always tier 3. `**` alone is refused.
- A pattern not tied to one top-level name (`**/*.md`) only refines paths another rule covers.
- `samples`: paths that must not fall below `min_tier` (or be agent-merged); a file that breaks one is invalid.
- Tier 3 with `"status": "fallback"` when a path is unclassified, has no owner, is unsafe, is a changed
  link or submodule, or `RISK.yaml` is invalid, or the file list is incomplete.

## How CI uses it

[risk-tier.yaml](../.github/workflows/risk-tier.yaml) is a reusable workflow:

```yaml
jobs:
  risk:
    uses: datagrok-ai/.github/.github/workflows/risk-tier.yaml@main
    permissions: {contents: read, pull-requests: write}
```

On a pull request it judges the changed paths by `RISK.yaml` of the base branch, posts one comment, and
publishes the `risk-tier-<head sha>` artifact and the outputs `tier`, `agent_merge_allowed`, `head_sha`,
`decision`. It never fails the pull request; no decision means tier 3. On a push it fails if a path is
unclassified or an owner disagrees with a `package.json` author ([authors.json](authors.json)).

Locally:

```bash
git diff --raw -z --no-renames origin/master...HEAD | node resolve.js --raw   # decision
git ls-files -s -z | node resolve.js --coverage -s -z                         # unclassified paths
git ls-files -z | node owners.js --check                                      # owners vs package.json
node --test resolve.test.js
```

## Changing a tier or an owner

Edit `RISK.yaml` in a pull request: it is tier 3, so a human reviews it and it needs a risk note. A new
top-level directory needs a rule in the same pull request. When an owner differs from the `package.json`
author, add `owner_note` to the package's rule. `tiers.json` and the resolver change here, also tier 3.
