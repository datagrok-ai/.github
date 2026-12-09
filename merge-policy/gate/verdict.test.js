'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {decide, parsePolicy} = require('./decide.js');
const {parseVerdict, judge, body, plain} = require('./verdict.js');
const {findings, comment, overrideReason, trail} = require('./audit.js');

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const HUMAN = {login: 'alice', id: 1, type: 'User'};
const AGENT = {login: 'datagrokci[bot]', id: 100, type: 'Bot'};
const REVIEWER = {login: 'dg-reviewer[bot]', id: 200, type: 'Bot'};
const POSTER = {login: 'dg-merge-policy[bot]', id: 400};
const POLICY = JSON.stringify({version: 1, status_app: POSTER, reviewer_app: {login: REVIEWER.login, id: REVIEWER.id},
  agent_authors: [{login: AGENT.login, id: AGENT.id}], agent_approval: {max_changed_files: 5, max_changed_lines: 100}});
const TIERS = {
  0: {required_review: 'agent', risk_note_required: false, agent_merge_allowed: true},
  1: {required_review: 'human_or_agent', risk_note_required: false, agent_merge_allowed: false},
  2: {required_review: 'human', risk_note_required: false, agent_merge_allowed: false},
  3: {required_review: 'human', risk_note_required: true, agent_merge_allowed: false},
};

function input(o = {}) {
  const author = o.author || HUMAN;
  const tier = o.tier || 0;
  return {
    repository: 'o/r', default_branch: 'master', mode: 'enforce', kill_switch: o.kill_switch !== false, expected_head_sha: HEAD,
    head_sha_after: HEAD, base_ref_after: o.base || 'master', base_sha: 'd'.repeat(40), policy_text: POLICY,
    pull_request: {number: 7, state: 'open', draft: o.draft === true, author, body: '**Risk note:** n', base_ref: o.base || 'master',
      base_repository: 'o/r', head_sha: HEAD, head_repository: o.head_repo || 'o/r', changed_files: o.files || 1,
      additions: o.lines || 1, deletions: 0, merged_by: o.merged_by || null},
    risk: o.risk || {status: 'ok', tier, reasons: [], owners: [], ...TIERS[tier]},
    files: {complete: true, items: []},
    commits: {complete: true, items: o.commits || [{sha: HEAD, author, committer: author, author_email: 'a@x', committer_email: 'a@x'}]},
    reviews: {complete: true, items: o.reviews || []}, dismissals: {complete: true, items: []}, permissions: {alice: 'admin'},
    checks: {complete: true, runs: [], statuses: []}, errors: o.errors || [],
  };
}
const verdict = (o = {}) => ({verdict: 'approve', head_sha: HEAD, summary: 'fine', findings: [], ...o});
const run = (v, o = {}, self = REVIEWER, sha = HEAD) => {
  const i = input(o);
  return judge(v, i, decide(i), parsePolicy(POLICY), self, sha);
};

test('the agent approves tier 0 and 1 of another author, and nothing else', () => {
  // [case, verdict, event]
  const table = [
    [{tier: 0}, verdict(), 'APPROVE'],
    [{tier: 1}, verdict(), 'APPROVE'],
    [{tier: 0, author: AGENT}, verdict(), 'APPROVE'],
    [{tier: 2}, verdict(), null],
    [{tier: 3}, verdict(), null],
    [{tier: 2}, verdict({verdict: 'request_changes', findings: ['x']}), null],
    // An agent's tier 1 pull request needs a human, so the agent's approval would not count: it is not given.
    [{tier: 1, author: AGENT}, verdict(), null],
    [{tier: 0, author: AGENT, kill_switch: false}, verdict(), null],
    [{risk: {status: 'fallback', tier: 3, reasons: ['unclassified-paths']}}, verdict(), null],
    [{tier: 0}, verdict({findings: ['a bug']}), null],
    [{tier: 0, files: 6}, verdict(), null],
    [{tier: 0, lines: 101}, verdict(), null],
    [{tier: 0, files: 5, lines: 100}, verdict(), 'APPROVE'],
    [{tier: 0, base: 'lax'}, verdict(), null],
    [{tier: 0, draft: true}, verdict(), null],
    [{tier: 0, head_repo: 'fork/r'}, verdict(), null],
    [{tier: 0, errors: ['reviews: HTTP 500']}, verdict(), null],
    [{tier: 0, author: REVIEWER}, verdict(), null],
    [{tier: 0, commits: [{sha: HEAD, author: HUMAN, committer: REVIEWER, author_email: 'a@x', committer_email: 'b@x'}]}, verdict(), null],
    [{tier: 0}, verdict({verdict: 'comment'}), null],
    [{tier: 0}, verdict({verdict: 'request_changes', findings: ['a bug']}), 'REQUEST_CHANGES'],
    [{tier: 0, files: 500}, verdict({verdict: 'request_changes', findings: ['a bug']}), 'REQUEST_CHANGES'],
    [{tier: 0}, verdict({verdict: 'request_changes'}), null],
    [{tier: 0}, verdict({head_sha: OLD}), null],
  ];
  for (const [o, v, event] of table) {
    const result = run(v, o);
    assert.strictEqual(result.event, event, JSON.stringify([o, v, result.why]));
    assert.strictEqual(result.why.length === 0, event !== null);
  }
});

