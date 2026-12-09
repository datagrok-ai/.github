#!/usr/bin/env node
'use strict';
// merge-policy gate, run by .github/workflows/merge-policy.yaml from the default branch.
// For each pull request of the event: collect its state through the API, decide, write merge-policy-<n>.json and the
// job summary, post the commit statuses on the head commit. Contract: README.md next to this file.

const fs = require('fs');
const {decide, parsePolicy} = require('./decide.js');
const {EVALUATING, client, collect, lastStatus, postStatus} = require('./github.js');

const WORKFLOW_TOKEN = {login: 'github-actions[bot]', id: 41898282};
// Text that came from the pull request, made inert for Markdown and for workflow commands.
const code = (text) => '`' + String(text).replace(/[`|<>\r\n]/g, '?').slice(0, 300) + '`';
const line = (text) => String(text).replace(/[\r\n]+/g, ' ').replace(/::/g, ': :');
const cut = (s) => s.length > 140 ? s.slice(0, 137) + '...' : s;
const CONTEXTS = ['merge-policy', 'merge-policy/agent-merge'];

// The pull requests an event is about, each with the head commit the event was raised for.
async function targets(c, name, event, manual, mode) {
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
  // The sweep: every open pull request whose status is not a pass is decided again, so one that waits for a check
  // whose completion started no run (a CI workflow missing from the caller's list, a status from outside Actions,
  // an API error) does not wait for ever. A pass is left alone: no flicker, no growing list of statuses.
  if (name === 'schedule') {
    const base = (event.repository && event.repository.default_branch) || (await c.gh('')).default_branch;
    const open = await c.pages(`pulls?state=open&base=${encodeURIComponent(base)}`);
    if (!open.complete)
      throw new Error('too many open pull requests');
    const out = [];
    for (const p of open.items) {
      const last = await lastStatus(c, p.head.sha, mode === 'enforce' ? 'merge-policy' : 'merge-policy (report)');
      const passes = last && last.state === 'success' && (mode === 'enforce' || /^report only: would pass/.test(last.description || ''));
      if (!passes)
        out.push({number: p.number, expected: p.head.sha});
    }
    return out;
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

async function main(env = process.env) {
  const mode = env.MERGE_POLICY_MODE === 'enforce' ? 'enforce' : 'report';
  // An enforcing status from the workflow token proves nothing: any workflow in a pull request can post one.
  if (mode === 'enforce' && env.MERGE_POLICY_APP_TOKEN !== 'true' && env.MERGE_POLICY_STAND_IN !== 'true')
    throw new Error('enforce mode needs the token of the merge-policy App');
  const c = client(env.GITHUB_REPOSITORY, env.GH_TOKEN);
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  const list = await targets(c, env.GITHUB_EVENT_NAME, event, env.MERGE_POLICY_PR, mode);
  if (!list.length)
    console.log('No pull request for this event');
  let failed = 0;
  for (const target of list) {
    let since = null;
    let head = null;
    try {
      // Up to three evaluations: when another run posted a decision for this commit while this one was reading, this
      // one may have read the older state, so it reads again instead of overwriting (runs of different concurrency
      // groups: a push, a manual run, the sweep). The third posts in any case.
      for (let attempt = 1; attempt <= 3; attempt++) {
        const input = await collect(c, target.number, {
          mode, killSwitch: env.MERGE_POLICY_AGENT_MERGE === 'on', expectedHeadSha: target.expected,
          // Fail closed if this run dies: a pass on the head becomes `pending` before anything else is read. Not for
          // a run that is already stale, which must leave the head alone.
          onHead: async (sha) => {
            head = sha;
            since = c.serverTime;
            if (mode !== 'enforce' || attempt > 1 || (target.expected && target.expected !== sha))
              return;
            for (const context of CONTEXTS) {
              const last = await lastStatus(c, sha, context);
              if (last && last.state === 'success')
                await c.gh(`statuses/${sha}`, {method: 'POST', body: {context, state: 'pending', description: EVALUATING, target_url: runUrl}});
            }
          },
        });
        const decision = {...decide(input), evaluated_at: new Date().toISOString(), run_url: runUrl, attempt};
        fs.writeFileSync(`merge-policy-${target.number}.json`, JSON.stringify(decision, null, 2) + '\n');
        // A closed pull request gets no status, and neither does a commit that is no longer the head: this run is
        // stale, the run for the new head decides.
        const stale = decision.reasons.find((r) => ['head-moved', 'not-open'].includes(r.code));
        if (stale) {
          if (env.GITHUB_STEP_SUMMARY)
            fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary(decision));
          console.log(`::notice title=merge-policy::#${target.number}: nothing posted (${stale.code}${stale.detail ? ': ' + line(stale.detail) : ''})`);
          break;
        }
        let self = WORKFLOW_TOKEN;
        try {
          self = (env.MERGE_POLICY_APP_TOKEN === 'true' && parsePolicy(input.policy_text).status_app) || WORKFLOW_TOKEN;
        }
        catch (_) {}
        const sha = input.pull_request.head_sha;
        let later = false;
        for (const status of decision.statuses) {
          const last = await lastStatus(c, sha, status.context);
          later = later || !!(last && last.creator && last.creator.id === self.id && last.description !== EVALUATING &&
            last.target_url !== runUrl && since && Date.parse(last.created_at) >= since);
        }
        if (later && attempt < 3) {
          console.log(`#${target.number} ${sha}: another run posted while this one read; reading again`);
          continue;
        }
        if (env.GITHUB_STEP_SUMMARY)
          fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary(decision));
        for (const status of decision.statuses) {
          const posted = await postStatus(c, sha, status, runUrl, self);
          console.log(`#${target.number} ${sha} ${status.context}: ${status.state}, ${line(status.description)}${posted ? '' : ' (unchanged)'}`);
        }
        break;
      }
    }
    catch (e) {
      failed++;
      console.log(`::error title=merge-policy::#${target.number}: ${line(e.message)}`);
      // Fail closed: the error replaces whatever an earlier run said about the commit of the event (the head, unless
      // this run was stale anyway). Report mode stays green.
      const sha = target.expected || head || e.headSha;
      if (mode !== 'enforce' || !sha)
        continue;
      try {
        for (const context of CONTEXTS) {
          const last = context === CONTEXTS[0] ? null : await lastStatus(c, sha, context);
          if (context === CONTEXTS[0] || last)
            await c.gh(`statuses/${sha}`, {method: 'POST', body: {context, state: 'failure',
              description: cut(`error: ${line(e.message)}`), target_url: runUrl}});
        }
        console.log(`#${target.number} ${sha}: failure posted`);
      }
      catch (e2) {
        console.log(`::error title=merge-policy::#${target.number}: the failure could not be posted either: ${line(e2.message)}`);
      }
    }
  }
  if (failed)
    throw new Error(`${failed} of ${list.length} pull requests not decided`);
}

module.exports = {targets, summary, main};

if (require.main === module) {
  main().catch((e) => {
    // Errors about one pull request were posted on it as a failure; this is the run's own exit code.
    console.log(`::error title=merge-policy::${line(e.message)}`);
    process.exitCode = 1;
  });
}
