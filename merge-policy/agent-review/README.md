# Agent review

[agent-review.yaml](../../.github/workflows/agent-review.yaml) lets the reviewer App approve tier 0-1 pull requests, so
they merge without a person; the ruleset ([../org.json](../org.json)) does the rest. It approves only when the review
run's verdict is `approve` with no findings for the pull request's head commit, that pull request is the only open one
of the commit, and `decide` of [risk/resolve.js](../../risk/resolve.js) allows agent merge (tier 0-1 into the default
branch). The approval names that commit; if the head moved meanwhile, it is dismissed. Tier 2-3: a person approves.

Setup per repository:
1. **Admin**: App `datagrok-reviewer` (Pull requests: write, Contents: read), used by nothing else. Environment
   `agent-review` limited to the default branch, with the secret `AGENT_REVIEW_APP_KEY` and the variable `AGENT_REVIEW_APP_ID`.
2. The review workflow leaves a verdict: [claude-verdict.md](claude-verdict.md). Then add [caller.yaml](caller.yaml) with
   `MAIN_SHA` set to a commit of `.github` main; to update, a pull request moves both to a newer commit of main.
3. `.github/**` must be tier 2 or 3 in `RISK.yaml`: the review workflow runs the pull request's own copy.
