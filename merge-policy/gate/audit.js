#!/usr/bin/env node
'use strict';
// Records merged pull requests opened by a bot, and every merge without a pass of the policy App (an override).

const fs = require('fs');
const {decide, parsePolicy, sameAccount} = require('./decide.js');
const {client, collect, lastStatus} = require('./github.js');

const MARKER = '<!-- merge-audit -->';
const WORKFLOW_TOKEN = {login: 'github-actions[bot]', id: 41898282};
const DAYS = 3;

const brief = (s) => s ? {state: s.state, description: s.description, creator: s.creator && {login: s.creator.login, id: s.creator.id},
  created_at: s.created_at, target_url: s.target_url} : null;

// The reason of an override: a person's comment starting with `override:`.
function overrideReason(comments) {
  const c = comments.find((x) => x.user && x.user.type === 'User' && /^\s*override\s*:/i.test(String(x.body)));
  return c ? {by: c.user.login, at: c.created_at, text: String(c.body).replace(/^\s*override\s*:\s*/i, '').slice(0, 500)} : null;
}

function findings(input, decision, policyStatus, agentStatus, poster) {
  const out = [];
  const ours = (s) => !!s && sameAccount(s.creator, poster);
  if (!policyStatus)
    out.push('override: no merge-policy status on the head commit');
  else if (!ours(policyStatus))
    out.push('override: the merge-policy status was not posted by the policy App');
  else if (policyStatus.state !== 'success')
    out.push(`override: merge-policy was ${policyStatus.state}`);
  else if (!decision.mergeable_by_policy)
    out.push('the status was a pass, the policy evaluated again says no');
  const mergedBy = input.pull_request.merged_by;
  if (mergedBy && mergedBy.type !== 'User' && !(ours(agentStatus) && agentStatus.state === 'success'))
    out.push('merged by a bot without a successful merge-policy/agent-merge status');
  return out;
}

async function audit(c, number, mode, poster, killSwitch, comments) {
  const pr = await c.gh(`pulls/${number}`);
  if (!pr.merged)
    return null;
  const merge = await c.gh(`commits/${pr.merge_commit_sha}`);
  const input = await collect(c, number, {mode: 'enforce', killSwitch, baseSha: merge.parents[0].sha});
  input.pull_request.state = 'open';
  const decision = decide(input);
  // Statuses posted after the merge say nothing about it.
  const policyStatus = await lastStatus(c, pr.head.sha, 'merge-policy', pr.merged_at);
  const agentStatus = await lastStatus(c, pr.head.sha, 'merge-policy/agent-merge', pr.merged_at);
  const found = findings(input, decision, policyStatus, agentStatus, poster);
  const reason = overrideReason(comments);
  if (found.some((f) => f.startsWith('override')) && !reason)
    found.push('no comment starting with "override:" gives the reason');
  const p = input.pull_request;
  return {
    schema: 1, repository: c.repo, pull_request: number, title: p.title, author: p.author, merged_by: p.merged_by,
    merged_at: p.merged_at, merge_commit_sha: pr.merge_commit_sha, head_sha: p.head_sha, base_ref: p.base_ref,
    base_sha_before_merge: merge.parents[0].sha, override: found.some((f) => f.startsWith('override')), findings: found,
    override_reason: reason,
    status_at_merge: brief(policyStatus), agent_merge_status_at_merge: brief(agentStatus),
    decision, recorded_at: new Date().toISOString(), mode,
  };
}

const inert = (text) => String(text).replace(/[`|<>\r\n@]/g, '?').slice(0, 300);

function comment(record) {
  const who = record.merged_by ? record.merged_by.login : 'unknown';
  const head = record.override ? '**Merged without a merge-policy pass (override).**' :
    record.findings.length ? '**Merged; the audit has findings.**' : 'Merged under merge-policy.';
  const json = JSON.stringify(record, null, 2).replace(/`/g, '\\u0060');
  return [MARKER, `### Merge audit`, '',
    `${head} Merged by \`${inert(who)}\` at ${inert(record.merged_at)}, head \`${record.head_sha.slice(0, 7)}\`, ` +
    `risk tier ${record.decision.risk.tier}, opened by \`${inert(record.author ? record.author.login : 'unknown')}\`.`,
    ...record.findings.map((f) => `- ${inert(f)}`), '',
    '<details><summary>Record</summary>', '', '```json', json, '```', '', '</details>', ''].join('\n');
}

