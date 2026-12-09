'use strict';
// Pure decision for one pull request at one head commit; github.js collects the input, gate.js posts the result.

const WRITE = ['admin', 'maintain', 'write'];
const POLICY_KEYS = ['version', 'status_app', 'reviewer_app', 'agent_authors', 'checks', 'agent_prs_without_human',
  'agent_approval', 'audit_issue'];
const DEFAULT_POLICY = {version: 1, status_app: null, reviewer_app: null, agent_authors: [], checks: [],
  agent_prs_without_human: 'eligible_only', agent_approval: {max_changed_files: 20, max_changed_lines: 400}, audit_issue: null};
const CHECK_FAILED = ['failure', 'cancelled', 'timed_out', 'action_required', 'stale', 'startup_failure', 'error'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v) => Number.isInteger(v) && v >= 0;
const fail = (message) => { throw new Error(message); };
const list = (v, key) => v === undefined ? [] : Array.isArray(v) ? v : fail(`${key} must be a list`);

function identity(v, at) {
  if (!isObject(v) || typeof v.login !== 'string' || !v.login || !Number.isInteger(v.id) || v.id <= 0 ||
      Object.keys(v).some((k) => !['login', 'id', 'commit_emails'].includes(k)))
    fail(`${at} must be {"login": "...", "id": <number>}`);
  return {login: v.login, id: v.id};
}

// Unknown keys are errors: a typo must not silently turn a rule off.
function parsePolicy(text) {
  if (text === undefined || text === null)
    return {...DEFAULT_POLICY};
  const doc = JSON.parse(text);
  if (!isObject(doc) || doc.version !== 1)
    fail('the policy must be an object with version 1');
  const extra = Object.keys(doc).find((k) => !POLICY_KEYS.includes(k));
  if (extra)
    fail(`unknown key ${extra}`);
  const p = {...DEFAULT_POLICY};
  for (const key of ['status_app', 'reviewer_app'])
    p[key] = doc[key] ? identity(doc[key], key) : null;
  p.agent_authors = list(doc.agent_authors, 'agent_authors').map((a, i) => {
    const emails = (isObject(a) && a.commit_emails) || [];
    if (!Array.isArray(emails) || emails.some((e) => typeof e !== 'string' || !e.includes('@')))
      fail(`agent_authors[${i}].commit_emails must be a list of addresses`);
    return {...identity(a, `agent_authors[${i}]`), commit_emails: emails.map((e) => e.toLowerCase())};
  });
  if (p.reviewer_app && p.agent_authors.some((a) => a.id === p.reviewer_app.id))
    fail('reviewer_app is also an agent author');
  p.checks = list(doc.checks, 'checks').map((c, i) => {
    if (!isObject(c) || typeof c.name !== 'string' || !c.name || /^merge-policy\b/.test(c.name) ||
        Object.keys(c).some((k) => !['name', 'app_id', 'optional'].includes(k)) ||
        (c.app_id !== undefined && !(Number.isInteger(c.app_id) && c.app_id > 0)) ||
        (c.optional !== undefined && typeof c.optional !== 'boolean'))
      fail(`checks[${i}] must be {"name": "...", "app_id": <number>, "optional": <bool>}`);
    return {name: c.name, app_id: c.app_id || null, optional: c.optional === true};
  });
  if (doc.agent_prs_without_human !== undefined) {
    if (!['eligible_only', 'by_tier'].includes(doc.agent_prs_without_human))
      fail('agent_prs_without_human must be eligible_only or by_tier');
    p.agent_prs_without_human = doc.agent_prs_without_human;
  }
  if (doc.agent_approval !== undefined) {
    const a = doc.agent_approval;
    if (!isObject(a) || Object.keys(a).length !== 2 || !isCount(a.max_changed_files) || !isCount(a.max_changed_lines))
      fail('agent_approval must be {"max_changed_files": n, "max_changed_lines": n}');
    p.agent_approval = {max_changed_files: a.max_changed_files, max_changed_lines: a.max_changed_lines};
  }
  if (doc.audit_issue !== undefined && doc.audit_issue !== null) {
    if (!(Number.isInteger(doc.audit_issue) && doc.audit_issue > 0))
      fail('audit_issue must be an issue number');
    p.audit_issue = doc.audit_issue;
  }
  return p;
}