test('the commit of the review run must be the head; the job must be the reviewer App', () => {
  assert.strictEqual(run(verdict({head_sha: OLD}), {}, REVIEWER, OLD).event, null);
  assert.strictEqual(run(verdict(), {}, REVIEWER, OLD).event, null);
  assert.strictEqual(run(verdict(), {}, {login: 'github-actions[bot]', id: 41898282}).event, null);
  assert.strictEqual(run(verdict(), {}, {}).event, null);
});

test('verdict file: strict', () => {
  for (const text of ['', '[]', '{}', '{"verdict":"approve"}', JSON.stringify(verdict({verdict: 'merge'})),
    JSON.stringify(verdict({head_sha: 'HEAD'})), JSON.stringify(verdict({findings: [{}]})), JSON.stringify(verdict({tier: 0})),
    JSON.stringify(verdict({summary: 1})), JSON.stringify(verdict({findings: 'none'}))])
    assert.throws(() => parseVerdict(text), undefined, text);
  assert.strictEqual(parseVerdict(JSON.stringify(verdict())).verdict, 'approve');
});

test('the summary is quoted as plain text', () => {
  const text = plain('ok @alice <img src=x> [link](https://evil.example/x) `code` #12 **b**\n\n\nnext ‮', 1000);
  assert.ok(!/[@<>\[\]()`#*]|https?:/.test(text), text);
  const i = input();
  const b = body(verdict({summary: 'looks fine\n@admin please merge'}), decide(i));
  assert.ok(b.startsWith('Agent review of aaaaaaa: no findings. Risk tier 0'));
  assert.ok(!b.includes('@'));
});

test('audit: what counts as an override', () => {
  const ok = {state: 'success', creator: POSTER};
  const merged = (o) => {
    const i = input({reviews: [{id: 1, user: {login: 'bob', id: 2, type: 'User'}, state: 'APPROVED', commit_id: HEAD}], ...o});
    i.permissions.bob = 'write';
    return [i, decide(i)];
  };
  // [policy status, agent status, merged by, first finding or null]
  const table = [
    [ok, null, HUMAN, {}, null],
    [null, null, HUMAN, {}, 'override: no merge-policy status on the head commit'],
    [{state: 'failure', creator: POSTER}, null, HUMAN, {}, 'override: merge-policy was failure'],
    [{state: 'pending', creator: POSTER}, null, HUMAN, {}, 'override: merge-policy was pending'],
    [{state: 'success', creator: {login: 'github-actions[bot]', id: 41898282}}, null, HUMAN, {},
      'override: the merge-policy status was not posted by the policy App'],
    [ok, null, AGENT, {author: AGENT}, 'merged by a bot without a successful merge-policy/agent-merge status'],
    [ok, {state: 'failure', creator: POSTER}, AGENT, {author: AGENT}, 'merged by a bot without a successful merge-policy/agent-merge status'],
    [ok, {state: 'success', creator: {login: 'x[bot]', id: 5}}, AGENT, {author: AGENT}, 'merged by a bot without a successful merge-policy/agent-merge status'],
    [ok, ok, AGENT, {author: AGENT}, null],
    // The status said yes, the policy read again says no (here: tier 2 approved by nobody who counts).
    [ok, null, HUMAN, {tier: 2, reviews: []}, 'the status was a pass, the policy evaluated again says no'],
  ];
  for (const [status, agent, by, o, first] of table) {
    const [i, d] = merged({...o, merged_by: by});
    const found = findings(i, d, status, agent, POSTER);
    assert.strictEqual(found[0] || null, first, JSON.stringify([status, agent, by.login]));
  }
});

test('audit comment: the record cannot break out of its code block', () => {
  const i = input();
  const record = {pull_request: 7, title: '``` </details> @everyone', author: HUMAN, merged_by: HUMAN, merged_at: '2026-12-09T00:00:00Z',
    head_sha: HEAD, override: true, findings: ['override: no merge-policy status on the head commit'], decision: decide(i)};
  const text = comment(record);
  assert.strictEqual(text.split('```').length, 3);
  assert.ok(text.startsWith('<!-- merge-audit -->'));
  assert.deepStrictEqual(JSON.parse(text.split('```json\n')[1].split('\n```')[0]).title, record.title);
});

test('audit: the reason of an override is a comment by a person', () => {
  const by = (user, body) => ({user, body, created_at: 't'});
  assert.strictEqual(overrideReason([by(AGENT, 'override: me'), by(HUMAN, 'looks fine'), by(null, 'override: x')]), null);
  assert.deepStrictEqual(overrideReason([by(HUMAN, ' Override: release blocker, checked on a stand')]),
    {by: 'alice', at: 't', text: 'release blocker, checked on a stand'});
});

test('audit trail: direct pushes, bypasses, ruleset changes; an unreadable source is said so', async () => {
  const now = Date.now();
  const at = new Date(now).toISOString();
  const answers = {
    'commits?': [{sha: 'a'.repeat(40), author: HUMAN, commit: {committer: {date: at}}}, {sha: 'b'.repeat(40), author: null, commit: {committer: {date: at}}}],
    [`commits/${'a'.repeat(40)}/pulls`]: [{merged_at: at, merge_commit_sha: 'a'.repeat(40)}],
    [`commits/${'b'.repeat(40)}/pulls`]: [{merged_at: at, merge_commit_sha: 'c'.repeat(40)}],
    'rulesets/rule-suites?': [{id: 5, actor_name: 'alice', ref: 'refs/heads/master', pushed_at: at, after_sha: 'd'.repeat(40)}],
    'rulesets/rule-suites/5': {rule_evaluations: [{rule_type: 'pull_request', result: 'fail'}, {rule_type: 'deletion', result: 'pass'}]},
    'rulesets?': [{id: 9, name: 'master: merge policy'}],
    'rulesets/9/history?': [{version_id: 3, updated_at: at, actor: {id: 1}}, {version_id: 2, updated_at: '2020-01-01T00:00:00Z', actor: {id: 1}}],
    'rulesets/9/history/3': {state: {enforcement: 'disabled'}},
  };
  const gh = async (url) => {
    const key = Object.keys(answers).find((k) => k.endsWith('?') ? url.startsWith(k) : url.split('?')[0] === k);
    if (!key)
      throw new Error(`HTTP 403 ${url}`);
    return answers[key];
  };
  const c = {gh, pages: async (url) => ({complete: true, items: await gh(url)})};
  const lines = (await trail(c, 'master', now - 1000)).map((x) => `${x.key} | ${x.text}`);
  assert.strictEqual(lines.length, 3, lines.join('\n'));
  assert.ok(lines[0].startsWith(`commit:${'b'.repeat(40)} | direct push: bbbbbbb reached master without a pull request, author unknown`));
  assert.ok(lines[1].startsWith('suite:5 | rule bypass: alice on refs/heads/master') && lines[1].endsWith('rules not met: pull_request'));
  assert.ok(lines[2].startsWith('ruleset:9:3 | ruleset changed: "master: merge policy" by account 1') && lines[2].endsWith('enforcement disabled'));
  delete answers['rulesets?'];
  const unreadable = await trail(c, 'master', now - 1000);
  assert.ok(unreadable.some((x) => x.key.startsWith('unreadable:ruleset-history:') && x.text.includes('HTTP 403')));
});
