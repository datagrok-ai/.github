'use strict';
// The merge-policy decision: a pure function of what GitHub says about one pull request at one head commit.
// No I/O here. github.js collects the input, gate.js publishes the result. Contract: README.md next to this file.

const SCHEMA = 1;
const WRITE = ['admin', 'maintain', 'write'];
const REVIEW_STATES = ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'];
const POLICY_KEYS = ['version', 'status_app', 'reviewer_app', 'agent_authors', 'checks', 'agent_prs_without_human',
  'agent_approval', 'audit_issue'];
const DEFAULT_POLICY = {
  version: 1,
  status_app: null,
  reviewer_app: null,
  agent_authors: [],
  checks: [],
  agent_prs_without_human: 'eligible_only',
  agent_approval: {max_changed_files: 20, max_changed_lines: 400},
  audit_issue: null,
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v) => Number.isInteger(v) && v >= 0;

function identity(v, at) {
  if (!isObject(v) || typeof v.login !== 'string' || v.login === '' || !Number.isInteger(v.id) || v.id <= 0)
    throw new Error(`${at} must be {"login": "...", "id": <number>}`);
  const extra = Object.keys(v).filter((k) => !['login', 'id', 'commit_emails'].includes(k));
  if (extra.length)
    throw new Error(`${at}: unknown key ${extra[0]}`);
  return {login: v.login, id: v.id};
}

// .github/merge-policy.json of a repository, read from its default branch. Unknown keys are errors: a typo must not
// silently turn a rule off.
function parsePolicy(text) {
  if (text === undefined || text === null)
    return {...DEFAULT_POLICY};
  const doc = JSON.parse(text);
  if (!isObject(doc))
    throw new Error('the policy must be an object');
  const extra = Object.keys(doc).filter((k) => !POLICY_KEYS.includes(k));
  if (extra.length)
    throw new Error(`unknown key ${extra[0]}`);
  if (doc.version !== 1)
    throw new Error('version must be 1');
  const policy = {...DEFAULT_POLICY};
  for (const key of ['status_app', 'reviewer_app']) {
    if (doc[key] !== undefined && doc[key] !== null)
      policy[key] = identity(doc[key], key);
  }
  if (doc.agent_authors !== undefined) {
    if (!Array.isArray(doc.agent_authors))
      throw new Error('agent_authors must be a list');
    policy.agent_authors = doc.agent_authors.map((a, i) => {
      const emails = isObject(a) && a.commit_emails !== undefined ? a.commit_emails : [];
      if (!Array.isArray(emails) || emails.some((e) => typeof e !== 'string' || !e.includes('@')))
        throw new Error(`agent_authors[${i}].commit_emails must be a list of addresses`);
      return {...identity(a, `agent_authors[${i}]`), commit_emails: emails.map((e) => e.toLowerCase())};
    });
  }
  if (policy.reviewer_app && policy.agent_authors.some((a) => a.id === policy.reviewer_app.id))
    throw new Error('reviewer_app is also an agent author: the reviewer must be a different identity');
  if (doc.checks !== undefined) {
    if (!Array.isArray(doc.checks))
      throw new Error('checks must be a list');
    policy.checks = doc.checks.map((c, i) => {
      const at = `checks[${i}]`;
      if (!isObject(c) || typeof c.name !== 'string' || c.name === '')
        throw new Error(`${at} needs a name`);
      const unknown = Object.keys(c).filter((k) => !['name', 'app_id', 'optional'].includes(k));
      if (unknown.length)
        throw new Error(`${at}: unknown key ${unknown[0]}`);
      if (/^merge-policy\b/.test(c.name))
        throw new Error(`${at}: the gate cannot require its own status`);
      if (c.app_id !== undefined && (!Number.isInteger(c.app_id) || c.app_id <= 0))
        throw new Error(`${at}: app_id must be a number`);
      if (c.optional !== undefined && typeof c.optional !== 'boolean')
        throw new Error(`${at}: optional must be true or false`);
      return {name: c.name, app_id: c.app_id === undefined ? null : c.app_id, optional: c.optional === true};
    });
    if (new Set(policy.checks.map((c) => c.name)).size !== policy.checks.length)
      throw new Error('checks: a name is repeated');
  }
  if (doc.agent_prs_without_human !== undefined) {
    if (!['eligible_only', 'by_tier'].includes(doc.agent_prs_without_human))
      throw new Error('agent_prs_without_human must be eligible_only or by_tier');
    policy.agent_prs_without_human = doc.agent_prs_without_human;
  }
  if (doc.agent_approval !== undefined) {
    const a = doc.agent_approval;
    if (!isObject(a) || Object.keys(a).sort().join() !== 'max_changed_files,max_changed_lines' ||
        !isCount(a.max_changed_files) || !isCount(a.max_changed_lines))
      throw new Error('agent_approval must be {"max_changed_files": n, "max_changed_lines": n}');
    policy.agent_approval = {max_changed_files: a.max_changed_files, max_changed_lines: a.max_changed_lines};
  }
  if (doc.audit_issue !== undefined && doc.audit_issue !== null) {
    if (!Number.isInteger(doc.audit_issue) || doc.audit_issue <= 0)
      throw new Error('audit_issue must be an issue number');
    policy.audit_issue = doc.audit_issue;
  }
  return policy;
}

