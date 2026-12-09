#!/usr/bin/env node
'use strict';
// merge-audit: the record of merges into the default branch that policy cares about. Run from the default branch
// when a pull request closes, on a schedule and by hand; every run looks at the recently merged pull requests, so a
// missed event is caught by the next run. A record is written once per pull request, as a comment on it (and a line
// in the audit issue, when the policy names one), for:
//   - every merged pull request opened by a bot;
//   - every merge without a successful `merge-policy` status of the policy App on the head commit: an override.
// It also copies to the audit issue what GitHub keeps for a month or not at all: rule bypasses, changes of the
// rulesets, and commits that reached the default branch without a pull request.
// In report mode nothing is enforced, so nothing is an override: the records go to the run only.

const fs = require('fs');
const {decide, parsePolicy, sameAccount} = require('./decide.js');
const {client, collect, lastStatus} = require('./github.js');

const MARKER = '<!-- merge-audit -->';
const WORKFLOW_TOKEN = {login: 'github-actions[bot]', id: 41898282};
const DAYS = 3;

const brief = (s) => s ? {state: s.state, description: s.description, creator: s.creator && {login: s.creator.login, id: s.creator.id},
  created_at: s.created_at, target_url: s.target_url} : null;

// The reason of an override is a comment on the pull request that starts with `override:`, written by a person.
function overrideReason(comments) {
  const c = comments.find((x) => x.user && x.user.type === 'User' && /^\s*override\s*:/i.test(String(x.body)));
  return c ? {by: c.user.login, at: c.created_at, text: String(c.body).replace(/^\s*override\s*:\s*/i, '').slice(0, 500)} : null;
}

// What the pull request records cannot show: commits that reached the default branch without a merged pull
// request, merges and pushes that bypassed a rule, and changes of the rulesets themselves (a disabled ruleset
// leaves no bypass record). GitHub keeps bypass records for a month; these lines are the durable copy.
// Each entry has a key, so that a later run does not write it again. A source this token cannot read is one entry.
async function trail(c, branch, since) {
  const out = [];
  const tried = async (what, f) => {
    try {
      await f();
    }
    catch (e) {
      out.push({key: `unreadable:${what.replace(/ /g, "-")}:${new Date().toISOString().slice(0, 10)}`, text: `${what} not read: ${e.message}`});
    }
  };
  await tried('commits', async () => {
    const commits = await c.pages(`commits?sha=${encodeURIComponent(branch)}&since=${new Date(since).toISOString()}`, undefined, 5);
    for (const x of commits.items) {
      const pulls = await c.gh(`commits/${x.sha}/pulls?per_page=100`);
      if (!pulls.some((p) => p.merged_at && p.merge_commit_sha === x.sha)) {
        out.push({key: `commit:${x.sha}`, text: `direct push: ${x.sha.slice(0, 7)} reached ${branch} without a pull request, ` +
          `author ${x.author ? x.author.login : 'unknown'}, ${x.commit.committer.date}`});
      }
    }
    if (!commits.complete)
      out.push({key: `commits-incomplete:${new Date().toISOString().slice(0, 10)}`, text: 'more commits than the audit reads'});
  });
  await tried('rule bypasses', async () => {
    const suites = await c.pages('rulesets/rule-suites?rule_suite_result=bypass&time_period=week', undefined, 3);
    for (const s of suites.items.filter((x) => Date.parse(x.pushed_at) >= since)) {
      const detail = await c.gh(`rulesets/rule-suites/${s.id}`);
      const failed = (detail.rule_evaluations || []).filter((r) => r.result !== 'pass').map((r) => r.rule_type);
      out.push({key: `suite:${s.id}`, text: `rule bypass: ${s.actor_name} on ${s.ref} at ${s.pushed_at}, commit ` +
        `${String(s.after_sha).slice(0, 7)}, rules not met: ${failed.join(', ') || 'none listed'}`});
    }
  });
  await tried('ruleset history', async () => {
    for (const r of await c.gh('rulesets?per_page=100')) {
      for (const v of (await c.gh(`rulesets/${r.id}/history?per_page=100`)).filter((x) => Date.parse(x.updated_at) >= since)) {
        const state = (await c.gh(`rulesets/${r.id}/history/${v.version_id}`)).state || {};
        out.push({key: `ruleset:${r.id}:${v.version_id}`, text: `ruleset changed: "${r.name}" by account ${v.actor ? v.actor.id : 'unknown'} ` +
          `at ${v.updated_at}, enforcement ${state.enforcement || 'unknown'}`});
      }
    }
  });
  return out;
}

