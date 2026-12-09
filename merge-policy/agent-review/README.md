# Agent review

[agent-review.yaml](../../.github/workflows/agent-review.yaml) lets the reviewer App approve tier 0-1 pull requests, so
they merge without a person; the ruleset ([../README.md](../README.md)) does the rest. It approves only when the review
run's verdict is `approve` with no findings for the pull request's head commit, `decide` of [risk/resolve.js](../../risk/resolve.js)
allows agent merge (tier 0-1 into the default branch), and at most 400 lines change. The approval names that commit,
so any push voids it. Tier 2-3: no approval; a person approves.

Setup per repository:
1. **Admin**: App `datagrok-reviewer` (Pull requests: write, Contents: read), used by nothing else. Environment
   `agent-review` limited to the default branch, with the secret `AGENT_REVIEW_APP_KEY`; variable `AGENT_REVIEW_APP_ID`.
2. The review workflow leaves a verdict: [claude-verdict.md](claude-verdict.md). Then add [caller.yaml](caller.yaml).
3. `.github/**` must be tier 2 or 3 in `RISK.yaml`: the review workflow runs the pull request's own copy.