// An account is the same account only by its numeric id; the login must agree, so that a wrong pair in a file matches nobody.
const sameAccount = (user, known) => !!user && !!known && user.id === known.id &&
  String(user.login).toLowerCase() === String(known.login).toLowerCase();
const isApp = (user, app) => sameAccount(user, app) && user.type === 'Bot';
const person = (user) => user ? {login: user.login, id: user.id, type: user.type} : null;

// The text after `**Risk note:**` in the description, comments removed.
function riskNote(body) {
  const lines = String(body || '').replace(/<!--[\s\S]*?(-->|$)/g, '').replace(/\r/g, '').split('\n');
  for (const line of lines) {
    const m = /^\*\*Risk note:?\*\*:?(.*)$/.exec(line.trim());
    if (m)
      return m[1].trim();
  }
  return '';
}

// Latest review of each reviewer that carries a decision. A comment does not replace an approval or a request for
// changes; a dismissal does.
function latestReviews(reviews) {
  const latest = new Map();
  for (const r of reviews.slice().sort((a, b) => a.id - b.id)) {
    if (!r.user || !Number.isInteger(r.user.id) || !REVIEW_STATES.includes(r.state))
      continue;
    latest.set(r.user.id, r);
  }
  return [...latest.values()];
}

// Everyone who wrote the pull request: its author, the authors and committers of its commits, and the people its
// `Co-authored-by:` trailers name, when GitHub can tie the address to an account.
// A commit whose author or committer GitHub cannot name counts for an agent whose address it carries, and blocks
// otherwise: nobody can tell whose approval that commit voids. A trailer is free text (agents add their own), so an
// address that names no account is only reported.
function writers(input, policy) {
  const accounts = new Map();
  const unattributed = [];
  const unlinkedCoAuthors = [];
  const add = (user) => user && accounts.set(user.id, person(user));
  add(input.pull_request.author);
  for (const c of input.commits.items) {
    for (const co of c.co_authors || []) {
      if (co.user)
        add(co.user);
      else if (!policy.agent_authors.some((a) => a.commit_emails.includes(String(co.email).toLowerCase())))
        unlinkedCoAuthors.push(`${String(c.sha).slice(0, 7)} ${co.email}`);
    }
    for (const role of ['author', 'committer']) {
      const user = c[role];
      const email = String(c[`${role}_email`] || '').toLowerCase();
      const agent = policy.agent_authors.find((a) => a.commit_emails.includes(email));
      if (user)
        add(user);
      else if (agent)
        add({login: agent.login, id: agent.id, type: 'Bot'});
      else if (!(role === 'committer' && c.author && email === String(c.author_email || '').toLowerCase()))
        unattributed.push(`${String(c.sha).slice(0, 7)} ${role}`);
    }
  }
  return {accounts, unattributed, unlinkedCoAuthors};
}

