#!/usr/bin/env node
'use strict';
// The trusted half of the second-agent review, run by .github/workflows/agent-review.yaml from the default branch.
// The review itself (a model reading the pull request) runs elsewhere, without this job's credential, and leaves a
// verdict file. That file is untrusted: the pull request can talk the model into writing anything. This job takes
// from it one word (approve, request_changes or comment) and a summary to quote, and checks everything else itself:
// which pull request, which commit, its risk tier, who wrote it, how big it is. Then it submits the review as the
// reviewer App, pinned to the commit.

const fs = require('fs');
const {decide, parsePolicy, isApp} = require('./decide.js');
const {client, collect} = require('./github.js');
const {targets} = require('./gate.js');

const WORKFLOW_TOKEN = {login: 'github-actions[bot]', id: 41898282};
const MAX_BYTES = 64 * 1024;
// Reasons of the gate that do not stop a review: they are what the review is for.
const EXPECTED = ['approval-missing', 'check-pending', 'check-not-successful', 'changes-requested'];

function parseVerdict(text) {
  const v = JSON.parse(text);
  if (v === null || typeof v !== 'object' || Array.isArray(v))
    throw new Error('the verdict must be an object');
  const extra = Object.keys(v).filter((k) => !['verdict', 'head_sha', 'summary', 'findings'].includes(k));
  if (extra.length)
    throw new Error(`unknown key ${extra[0]}`);
  if (!['approve', 'request_changes', 'comment'].includes(v.verdict))
    throw new Error('verdict must be approve, request_changes or comment');
  if (typeof v.head_sha !== 'string' || !/^[0-9a-f]{40}$/.test(v.head_sha))
    throw new Error('head_sha must be a commit');
  if (typeof v.summary !== 'string')
    throw new Error('summary must be text');
  if (!Array.isArray(v.findings) || v.findings.length > 100 || v.findings.some((f) => typeof f !== 'string'))
    throw new Error('findings must be a list of at most 100 texts');
  return v;
}

// What the reviewer App submits: {event: 'APPROVE' | 'REQUEST_CHANGES' | null, why: [...]}.
// `self` is the account of this job's token; `runHeadSha` the commit the review ran on, as GitHub reports it.
function judge(verdict, input, decision, policy, self, runHeadSha) {
  const why = [];
  const pr = input.pull_request;
  if (verdict.verdict === 'comment')
    return {event: null, why: ['the review only comments']};
  if (verdict.head_sha !== runHeadSha || runHeadSha !== pr.head_sha)
    why.push('the review is of another commit than the head');
  if (!policy.reviewer_app || !isApp({...self, type: 'Bot'}, policy.reviewer_app))
    why.push('this job is not the reviewer App of the policy');
  // The tier comes from the gate's own reading of the changed paths, never from the review.
  if (decision.risk.status !== 'ok' || decision.required_review === 'human')
    why.push(`this pull request needs a human approval (risk tier ${decision.risk.tier}): the agent only comments`);
  const stops = decision.reasons.filter((r) => !EXPECTED.includes(r.code)).map((r) => r.code);
  if (stops.length)
    why.push(`the gate reports ${[...new Set(stops)].join(', ')}`);
  if (pr.head_repository !== input.repository)
    why.push('the pull request comes from a fork');
  if (isApp(pr.author, policy.reviewer_app) ||
      input.commits.items.some((x) => isApp(x.author, policy.reviewer_app) || isApp(x.committer, policy.reviewer_app)))
    why.push('the reviewer App wrote this pull request');
  if (verdict.verdict === 'approve') {
    if (verdict.findings.length)
      why.push(`the review lists ${verdict.findings.length} findings`);
    const limit = policy.agent_approval;
    const lines = pr.additions + pr.deletions;
    if (!(pr.changed_files <= limit.max_changed_files) || !(lines <= limit.max_changed_lines))
      why.push(`too large for an agent approval: ${pr.changed_files} files, ${lines} lines`);
  }
  else if (!verdict.findings.length)
    why.push('a request for changes needs findings');
  if (why.length)
    return {event: null, why};
  return {event: verdict.verdict === 'approve' ? 'APPROVE' : 'REQUEST_CHANGES', why: []};
}

