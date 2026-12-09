#!/usr/bin/env node
'use strict';
// Before `gh pr merge --auto --match-head-commit <head_sha>`: exit 0 when both statuses of the policy App pass on the head.

const {parsePolicy, sameAccount} = require('./decide.js');
const {client, lastStatus, POLICY_FILE} = require('./github.js');

async function eligible(c, number) {
  const repository = await c.gh('');
  const policy = parsePolicy(await c.gh(`contents/${POLICY_FILE}?ref=${encodeURIComponent(repository.default_branch)}`,
    {raw: true, optional: true}));
  const pr = await c.gh(`pulls/${number}`);
  const reasons = [];
  // The kill switch, read from the repository's variable, never from the environment: off unless `on`, or unreadable.
  const kill = await c.gh('actions/variables/MERGE_POLICY_AGENT_MERGE').catch(() => null);
  if (!kill || kill.value !== 'on')
    reasons.push('kill switch off');
  if (!policy.status_app)
    reasons.push('the policy names no status App');
  if (pr.state !== 'open')
    reasons.push(`the pull request is ${pr.state}`);
  for (const context of ['merge-policy', 'merge-policy/agent-merge']) {
    const status = await lastStatus(c, pr.head.sha, context);
    if (!status)
      reasons.push(`${context}: no status on ${pr.head.sha.slice(0, 7)}`);
    else if (!sameAccount(status.creator, policy.status_app))
      reasons.push(`${context}: posted by ${status.creator ? status.creator.login : 'nobody'}, not by the policy App`);
    else if (status.state !== 'success')
      reasons.push(`${context}: ${status.state}: ${status.description}`);
  }
  if ((await c.gh(`pulls/${number}`)).head.sha !== pr.head.sha)
    reasons.push('the head commit changed while it was checked');
  return {eligible: reasons.length === 0, repository: c.repo, pull_request: Number(number), head_sha: pr.head.sha, reasons};
}

module.exports = {eligible};

if (require.main === module) {
  const [repo, number] = process.argv.slice(2);
  if (!repo || !/^[1-9][0-9]*$/.test(String(number))) {
    console.error('Usage: GH_TOKEN=... node eligible.js <owner/repo> <pull request number>');
    process.exitCode = 2;
  }
  else {
    eligible(client(repo, process.env.GH_TOKEN || process.env.GITHUB_TOKEN), number).then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.eligible ? 0 : 1;
    }, (e) => {
      console.log(JSON.stringify({eligible: false, reasons: [`error: ${e.message}`]}, null, 2));
      process.exitCode = 2;
    });
  }
}
