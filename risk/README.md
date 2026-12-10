# Risk tiers

`RISK.yaml` at the root of a repository gives every path a risk tier; owners are in `.github/CODEOWNERS`. A pull
request takes the highest tier of the paths it changes, judged by `RISK.yaml` of its base branch.

| Tier | What | Merge |
|---|---|---|
| 0 | docs, tests, help, release notes | after an approval by a human or the reviewer agent |
| 1 | plugins, non-core packages | after an approval by a human or the reviewer agent |
| 2 | JS API, grid, viewers, core client and server | after a human approval |
| 3 | security, auth, migrations, infra, CI, what decides the tier | after a human approval, with a risk note |

## Format

One `"glob": tier` per line, `#` comments; the **last** matching line wins. Globs are Node's
[`path.matchesGlob`](https://nodejs.org/api/path.html#pathmatchesglobpath-pattern): `*` within a name, `**` across
directories, `{a,b}` alternatives; names starting with a dot match like any other.

```yaml
"*": 3
"packages/**": 1
"packages/*/{databases,dockerfiles}/**": 3
```

Tier 3, with a reason, for a path that matches no line (`unclassified-path`), has a control character, a line
separator, `.` or `..` (`unsafe-path`), or is a symlink or submodule on either side (`link-changed`); for an invalid or
missing `RISK.yaml` and an incomplete file list. Merge without a human is allowed only for tiers 0 and 1, with no
reasons, into the default branch.

## CI

[risk-tier.yaml](../.github/workflows/risk-tier.yaml) is a reusable workflow; it reads the pull request through the
API and never checks it out. It puts the tier in the job summary and in the outputs `tier`, `agent_merge_allowed`,
`head_sha` and `decision` (`{tier, agent_merge_allowed, reasons}`). It fails only for tier 3 with an empty `Risk note:`
line in the description; no outputs mean tier 3.

```yaml
jobs:
  risk:
    uses: datagrok-ai/.github/.github/workflows/risk-tier.yaml@main
    permissions: {contents: read, pull-requests: read}
```

The resolver always comes from `main`, never from the pull request, so a pull request that changes the resolver in this
repository is judged by the old one, and before the first one is merged there is none: the check says "not computed,
treated as tier 3". That is the right answer for such a pull request.

Locally: `git ls-files -s -z | node risk/resolve.js RISK.yaml` prints the tier of each path, then the decision.
`node --test risk/resolve.test.js` runs the tests. In code: `decide(riskText, changes, {baseIsDefault, complete})`.
