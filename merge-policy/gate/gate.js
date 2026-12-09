#!/usr/bin/env node
'use strict';
// Run by .github/workflows/merge-policy.yaml: decide each pull request of the event and post the statuses on its head.

const fs = require('fs');
const {decide, parsePolicy} = require('./decide.js');
const {client, collect, lastStatus, postStatus, WORKFLOW_TOKEN} = require('./github.js');

const CONTEXTS = ['merge-policy', 'merge-policy/agent-merge'];
const line = (text) => String(text).replace(/[\r\n]+/g, ' ').replace(/::/g, ': :');
const code = (text) => '`' + String(text).replace(/[`|<>\r\n]/g, '?').slice(0, 300) + '`';

// The pull requests of an event, each with the head commit the event was raised for.
async function targets(c, name, event, manual) {
  if (name === 'workflow_dispatch') {
    if (!/^[1-9][0-9]{0,8}$/.test(String(manual)))
      throw new Error('workflow_dispatch needs the number of a pull request');
    return [{number: Number(manual), expected: null}];
  }
  if (event.pull_request)
    return [{number: event.pull_request.number, expected: event.pull_request.head.sha}];
  // A push of RISK.yaml or the policy file can only revoke passes: re-decide the open pull requests whose head passes.
  if (name === 'push') {
    const open = await c.pages(`pulls?state=open&base=${encodeURIComponent(event.repository.default_branch)}`);
    const out = [];
    for (const p of open.items) {
      // An unreadable status is re-decided rather than skipped.
      const statuses = await c.gh(`commits/${p.head.sha}/statuses?per_page=100`).catch(() => null);
      const last = statuses && statuses.find((s) => /^merge-policy( \(report\))?$/.test(s.context));
      if (!statuses || last && last.state === 'success' && (last.context === 'merge-policy' || /^report only: would pass/.test(last.description)))
        out.push({number: p.number, expected: p.head.sha});
    }
    return out;
  }
  const run = event.workflow_run;
  if (!run || !/^[0-9a-f]{40}$/.test(String(run.head_sha)))
    return [];
  // A fork's run lists no pull requests: ask GitHub which open ones have this head.
  let numbers = (run.pull_requests || []).map((p) => p.number);
  if (!numbers.length) {
    const found = await c.gh(`commits/${run.head_sha}/pulls?per_page=100`);
    numbers = found.filter((p) => p.state === 'open' && p.head.sha === run.head_sha).map((p) => p.number);
  }
  return [...new Set(numbers)].filter(Number.isInteger).map((number) => ({number, expected: run.head_sha}));
}

function summary(d) {
  const out = [`### merge-policy #${d.pull_request.number} at ${code(d.pull_request.head_sha.slice(0, 7))}: ${d.state}`, '',
    `Tier ${d.risk.tier} (${d.risk.status}), review by ${d.required_review}, agent may merge: ${d.agent_merge_eligible}.`, ''];
  for (const r of d.reasons)
    out.push(`- ${r.blocks ? 'blocks' : 'waits'}: ${code(r.code)}${r.detail ? ' ' + code(r.detail) : ''}`);
  for (const v of d.reviews)
    out.push(`- review ${code(v.reviewer.login)} ${v.state} at ${code(String(v.commit_id).slice(0, 7))}: ${v.why}`);
  return out.join('\n') + '\n\n';
}

async function main(env = process.env) {
  const mode = env.MERGE_POLICY_MODE === 'enforce' ? 'enforce' : 'report';
  // The workflow token can be used by any workflow of a pull request, so its status proves nothing.
  if (mode === 'enforce' && env.MERGE_POLICY_APP_TOKEN !== 'true' && env.MERGE_POLICY_STAND_IN !== 'true')
    throw new Error('enforce mode needs the token of the merge-policy App');
  const c = client(env.GITHUB_REPOSITORY, env.GH_TOKEN);
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  const list = await targets(c, env.GITHUB_EVENT_NAME, event, env.MERGE_POLICY_PR);
  const evaluate = (target, onHead) => collect(c, target.number, {mode, killSwitch: env.MERGE_POLICY_AGENT_MERGE === 'on',
    expectedHeadSha: target.expected, onHead}).then((input) => ({input, decision: decide(input)}));
  let failed = 0;
  for (const target of list) {
    let openHead = null;
    try {
      // Fail closed: a pass on an open head turns pending before reading, so a run that dies leaves no pass behind.
      let {input, decision} = await evaluate(target, async (pr) => {
        if (pr.state !== 'open' || (target.expected && target.expected !== pr.head.sha))
          return;
        openHead = pr.head.sha;
        for (const context of mode === 'enforce' ? CONTEXTS : []) {
          const last = await lastStatus(c, openHead, context);
          if (last && last.state === 'success')
            await c.gh(`statuses/${openHead}`, {method: 'POST', body: {context, state: 'pending', description: 'evaluating…', target_url: runUrl}});
        }
      });
      const stale = decision.reasons.find((r) => ['head-moved', 'not-open'].includes(r.code));
      if (env.GITHUB_STEP_SUMMARY)
        fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary(decision));
      fs.writeFileSync(`merge-policy-${target.number}.json`, JSON.stringify({...decision, run_url: runUrl}, null, 2) + '\n');
      if (stale) {
        console.log(`#${target.number}: nothing posted (${stale.code})`);
        continue;
      }
      let self = WORKFLOW_TOKEN;
      try {
        self = (env.MERGE_POLICY_APP_TOKEN === 'true' && parsePolicy(input.policy_text).status_app) || WORKFLOW_TOKEN;
      }
      catch (_) {}
      const post = async (d) => {
        for (const status of d.statuses) {
          const posted = await postStatus(c, d.pull_request.head_sha, status, runUrl, self);
          console.log(`#${target.number} ${d.pull_request.head_sha} ${status.context}: ${status.state}, ${line(status.description)}${posted ? '' : ' (unchanged)'}`);
        }
      };
      await post(decision);
      // An overlapping run may have read a newer state and posted before us: read once more and correct a pass.
      if (mode === 'enforce' && decision.state === 'success') {
        ({decision} = await evaluate({number: target.number, expected: decision.pull_request.head_sha}));
        if (!decision.reasons.some((r) => ['head-moved', 'not-open'].includes(r.code)) && decision.state !== 'success') {
          console.log(`#${target.number}: changed after posting a pass; posting again`);
          await post(decision);
        }
      }
    }
    catch (e) {
      failed++;
      console.log(`::error title=merge-policy::#${target.number}: ${line(e.message)}`);
      // Fail closed on the head the event was raised for, even if not read: the audit ignores statuses after the merge.
      const sha = openHead || target.expected;
      if (mode !== 'enforce' || !sha)
        continue;
      try {
        for (const context of CONTEXTS) {
          if (context === CONTEXTS[0] || await lastStatus(c, sha, context)) {
            await c.gh(`statuses/${sha}`, {method: 'POST', body: {context, state: 'failure',
              description: `error: ${line(e.message)}`.slice(0, 140), target_url: runUrl}});
          }
        }
      }
      catch (e2) {
        console.log(`::error title=merge-policy::#${target.number}: the failure could not be posted: ${line(e2.message)}`);
      }
    }
  }
  if (failed)
    throw new Error(`${failed} of ${list.length} pull requests not decided`);
}

module.exports = {targets, main};

if (require.main === module) {
  main().catch((e) => {
    console.log(`::error title=merge-policy::${line(e.message)}`);
    process.exitCode = 1;
  });
}
