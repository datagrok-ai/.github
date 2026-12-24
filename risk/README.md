# Risk tiers

`RISK.yaml` at the root of a repository gives every path a risk tier; owners are in `.github/CODEOWNERS`. A pull
request takes the highest tier of the paths it changes, judged by `RISK.yaml` of its base branch.

| Tier | What | Who merges |
|---|---|---|
| 0 | docs, tests, help, release notes | GitHub, by itself |
| 1 | plugins, non-core packages | GitHub, by itself |
| 2 | JS API, grid, viewers, core client and server | a person |
| 3 | security, auth, migrations, infra, CI, what decides the tier | a person |

`.github/workflows/auto-merge.yaml` turns GitHub's auto-merge on for a pull request that changes only tier 0 and 1 paths:
GitHub merges it once the required checks are green and no review thread is open. A draft is left alone.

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
missing `RISK.yaml` and an incomplete file list. Auto-merge is turned on only for tiers 0 and 1, with no
reasons, into the default branch.

## Use

Locally: `git ls-files -s -z | node risk/resolve.js RISK.yaml` prints the tier of each path, then the decision.
`node --test risk/resolve.test.js` runs the tests. In code: `decide(riskText, changes, {baseIsDefault, complete})`.