// Model output, quoted in a review: no mentions, links, HTML or formatting.
const plain = (text, max) => String(text).replace(/[^\x20-\x7e\n]/g, ' ').replace(/[`<>\[\]()@#*_~|\\!]/g, ' ')
  .replace(/https?:\S+/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim().slice(0, max);

function body(verdict, decision) {
  const head = decision.pull_request.head_sha.slice(0, 7);
  const lines = verdict.verdict === 'approve' ?
    [`Agent review of ${head}: no findings. Risk tier ${decision.risk.tier}, where the reviewer agent may approve.`] :
    [`Agent review of ${head}: changes requested.`, ...verdict.findings.slice(0, 20).map((f) => `- ${plain(f, 300)}`)];
  const summary = plain(verdict.summary, 1000);
  if (summary)
    lines.push('', ...summary.split('\n').map((l) => `> ${l}`));
  return lines.join('\n') + '\n';
}

async function main() {
  const env = process.env;
  const say = (text) => {
    console.log(`::notice title=Agent review::${String(text).replace(/[\r\n]+/g, ' ').replace(/::/g, ': :')}`);
    if (env.GITHUB_STEP_SUMMARY)
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${String(text).replace(/[`|<>\r\n@]/g, '?')}\n\n`);
  };
  const file = env.VERDICT_FILE;
  const stat = fs.lstatSync(file, {throwIfNoEntry: false});
  if (!stat)
    return say('No verdict from the review: nothing submitted');
  if (!stat.isFile() || stat.size > MAX_BYTES)
    throw new Error('the verdict is not a small regular file');
  const verdict = parseVerdict(fs.readFileSync(file, 'utf8'));
  const c = client(env.GITHUB_REPOSITORY, env.GH_TOKEN);
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  if (env.GITHUB_EVENT_NAME !== 'workflow_run')
    throw new Error('runs only after the review workflow, on workflow_run');
  // Which pull request and which commit: from GitHub's record of the review run, not from the verdict.
  const list = await targets(c, 'workflow_run', event);
  if (list.length !== 1)
    return say(`The review run belongs to ${list.length} pull requests: nothing submitted`);
  const {number, expected} = list[0];
  if (env.GITHUB_OUTPUT)
    fs.appendFileSync(env.GITHUB_OUTPUT, `pr=${number}\n`);
  const input = await collect(c, number, {mode: 'enforce', killSwitch: env.MERGE_POLICY_AGENT_MERGE === 'on', expectedHeadSha: expected});
  const decision = decide(input);
  let policy;
  try {
    policy = parsePolicy(input.policy_text);
  }
  catch (e) {
    return say(`#${number}: the policy file is invalid: nothing submitted`);
  }
  const self = env.AGENT_REVIEW_APP_TOKEN === 'true' ? policy.reviewer_app : WORKFLOW_TOKEN;
  const result = judge(verdict, input, decision, policy, self || {}, expected);
  if (!result.event)
    return say(`#${number}: verdict ${verdict.verdict}, nothing submitted: ${result.why.join('; ')}`);
  const mine = input.reviews.items.filter((r) => r.user && r.user.id === self.id && r.commit_id === input.pull_request.head_sha &&
    ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)).pop();
  if (mine && mine.state === (result.event === 'APPROVE' ? 'APPROVED' : 'CHANGES_REQUESTED'))
    return say(`#${number}: already reviewed at ${input.pull_request.head_sha.slice(0, 7)}: ${mine.state}`);
  await c.gh(`pulls/${number}/reviews`, {method: 'POST',
    body: {commit_id: input.pull_request.head_sha, event: result.event, body: body(verdict, decision)}});
  if (env.GITHUB_OUTPUT)
    fs.appendFileSync(env.GITHUB_OUTPUT, `submitted=${result.event}\n`);
  say(`#${number}: ${result.event} submitted for ${input.pull_request.head_sha.slice(0, 7)}, risk tier ${decision.risk.tier}`);
}

module.exports = {parseVerdict, judge, body, plain};

if (require.main === module) {
  main().catch((e) => {
    console.log(`::error title=Agent review::${String(e.message).replace(/[\r\n]+/g, ' ').replace(/::/g, ': :')}`);
    process.exitCode = 1;
  });
}
