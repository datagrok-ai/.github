#!/usr/bin/env node
'use strict';
// merge-policy gate, run by .github/workflows/merge-policy.yaml from the default branch.
// For each pull request of the event: collect its state through the API, decide, write merge-policy-<n>.json and the
// job summary, post the commit statuses on the head commit. Contract: README.md next to this file.

const fs = require('fs');
const {decide, parsePolicy} = require('./decide.js');
const {client, collect, postStatus} = require('./github.js');

const WORKFLOW_TOKEN = {login: 'github-actions[bot]', id: 41898282};
// Text that came from the pull request, made inert for Markdown and for workflow commands.
const code = (text) => '`' + String(text).replace(/[`|<>\r\n]/g, '?').slice(0, 300) + '`';
const line = (text) => String(text).replace(/[\r\n]+/g, ' ').replace(/::/g, ': :');

// The pull requests an event is about, each with the head commit the event was raised for.
async function targets(c, name, event, manual) {
  if (name === 'workflow_dispatch') {
    if (!/^[1-9][0-9]{0,8}$/.test(String(manual)))
      throw new Error('workflow_dispatch needs the number of a pull request');
    return [{number: Number(manual), expected: null}];
  }
  if (event.pull_request)
    return [{number: event.pull_request.number, expected: event.pull_request.head.sha}];
  // RISK.yaml or the policy file changed on the default branch: every open pull request is decided again.
  if (name === 'push') {
    const open = await c.pages(`pulls?state=open&base=${encodeURIComponent(event.repository.default_branch)}`);
    if (!open.complete)
      throw new Error('too many open pull requests');
    return open.items.map((p) => ({number: p.number, expected: null}));
  }
  const run = event.workflow_run;
  if (!run || !/^[0-9a-f]{40}$/.test(String(run.head_sha)))
    return [];
  // A run of a fork's pull request lists none: ask which open pull requests have this head commit.
  let numbers = (run.pull_requests || []).map((p) => p.number);
  if (!numbers.length) {
    const found = await c.gh(`commits/${run.head_sha}/pulls?per_page=100`);
    numbers = found.filter((p) => p.state === 'open' && p.head.sha === run.head_sha).map((p) => p.number);
  }
  return [...new Set(numbers)].filter(Number.isInteger).map((number) => ({number, expected: run.head_sha}));
}

function summary(d) {
  const out = [`### merge-policy: #${d.pull_request.number} at ${code(d.pull_request.head_sha.slice(0, 7))}`, '',
    `Mode **${d.mode}**. Mergeable by policy: **${d.mergeable_by_policy}**. Agent may merge: **${d.agent_merge_eligible}**.`,
    `Risk tier ${d.risk.tier} (${d.risk.status}), review by ${code(d.required_review)}, base ${code(d.pull_request.base_ref)}.`, ''];
  for (const r of d.reasons)
    out.push(`- ${r.blocks ? 'blocks' : 'waits'}: ${code(r.code)}${r.detail ? ' ' + code(r.detail) : ''}`);
  if (d.reviews.length) {
    out.push('', '| Reviewer | Kind | State | Commit | Counted | Why |', '|---|---|---|---|---|---|');
    for (const v of d.reviews)
      out.push(`| ${code(v.reviewer.login)} | ${v.kind} | ${v.state} | ${code(String(v.commit_id).slice(0, 7))} | ${v.counted} | ${v.why} |`);
  }
  if (d.checks.length) {
    out.push('', '| Check | Result | Accepted |', '|---|---|---|');
    for (const k of d.checks)
      out.push(`| ${code(k.name)}${k.optional ? ' (optional)' : ''} | ${k.result} | ${k.ok} |`);
  }
  return out.join('\n') + '\n\n';
}

async function main() {
  const env = process.env;
  const mode = env.MERGE_POLICY_MODE === 'enforce' ? 'enforce' : 'report';
  // An enforcing status from the workflow token proves nothing: any workflow in a pull request can post one.
  if (mode === 'enforce' && env.MERGE_POLICY_APP_TOKEN !== 'true' && env.MERGE_POLICY_STAND_IN !== 'true')
    throw new Error('enforce mode needs the token of the merge-policy App');
  const c = client(env.GITHUB_REPOSITORY, env.GH_TOKEN);
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  const list = await targets(c, env.GITHUB_EVENT_NAME, event, env.MERGE_POLICY_PR);
  if (!list.length)
    console.log('No pull request for this event');
  for (const target of list) {
    const input = await collect(c, target.number, {
      mode, killSwitch: env.MERGE_POLICY_AGENT_MERGE === 'on', expectedHeadSha: target.expected,
    });
    const decision = {...decide(input), evaluated_at: new Date().toISOString(), run_url: runUrl};
    fs.writeFileSync(`merge-policy-${target.number}.json`, JSON.stringify(decision, null, 2) + '\n');
    if (env.GITHUB_STEP_SUMMARY)
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary(decision));
    // A closed pull request gets no status, and neither does a commit that is no longer the head: this run is stale,
    // the run for the new head decides.
    const stale = decision.reasons.find((r) => ['head-moved', 'not-open'].includes(r.code));
    if (stale) {
      console.log(`::notice title=merge-policy::#${target.number}: nothing posted (${stale.code}${stale.detail ? ': ' + line(stale.detail) : ''})`);
      continue;
    }
    let self = WORKFLOW_TOKEN;
    try {
      self = (env.MERGE_POLICY_APP_TOKEN === 'true' && parsePolicy(input.policy_text).status_app) || WORKFLOW_TOKEN;
    }
    catch (_) {}
    for (const status of decision.statuses) {
      const posted = await postStatus(c, input.pull_request.head_sha, status, runUrl, self);
      console.log(`#${target.number} ${input.pull_request.head_sha} ${status.context}: ${status.state}, ${line(status.description)}${posted ? '' : ' (unchanged)'}`);
    }
  }
}

module.exports = {targets, summary};

if (require.main === module) {
  main().catch((e) => {
    // No status is posted on an error: in enforce mode a required status that is absent blocks the merge.
    console.log(`::error title=merge-policy::${line(e.message)}`);
    process.exitCode = 1;
  });
}