// What the merge looked like to GitHub (the statuses on the head commit) against what the policy says about it.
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
  // RISK.yaml and the policy as they were on the base branch just before the merge.
  const merge = await c.gh(`commits/${pr.merge_commit_sha}`);
  const input = await collect(c, number, {mode: 'enforce', killSwitch, baseSha: merge.parents[0].sha});
  input.pull_request.state = 'open';
  const decision = decide(input);
  const policyStatus = await lastStatus(c, pr.head.sha, 'merge-policy');
  const agentStatus = await lastStatus(c, pr.head.sha, 'merge-policy/agent-merge');
  const found = findings(input, decision, policyStatus, agentStatus, poster);
  const reason = overrideReason(comments);
  if (found.some((f) => f.startsWith('override')) && !reason)
    found.push('no comment starting with "override:" gives the reason');
  const p = input.pull_request;
  return {
    schema: 1, repository: c.repo, pull_request: number, title: p.title, author: p.author, merged_by: p.merged_by,
    merged_at: p.merged_at, merge_commit_sha: p.merge_commit_sha, head_sha: p.head_sha, base_ref: p.base_ref,
    base_sha_before_merge: merge.parents[0].sha, override: found.some((f) => f.startsWith('override')), findings: found,
    override_reason: reason,
    status_at_merge: brief(policyStatus), agent_merge_status_at_merge: brief(agentStatus),
    // The gate's decision computed again after the merge, on the same inputs except that the pull request is closed.
    decision, recorded_at: new Date().toISOString(), mode,
  };
}

const inert = (text) => String(text).replace(/[`|<>\r\n@]/g, '?').slice(0, 300);

function comment(record) {
  const who = record.merged_by ? record.merged_by.login : 'unknown';
  const head = record.override ? '**Merged without a merge-policy pass (override).**' :
    record.findings.length ? '**Merged; the audit has findings.**' : 'Merged under merge-policy.';
  // Backticks are written as JSON escapes: the record stays valid JSON and cannot close the code block.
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
  // A manual run for one pull request stops here; every other run also copies the trail.
  if (numbers.length !== 1 || !env.MERGE_POLICY_PR) {
    const since = Date.now() - DAYS * 24 * 3600 * 1000;
    let entries = await trail(c, repository.default_branch, since);
    fs.writeFileSync('merge-audit-trail.json', JSON.stringify(entries, null, 2) + '\n');
    if (mode === 'enforce' && policy.audit_issue && entries.length) {
      const before = new Date(since - 24 * 3600 * 1000).toISOString();
      const written = (await c.pages(`issues/${policy.audit_issue}/comments?since=${before}`)).items.map((x) => String(x.body)).join('\n');
      entries = entries.filter((x) => !written.includes(`<!-- ${x.key} -->`));
      if (entries.length) {
        await c.gh(`issues/${policy.audit_issue}/comments`, {method: 'POST',
          body: {body: entries.map((x) => `- ${inert(x.text)} <!-- ${x.key.replace(/[^A-Za-z0-9:._-]/g, '')} -->`).join('\n')}});
      }
    }
    for (const x of entries)
      console.log(x.text.replace(/[\r\n]+/g, ' ').replace(/::/g, ': :'));
  }
  console.log(`Looked at ${numbers.length} merged pull requests`);
  return failed ? 1 : 0;
}

module.exports = {findings, comment, overrideReason, trail, MARKER};

if (require.main === module) {
  main().then((exitCode) => process.exitCode = exitCode, (e) => {
    console.log(`::error title=merge-audit::${String(e.message).replace(/[\r\n]+/g, ' ').replace(/::/g, ': :')}`);
    process.exitCode = 1;
  });
}