// Same account only when id and login both match.
const sameAccount = (user, known) => !!user && !!known && user.id === known.id &&
  String(user.login).toLowerCase() === String(known.login).toLowerCase();
const isApp = (user, app) => sameAccount(user, app) && user.type === 'Bot';
const person = (user) => user ? {login: user.login, id: user.id, type: user.type} : null;

function riskNote(body) {
  const text = String(body || '').replace(/<!--[\s\S]*?(-->|$)/g, '');
  const m = /^[ \t]*\*\*Risk note:?\*\*:?(.*)$/m.exec(text);
  return m ? m[1].trim() : '';
}

// Latest APPROVED / CHANGES_REQUESTED / DISMISSED review per reviewer; comments do not replace them.
function latestReviews(reviews) {
  const latest = new Map();
  for (const r of reviews.slice().sort((a, b) => a.id - b.id)) {
    if (r.user && Number.isInteger(r.user.id) && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state))
      latest.set(r.user.id, r);
  }
  return [...latest.values()];
}

// Author, commit authors and committers, and co-authors GitHub ties to an account. An unnamed commit identity blocks.
function writers(input, policy) {
  const accounts = new Map();
  const unattributed = [];
  const add = (user) => user && accounts.set(user.id, person(user));
  add(input.pull_request.author);
  for (const c of input.commits.items) {
    for (const co of c.co_authors || [])
      add(co.user);
    for (const role of ['author', 'committer']) {
      const email = String(c[`${role}_email`] || '').toLowerCase();
      const agent = policy.agent_authors.find((a) => a.commit_emails.includes(email));
      if (c[role])
        add(c[role]);
      else if (agent)
        add({login: agent.login, id: agent.id, type: 'Bot'});
      else if (!(role === 'committer' && c.author && email === String(c.author_email || '').toLowerCase()))
        unattributed.push(`${String(c.sha).slice(0, 7)} ${role}`);
    }
  }
  return {accounts, unattributed};
}

function checkResult(check, data) {
  const runs = data.runs.filter((r) => r.name === check.name && (check.app_id === null || r.app_id === check.app_id));
  // A commit status names no App, so it cannot satisfy a check pinned to one.
  const statuses = check.app_id === null ? data.statuses.filter((s) => s.context === check.name) : [];
  const results = [
    ...runs.map((r) => r.status !== 'completed' ? 'pending' : r.conclusion === 'success' ? 'success' :
      ['skipped', 'neutral'].includes(r.conclusion) ? r.conclusion : CHECK_FAILED.includes(r.conclusion) ? 'failed' : 'unknown'),
    ...statuses.map((s) => ['success', 'pending'].includes(s.state) ? s.state : CHECK_FAILED.includes(s.state) ? 'failed' : 'unknown'),
  ];
  const result = ['unknown', 'failed', 'pending', 'neutral', 'skipped', 'success'].find((r) => results.includes(r)) || 'missing';
  const ok = result === 'success' || (check.optional && ['missing', 'skipped', 'neutral'].includes(result));
  return {name: check.name, optional: check.optional, result, ok};
}