async function main() {
  const env = process.env;
  const mode = env.MERGE_POLICY_MODE === 'enforce' ? 'enforce' : 'report';
  const c = client(env.GITHUB_REPOSITORY, env.GH_TOKEN);
  const repository = await c.gh('');
  const policy = parsePolicy(await c.gh(`contents/.github/merge-policy.json?ref=${encodeURIComponent(repository.default_branch)}`,
    {raw: true, optional: true}));
  const poster = (env.MERGE_POLICY_APP_TOKEN === 'true' && policy.status_app) || WORKFLOW_TOKEN;
  let numbers;
  if (/^[1-9][0-9]{0,8}$/.test(String(env.MERGE_POLICY_PR || '')))
    numbers = [Number(env.MERGE_POLICY_PR)];
  else {
    const since = Date.now() - DAYS * 24 * 3600 * 1000;
    const closed = await c.gh(`pulls?state=closed&base=${encodeURIComponent(repository.default_branch)}&sort=updated&direction=desc&per_page=100`);
    numbers = closed.filter((p) => p.merged_at && Date.parse(p.merged_at) >= since).map((p) => p.number);
  }
  let failed = 0;
  for (const number of numbers) {
    try {
      const comments = await c.pages(`issues/${number}/comments`);
      if (comments.items.some((x) => x.user && x.user.id === poster.id && String(x.body).startsWith(MARKER)))
        continue;
      const record = await audit(c, number, mode, poster, env.MERGE_POLICY_AGENT_MERGE === 'on', comments.items);
      if (!record || !(record.override || record.findings.length || (record.author && record.author.type !== 'User')))
        continue;
      fs.writeFileSync(`merge-audit-${number}.json`, JSON.stringify(record, null, 2) + '\n');
      const text = `#${number} merged by ${record.merged_by ? record.merged_by.login : 'unknown'}: ` +
        (record.findings.length ? record.findings.join('; ') : 'under merge-policy');
      console.log(text.replace(/[\r\n]+/g, ' ').replace(/::/g, ': :'));
      if (env.GITHUB_STEP_SUMMARY)
        fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `- ${inert(text)}\n`);
      if (mode !== 'enforce')
        continue;
      if (policy.audit_issue) {
        await c.gh(`issues/${policy.audit_issue}/comments`, {method: 'POST', body: {body:
          `${record.override ? '**Override**' : record.findings.length ? '**Findings**' : 'Agent merge'}: #${number} ` +
          `merged by \`${inert(record.merged_by ? record.merged_by.login : 'unknown')}\` at ${inert(record.merged_at)}, ` +
          `tier ${record.decision.risk.tier}${record.findings.map((f) => `; ${inert(f)}`).join('')}`}});
      }
      await c.gh(`issues/${number}/comments`, {method: 'POST', body: {body: comment(record)}});
    }
    catch (e) {
      failed++;
      console.log(`::error title=merge-audit::#${number}: ${String(e.message).replace(/[\r\n]+/g, ' ').replace(/::/g, ': :')}`);
    }
  }
  console.log(`Looked at ${numbers.length} merged pull requests`);
  return failed ? 1 : 0;
}

module.exports = {findings, comment, overrideReason, MARKER};

if (require.main === module) {
  main().then((exitCode) => process.exitCode = exitCode, (e) => {
    console.log(`::error title=merge-audit::${String(e.message).replace(/[\r\n]+/g, ' ').replace(/::/g, ': :')}`);
    process.exitCode = 1;
  });
}