// Who dismissed each review and what it was before, from the `review_dismissed` events of the timeline.
function dismissalsById(input) {
  const map = new Map();
  for (const e of (input.dismissals && input.dismissals.items) || [])
    map.set(e.review_id, e);
  return map;
}

const CHECK_FAILED = ['failure', 'cancelled', 'timed_out', 'action_required', 'stale', 'startup_failure', 'error'];

function checkResult(check, data) {
  const runs = data.runs.filter((r) => r.name === check.name && (check.app_id === null || r.app_id === check.app_id));
  // A commit status does not say which App posted it, so it cannot satisfy a check that names an App.
  const statuses = check.app_id === null ? data.statuses.filter((s) => s.context === check.name) : [];
  const results = [
    ...runs.map((r) => r.status !== 'completed' ? 'pending' : r.conclusion === 'success' ? 'success' :
      ['skipped', 'neutral'].includes(r.conclusion) ? r.conclusion : CHECK_FAILED.includes(r.conclusion) ? 'failed' : 'unknown'),
    ...statuses.map((s) => s.state === 'success' ? 'success' : s.state === 'pending' ? 'pending' :
      CHECK_FAILED.includes(s.state) ? 'failed' : 'unknown'),
  ];
  const result = ['unknown', 'failed', 'pending', 'neutral', 'skipped', 'success'].find((r) => results.includes(r)) || 'missing';
  const ok = result === 'success' || (check.optional && ['missing', 'skipped', 'neutral'].includes(result));
  return {name: check.name, app_id: check.app_id, optional: check.optional, result, ok, reports: results.length};
}