function decide(input) {
  const reasons = [];
  const block = (code, detail) => reasons.push({code, blocks: true, ...(detail ? {detail: String(detail).slice(0, 300)} : {})});
  const wait = (code, detail) => reasons.push({code, blocks: false, ...(detail ? {detail: String(detail).slice(0, 300)} : {})});
  const pr = input.pull_request;
  const mode = input.mode === 'enforce' ? 'enforce' : 'report';

  for (const e of input.errors || [])
    block('error', e);
  let policy = {...DEFAULT_POLICY};
  try {
    policy = parsePolicy(input.policy_text);
  }
  catch (e) {
    block('policy-invalid', e.message);
  }
  // A failed final read is an error, not a move: only a different head or base is stale.
  const reread = !!input.head_sha_after && !!input.base_ref_after;
  if ((input.expected_head_sha && input.expected_head_sha !== pr.head_sha) ||
      (reread && (input.head_sha_after !== pr.head_sha || input.base_ref_after !== pr.base_ref)))
    block('head-moved');
  else if (!reread)
    block('error', 'the pull request could not be read again');
  if (pr.state !== 'open')
    block('not-open');
  if (pr.draft)
    block('draft');
  const baseIsDefault = pr.base_ref === input.default_branch && pr.base_repository === input.repository;
  if (!baseIsDefault)
    block('base-not-default', `base is ${pr.base_ref}`);
  const fork = pr.head_repository !== input.repository;
  for (const name of ['commits', 'reviews', 'dismissals', 'checks']) {
    if (!input[name] || input[name].complete !== true)
      block('incomplete', name);
  }

  // Anything but a clean resolver answer is tier 3 and blocks.
  const r = isObject(input.risk) ? input.risk : null;
  const riskOk = !!r && r.status === 'ok' && Array.isArray(r.reasons) && !r.reasons.length && [0, 1, 2, 3].includes(r.tier) &&
    ['agent', 'human_or_agent', 'human'].includes(r.required_review) && typeof r.risk_note_required === 'boolean';
  if (!riskOk)
    block('risk-fallback', r && Array.isArray(r.reasons) && r.reasons.length ? r.reasons.join(', ') : 'no risk decision');
  const risk = {
    status: riskOk ? 'ok' : 'fallback', tier: riskOk ? r.tier : 3, required_review: riskOk ? r.required_review : 'human',
    risk_note_required: riskOk ? r.risk_note_required : true, agent_merge_allowed: riskOk && r.agent_merge_allowed === true,
    reasons: r && Array.isArray(r.reasons) ? r.reasons.map(String) : [], risk_sha: input.base_sha,
  };
  if (risk.risk_note_required && !riskNote(pr.body))
    block('risk-note-missing');

  const {accounts: wrote, unattributed} = writers(input, policy);
  if (unattributed.length)
    block('unattributed-commits', unattributed.slice(0, 5).join(', '));

  const authorIsBot = !pr.author || pr.author.type !== 'User';
  const authorIsAgent = !!pr.author && pr.author.type === 'Bot' && policy.agent_authors.some((a) => sameAccount(pr.author, a));
  const notEligible = [
    ...(authorIsAgent ? [] : ['author-not-agent']), ...(risk.agent_merge_allowed ? [] : ['tier-forbids-agent-merge']),
    ...(input.kill_switch === true ? [] : ['kill-switch-off']), ...(fork ? ['fork'] : []),
    ...(baseIsDefault ? [] : ['base-not-default'])];
  const needsHuman = risk.required_review === 'human' ||
    (authorIsBot && notEligible.length > 0 && policy.agent_prs_without_human === 'eligible_only');

  // Only a human with write access who did not write the pull request lifts a request for changes by dismissing it.
  const dismissals = new Map(((input.dismissals && input.dismissals.items) || []).map((e) => [e.review_id, e]));
  const mayDismiss = (actor) => !!actor && actor.type === 'User' && WRITE.includes(input.permissions[actor.login]) &&
    !wrote.has(actor.id);
  const lines = pr.additions + pr.deletions;
  const limit = policy.agent_approval;
  const tooLarge = !(pr.changed_files <= limit.max_changed_files && lines <= limit.max_changed_lines);
  const reviews = latestReviews(input.reviews.items).map((review) => {
    const user = review.user;
    const kind = user.type === 'User' && WRITE.includes(input.permissions[user.login]) ? 'human' :
      isApp(user, policy.reviewer_app) ? 'reviewer_app' : 'other';
    const out = {reviewer: person(user), state: review.state, commit_id: review.commit_id, kind, counted: false, objects: false};
    const dismissal = review.state === 'DISMISSED' ? dismissals.get(review.id) : undefined;
    const dismisser = dismissal && dismissal.actor ? dismissal.actor.login : 'nobody known';
    // A dismissed review whose earlier state is unknown reads as a request for changes.
    const state = review.state !== 'DISMISSED' ? review.state :
      dismissal && (['approved', 'commented'].includes(String(dismissal.state).toLowerCase()) || mayDismiss(dismissal.actor)) ?
        'DISMISSED' : 'CHANGES_REQUESTED';
    // Objections come before the writer check: a writer's request for changes still blocks.
    if (state === 'DISMISSED')
      out.why = `dismissed by ${dismisser}`;
    else if (kind === 'other')
      out.why = user.type === 'User' ? 'no write access' : 'not the reviewer App';
    else if (state === 'CHANGES_REQUESTED') {
      out.objects = true;
      out.why = review.state === 'DISMISSED' ? `requests changes: dismissed by ${dismisser}, who may not lift it` : 'requests changes';
    }
    else if (wrote.has(user.id))
      out.why = 'wrote the pull request';
    else if (review.commit_id !== pr.head_sha)
      out.why = 'approved an older commit';
    else if (kind === 'reviewer_app' && needsHuman)
      out.why = 'a human approval is required';
    else if (kind === 'reviewer_app' && tooLarge)
      out.why = `too large for an agent approval: ${pr.changed_files} files, ${lines} lines`;
    else {
      out.counted = true;
      out.why = 'approves the head commit';
    }
    return out;
  });
  const objections = reviews.filter((v) => v.objects);
  const approvals = reviews.filter((v) => v.counted);
  if (objections.length)
    block('changes-requested', objections.map((v) => v.reviewer.login).join(', '));
  if (!approvals.length)
    wait('approval-missing', needsHuman ? 'a human with write access' : 'a human with write access or the reviewer App');

  const checks = policy.checks.map((c) => checkResult(c, input.checks || {runs: [], statuses: []}));
  for (const c of checks.filter((x) => !x.ok)) {
    if (['pending', 'missing'].includes(c.result))
      wait('check-pending', `${c.name}: ${c.result}`);
    else
      block('check-not-successful', `${c.name}: ${c.result}`);
  }

  const mergeable = reasons.length === 0;
  const state = reasons.some((x) => x.blocks) ? 'failure' : reasons.length ? 'pending' : 'success';
  const verdict = `tier ${risk.tier}: ` + (mergeable ? `approved by ${approvals.map((v) => v.reviewer.login).join(', ')}` :
    reasons.map((x) => x.detail ? `${x.code} (${x.detail})` : x.code).join('; '));
  const eligible = mergeable && notEligible.length === 0;
  const agentReasons = eligible ? [] : [...notEligible, ...(mergeable ? [] : ['not-mergeable-by-policy'])];
  const cut = (s) => s.length > 140 ? s.slice(0, 137) + '...' : s;
  // Report mode posts under another context, always green, so it can neither pass nor block.
  const statuses = mode === 'enforce' ?
    [{context: 'merge-policy', state, description: cut(verdict)}] :
    [{context: 'merge-policy (report)', state: 'success',
      description: cut(`report only: would ${mergeable ? 'pass' : state === 'pending' ? 'wait' : 'block'}: ${verdict}`)}];
  if (authorIsBot) {
    const text = eligible ? 'the agent may merge' : `not eligible: ${agentReasons.join(', ')}`;
    statuses.push(mode === 'enforce' ? {context: 'merge-policy/agent-merge', state: eligible ? 'success' : 'failure', description: cut(text)} :
      {context: 'merge-policy/agent-merge (report)', state: 'success', description: cut(`report only: ${text}`)});
  }

  return {
    mode, repository: input.repository,
    pull_request: {number: pr.number, author: person(pr.author), author_is_agent: authorIsAgent, base_ref: pr.base_ref,
      base_sha: input.base_sha, head_sha: pr.head_sha, draft: pr.draft === true, fork},
    risk, required_review: needsHuman ? 'human' : risk.required_review, reviews, checks,
    mergeable_by_policy: mergeable, agent_merge_eligible: eligible, state, reasons, agent_merge_reasons: agentReasons, statuses,
  };
}

module.exports = {DEFAULT_POLICY, parsePolicy, riskNote, latestReviews, decide, sameAccount, isApp};