function decide(input) {
  const blocks = [];
  const waits = [];
  const block = (code, detail) => blocks.push(detail ? {code, detail: String(detail).slice(0, 300)} : {code});
  const wait = (code, detail) => waits.push(detail ? {code, detail: String(detail).slice(0, 300)} : {code});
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

  if (input.expected_head_sha && input.expected_head_sha !== pr.head_sha)
    block('head-moved', `the run was started for ${input.expected_head_sha}`);
  if (input.head_sha_after !== pr.head_sha || input.base_ref_after !== pr.base_ref)
    block('head-moved', 'the pull request changed while it was evaluated');
  if (pr.state !== 'open')
    block('not-open');
  if (pr.draft)
    block('draft');
  const baseIsDefault = pr.base_ref === input.default_branch && pr.base_repository === input.repository;
  if (!baseIsDefault)
    block('base-not-default', `base is ${pr.base_ref}`);
  const fork = pr.head_repository !== input.repository;

  for (const [name, list] of [['files', input.files], ['commits', input.commits], ['reviews', input.reviews],
    ['dismissals', input.dismissals], ['checks', input.checks]]) {
    if (!list || list.complete !== true)
      block('incomplete', `the list of ${name} is not complete`);
  }

  // Not left to the resolver: a path with a control character or a line separator can slip past a path rule.
  const unsafe = ((input.files && input.files.items) || []).flatMap((f) => [f.path, f.previous_path])
    .filter((p) => typeof p === 'string' && /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(p));
  if (unsafe.length)
    block('unsafe-path', `${unsafe.length} changed paths have control characters`);
  // Risk: the resolver's decision for the changed paths, judged by RISK.yaml of the base branch. Anything but a clean
  // answer is the top tier and never mergeable by policy.
  const r = isObject(input.risk) ? input.risk : null;
  const riskOk = !!r && r.status === 'ok' && Array.isArray(r.reasons) && r.reasons.length === 0 && !unsafe.length &&
    [0, 1, 2, 3].includes(r.tier) &&
    ['agent', 'human_or_agent', 'human'].includes(r.required_review) && typeof r.risk_note_required === 'boolean';
  if (!riskOk)
    block('risk-fallback', r && Array.isArray(r.reasons) && r.reasons.length ? r.reasons.join(', ') : 'no risk decision');
  const risk = {
    status: riskOk ? 'ok' : 'fallback',
    tier: riskOk ? r.tier : 3,
    required_review: riskOk ? r.required_review : 'human',
    risk_note_required: riskOk ? r.risk_note_required : true,
    agent_merge_allowed: riskOk && r.agent_merge_allowed === true,
    reasons: r && Array.isArray(r.reasons) ? r.reasons.map(String) : [],
    owners: r && Array.isArray(r.owners) ? r.owners.map(String) : [],
    risk_sha: input.base_sha,
  };
  if (risk.risk_note_required && riskNote(pr.body) === '')
    block('risk-note-missing');

  const {accounts: wrote, unattributed, unlinkedCoAuthors} = writers(input, policy);
  if (unattributed.length)
    block('unattributed-commits', unattributed.slice(0, 5).join(', '));

  // Who opened it. Only a configured agent can become eligible; any other bot is treated as one that cannot.
  const authorIsBot = !pr.author || pr.author.type !== 'User';
  const authorIsAgent = !!pr.author && pr.author.type === 'Bot' && policy.agent_authors.some((a) => sameAccount(pr.author, a));
  const notEligible = [];
  if (!authorIsAgent)
    notEligible.push('author-not-agent');
  if (!risk.agent_merge_allowed)
    notEligible.push('tier-forbids-agent-merge');
  if (input.kill_switch !== true)
    notEligible.push('kill-switch-off');
  if (fork)
    notEligible.push('fork');
  if (!baseIsDefault)
    notEligible.push('base-not-default');
  const mayBeEligible = notEligible.length === 0;
  const needsHuman = risk.required_review === 'human' ||
    (authorIsBot && !mayBeEligible && policy.agent_prs_without_human === 'eligible_only');

  // Only a human with write access who did not write the pull request may lift a request for changes by dismissing
  // it. Anyone else's dismissal, an agent's above all, leaves it blocking; so does a dismissal the timeline does not
  // explain. A dismissed approval counts for nothing, whoever dismissed it.
  const dismissals = dismissalsById(input);
  const mayDismiss = (actor) => !!actor && actor.type === 'User' && WRITE.includes(input.permissions[actor.login]) &&
    !wrote.has(actor.id);
  const limit = policy.agent_approval;
  const lines = pr.additions + pr.deletions;
  const tooLarge = !(Number.isInteger(pr.changed_files) && pr.changed_files <= limit.max_changed_files &&
    Number.isInteger(lines) && lines <= limit.max_changed_lines);
  const reviews = latestReviews(input.reviews.items).map((review) => {
    const user = review.user;
    const human = user.type === 'User' && WRITE.includes(input.permissions[user.login]);
    const kind = human ? 'human' : isApp(user, policy.reviewer_app) ? 'reviewer_app' : 'other';
    const out = {reviewer: person(user), state: review.state, commit_id: review.commit_id, kind, counted: false,
      objects: false, why: ''};
    const dismissal = review.state === 'DISMISSED' ? dismissals.get(review.id) : undefined;
    if (dismissal)
      out.dismissed_by = person(dismissal.actor);
    // What the review said before it was dismissed: unknown reads as a request for changes.
    const state = review.state !== 'DISMISSED' ? review.state :
      dismissal && ['approved', 'commented'].includes(String(dismissal.state).toLowerCase()) ? 'DISMISSED' :
        dismissal && mayDismiss(dismissal.actor) ? 'DISMISSED' : 'CHANGES_REQUESTED';
    if (state === 'DISMISSED')
      out.why = dismissal ? `dismissed by ${dismissal.actor ? dismissal.actor.login : 'nobody known'}` : 'dismissed';
    else if (wrote.has(user.id))
      out.why = 'wrote the pull request';
    else if (kind === 'other')
      out.why = user.type === 'User' ? 'no write access' : 'not the reviewer App';
    else if (state === 'CHANGES_REQUESTED') {
      out.counted = true;
      out.objects = true;
      out.why = review.state === 'DISMISSED' ? `requests changes: dismissed by ${dismissal && dismissal.actor ?
        dismissal.actor.login : 'nobody known'}, who may not lift it` : 'requests changes';
    }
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
  const approvals = reviews.filter((v) => v.counted && v.state === 'APPROVED');
  if (objections.length)
    block('changes-requested', objections.map((v) => v.reviewer.login).join(', '));
  if (!approvals.length)
    wait('approval-missing', needsHuman ? 'a human with write access' : 'a human with write access or the reviewer App');

  const checks = policy.checks.map((c) => checkResult(c, input.checks || {runs: [], statuses: []}));
  for (const c of checks) {
    if (c.ok)
      continue;
    if (['pending', 'missing'].includes(c.result))
      wait('check-pending', `${c.name}: ${c.result}`);
    else
      block('check-not-successful', `${c.name}: ${c.result}`);
  }

  const mergeable = blocks.length === 0 && waits.length === 0;
  // Reported, never blocking: a trailer address no account owns.
  const notes = unlinkedCoAuthors.length ? [`co-authors without an account: ${unlinkedCoAuthors.slice(0, 5).join(', ')}`] : [];
  const state = blocks.length ? 'failure' : waits.length ? 'pending' : 'success';
  const reasons = [...blocks.map((b) => ({...b, blocks: true})), ...waits.map((w) => ({...w, blocks: false}))];
  const text = (list) => list.map((x) => x.detail ? `${x.code} (${x.detail})` : x.code).join('; ');
  const tier = `tier ${risk.tier}`;
  const verdict = mergeable ? `${tier}: approved by ${approvals.map((v) => v.reviewer.login).join(', ')}` : `${tier}: ${text(reasons)}`;
  const eligible = mergeable && mayBeEligible;
  const agentReasons = [...notEligible, ...(mergeable ? [] : ['not-mergeable-by-policy'])];
  const cut = (s) => s.length > 140 ? s.slice(0, 137) + '...' : s;

  return {
    schema: SCHEMA,
    mode,
    repository: input.repository,
    pull_request: {
      number: pr.number, author: person(pr.author), author_is_agent: authorIsAgent, base_ref: pr.base_ref,
      base_sha: input.base_sha, head_sha: pr.head_sha, draft: pr.draft === true, fork,
    },
    risk,
    required_review: needsHuman ? 'human' : risk.required_review,
    reviews,
    checks,
    mergeable_by_policy: mergeable,
    agent_merge_eligible: eligible,
    state,
    reasons,
    notes,
    agent_merge_reasons: eligible ? [] : agentReasons,
    // What gate.js posts. In report mode nothing can be mistaken for a pass and nothing can block: another context, always green.
    statuses: [
      mode === 'enforce' ? {context: 'merge-policy', state, description: cut(verdict)} :
        {context: 'merge-policy (report)', state: 'success',
          description: cut(`report only: would ${mergeable ? 'pass' : state === 'pending' ? 'wait' : 'block'}: ${verdict}`)},
      ...(authorIsBot ? [mode === 'enforce' ?
        {context: 'merge-policy/agent-merge', state: eligible ? 'success' : 'failure',
          description: cut(eligible ? 'the agent may merge' : `not eligible: ${agentReasons.join(', ')}`)} :
        {context: 'merge-policy/agent-merge (report)', state: 'success',
          description: cut(`report only: ${eligible ? 'the agent could merge' : `not eligible: ${agentReasons.join(', ')}`}`)}] : []),
    ],
  };
}

module.exports = {SCHEMA, DEFAULT_POLICY, parsePolicy, riskNote, latestReviews, decide, sameAccount, isApp};
