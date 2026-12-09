'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {decide, parsePolicy, riskNote, latestReviews} = require('./decide.js');

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const HUMAN = {login: 'alice', id: 1, type: 'User'};
const HUMAN2 = {login: 'bob', id: 2, type: 'User'};
const READER = {login: 'carol', id: 3, type: 'User'};
const AGENT = {login: 'datagrokci[bot]', id: 100, type: 'Bot'};
const REVIEWER = {login: 'dg-reviewer[bot]', id: 200, type: 'Bot'};
const OTHER_BOT = {login: 'github-actions[bot]', id: 300, type: 'Bot'};
const POLICY = {
  version: 1,
  status_app: {login: 'dg-merge-policy[bot]', id: 400},
  reviewer_app: {login: REVIEWER.login, id: REVIEWER.id},
  agent_authors: [{login: AGENT.login, id: AGENT.id, commit_emails: ['autofix@noreply.example']}],
};
const TIERS = {
  0: {required_review: 'agent', risk_note_required: false, agent_merge_allowed: true},
  1: {required_review: 'human_or_agent', risk_note_required: false, agent_merge_allowed: false},
  2: {required_review: 'human', risk_note_required: false, agent_merge_allowed: false},
  3: {required_review: 'human', risk_note_required: true, agent_merge_allowed: false},
};
const NOTE = '**Risk note:** rotates the signing key; checked on a stand';

let reviewId = 0;
const review = (user, state = 'APPROVED', commit = HEAD) => ({id: ++reviewId, user, state, commit_id: commit});
const commit = (author, committer = author) => ({sha: 'c'.repeat(40), author, committer, author_email: 'a@x', committer_email: 'a@x'});

// A pull request that passes unless the case changes something.
function input(o = {}) {
  const tier = o.tier === undefined ? 0 : o.tier;
  const author = o.author || HUMAN;
  return {
    repository: 'o/r', default_branch: 'master', mode: o.mode || 'enforce', kill_switch: o.kill_switch !== false,
    expected_head_sha: o.expected === undefined ? HEAD : o.expected, head_sha_after: o.after || HEAD,
    base_ref_after: o.base_after || o.base || 'master', base_sha: 'd'.repeat(40),
    policy_text: o.policy_text !== undefined ? o.policy_text : JSON.stringify({...POLICY, ...(o.policy || {})}),
    pull_request: {number: 7, state: o.state || 'open', draft: o.draft === true, author, body: o.body === undefined ? NOTE : o.body,
      base_ref: o.base || 'master', base_repository: 'o/r', head_sha: HEAD, head_repository: o.head_repo || 'o/r',
      changed_files: 2, additions: 10, deletions: 3, ...(o.size || {})},
    risk: o.risk !== undefined ? o.risk : {status: 'ok', tier, reasons: [], owners: ['@alice'], ...TIERS[tier]},
    files: {complete: o.files_complete !== false, items: o.files || []},
    commits: {complete: o.commits_complete !== false, items: o.commits || [commit(author)]},
    reviews: {complete: o.reviews_complete !== false, items: o.reviews || []},
    dismissals: {complete: o.dismissals_complete !== false, items: o.dismissals || []},
    permissions: {alice: 'admin', bob: 'write', carol: 'read', ...(o.permissions || {})},
    checks: {complete: o.checks_complete !== false, runs: o.runs || [], statuses: o.statuses || []},
    errors: o.errors || [],
  };
}
const codes = (d) => d.reasons.map((r) => r.code);

test('every tier, author and reviewer', () => {
  // [tier, author, reviewer, mergeable, agent may merge]
  const table = [
    [0, HUMAN, HUMAN2, true, false], [0, HUMAN, REVIEWER, true, false], [0, HUMAN, OTHER_BOT, false, false],
    [0, AGENT, HUMAN, true, true], [0, AGENT, REVIEWER, true, true], [0, AGENT, OTHER_BOT, false, false],
    [1, HUMAN, HUMAN2, true, false], [1, HUMAN, REVIEWER, true, false], [1, HUMAN, OTHER_BOT, false, false],
    [1, AGENT, HUMAN, true, false], [1, AGENT, REVIEWER, false, false], [1, AGENT, OTHER_BOT, false, false],
    [2, HUMAN, HUMAN2, true, false], [2, HUMAN, REVIEWER, false, false], [2, HUMAN, OTHER_BOT, false, false],
    [2, AGENT, HUMAN, true, false], [2, AGENT, REVIEWER, false, false], [2, AGENT, OTHER_BOT, false, false],
    [3, HUMAN, HUMAN2, true, false], [3, HUMAN, REVIEWER, false, false], [3, HUMAN, OTHER_BOT, false, false],
    [3, AGENT, HUMAN, true, false], [3, AGENT, REVIEWER, false, false], [3, AGENT, OTHER_BOT, false, false],
    // A bot that is not a configured agent never merges without a human.
    [0, OTHER_BOT, REVIEWER, false, false], [0, OTHER_BOT, HUMAN, true, false],
    // A reader is not a reviewer.
    [0, HUMAN, READER, false, false], [1, AGENT, READER, false, false],
  ];
  for (const [tier, author, reviewer, mergeable, eligible] of table) {
    const d = decide(input({tier, author, reviews: [review(reviewer)]}));
    const at = `tier ${tier}, ${author.login} reviewed by ${reviewer.login}`;
    assert.strictEqual(d.mergeable_by_policy, mergeable, at);
    assert.strictEqual(d.agent_merge_eligible, eligible, at);
    assert.strictEqual(d.state, mergeable ? 'success' : 'pending', at);
    assert.strictEqual(d.statuses[0].context, 'merge-policy');
    assert.strictEqual(d.statuses[0].state, d.state);
  }
});

test('by_tier lets the reviewer App approve a tier 1 pull request of an agent; the agent still may not merge', () => {
  const d = decide(input({tier: 1, author: AGENT, reviews: [review(REVIEWER)], policy: {agent_prs_without_human: 'by_tier'}}));
  assert.strictEqual(d.mergeable_by_policy, true);
  assert.strictEqual(d.agent_merge_eligible, false);
  assert.deepStrictEqual(d.agent_merge_reasons, ['tier-forbids-agent-merge']);
});

test('no review waits', () => {
  const d = decide(input());
  assert.strictEqual(d.state, 'pending');
  assert.deepStrictEqual(codes(d), ['approval-missing']);
});

test('the author, a commit author and a committer do not approve', () => {
  assert.strictEqual(decide(input({author: HUMAN, reviews: [review(HUMAN)]})).mergeable_by_policy, false);
  let d = decide(input({author: HUMAN, commits: [commit(HUMAN), commit(HUMAN2)], reviews: [review(HUMAN2)]}));
  assert.strictEqual(d.mergeable_by_policy, false);
  assert.strictEqual(d.reviews[0].why, 'wrote the pull request');
  d = decide(input({author: HUMAN, commits: [commit(HUMAN, HUMAN2)], reviews: [review(HUMAN2)]}));
  assert.strictEqual(d.mergeable_by_policy, false);
});

test('the same App does not write and review', () => {
  // The reviewer App opened it, or committed to it.
  assert.strictEqual(decide(input({author: REVIEWER, reviews: [review(REVIEWER)]})).mergeable_by_policy, false);
  assert.strictEqual(decide(input({author: HUMAN, commits: [commit(HUMAN), commit(REVIEWER)], reviews: [review(REVIEWER)]}))
    .mergeable_by_policy, false);
  // The agent approves its own pull request.
  assert.strictEqual(decide(input({author: AGENT, reviews: [review(AGENT)]})).mergeable_by_policy, false);
  // One identity configured as both is refused.
  const d = decide(input({author: AGENT, reviews: [review(AGENT)], policy: {reviewer_app: {login: AGENT.login, id: AGENT.id}}}));
  assert.ok(codes(d).includes('policy-invalid'));
  assert.strictEqual(d.state, 'failure');
});

test('a commit written under the agent address counts as the agent, an unknown one blocks', () => {
  const byMail = {sha: 'e'.repeat(40), author: null, committer: null, author_email: 'AutoFix@noreply.example', committer_email: 'autofix@noreply.example'};
  let d = decide(input({author: HUMAN, commits: [byMail], reviews: [review(AGENT)], policy: {reviewer_app: null}}));
  assert.ok(!codes(d).includes('unattributed-commits'));
  d = decide(input({author: AGENT, commits: [byMail], reviews: [review(REVIEWER)]}));
  assert.strictEqual(d.agent_merge_eligible, true);
  d = decide(input({commits: [{...byMail, author_email: 'who@x', committer_email: 'who@x'}], reviews: [review(HUMAN2)]}));
  assert.ok(codes(d).includes('unattributed-commits'));
  assert.strictEqual(d.state, 'failure');
  // A committer GitHub cannot name is the author when the addresses agree.
  d = decide(input({commits: [{sha: 'e'.repeat(40), author: HUMAN, committer: null, author_email: 'a@x', committer_email: 'a@x'}],
    reviews: [review(HUMAN2)]}));
  assert.strictEqual(d.mergeable_by_policy, true);
});

test('an approval of an older commit does not count', () => {
  const d = decide(input({reviews: [review(HUMAN2, 'APPROVED', OLD)]}));
  assert.strictEqual(d.mergeable_by_policy, false);
  assert.strictEqual(d.reviews[0].why, 'approved an older commit');
  assert.strictEqual(d.state, 'pending');
});

test('approval, push, approval again', () => {
  assert.strictEqual(decide(input({reviews: [review(HUMAN2, 'APPROVED', OLD), review(HUMAN2, 'APPROVED', HEAD)]})).mergeable_by_policy, true);
});

test('changes requested blocks, also from an older commit, until that reviewer approves or is dismissed', () => {
  let d = decide(input({reviews: [review(HUMAN2), review({login: 'dave', id: 4, type: 'User'}, 'CHANGES_REQUESTED')], permissions: {dave: 'write'}}));
  assert.strictEqual(d.state, 'failure');
  assert.ok(codes(d).includes('changes-requested'));
  d = decide(input({reviews: [review(HUMAN2), review(REVIEWER, 'CHANGES_REQUESTED', OLD)]}));
  assert.strictEqual(d.state, 'failure');
  d = decide(input({reviews: [review(HUMAN2, 'CHANGES_REQUESTED'), review(HUMAN2, 'APPROVED')]}));
  assert.strictEqual(d.mergeable_by_policy, true);
  // From someone who is not a reviewer it changes nothing.
  d = decide(input({reviews: [review(HUMAN2), review(READER, 'CHANGES_REQUESTED'), review(OTHER_BOT, 'CHANGES_REQUESTED')]}));
  assert.strictEqual(d.mergeable_by_policy, true);
});

test('a dismissed approval does not count, whoever dismissed it; a later comment does not hide an approval', () => {
  for (const actor of [AGENT, HUMAN]) {
    const dismissed = review(HUMAN2, 'DISMISSED');
    const d = decide(input({author: AGENT, reviews: [review(REVIEWER, 'APPROVED', OLD), dismissed],
      dismissals: [{review_id: dismissed.id, state: 'approved', actor}]}));
    assert.strictEqual(d.mergeable_by_policy, false, actor.login);
    assert.strictEqual(d.state, 'pending', actor.login);
    assert.ok(d.reviews.find((v) => v.reviewer.id === HUMAN2.id).why.startsWith('dismissed by'), actor.login);
  }
  let d;
  d = decide(input({reviews: [review(HUMAN2), review(HUMAN2, 'COMMENTED')]}));
  assert.strictEqual(d.mergeable_by_policy, true);
  assert.strictEqual(latestReviews([review(HUMAN2, 'PENDING'), {id: 1e9, user: null, state: 'APPROVED'}]).length, 0);
});

test('fallback, a missing or malformed risk decision is tier 3 and blocks', () => {
  const fallback = {status: 'fallback', tier: 3, reasons: ['unclassified-paths'], required_review: 'human', risk_note_required: true, agent_merge_allowed: false};
  for (const risk of [fallback, null, {status: 'ok'}, {status: 'ok', tier: 0, required_review: 'nobody', risk_note_required: false},
    {...TIERS[0], status: 'ok', tier: 7}]) {
    const d = decide(input({risk, author: AGENT, reviews: [review(HUMAN)]}));
    assert.strictEqual(d.state, 'failure');
    assert.ok(codes(d).includes('risk-fallback'));
    assert.strictEqual(d.risk.tier, 3);
    assert.strictEqual(d.agent_merge_eligible, false);
  }
});

test('tier 3 needs a risk note', () => {
  for (const body of ['', '**Risk note:** <!-- tier 3 only -->', '**Risk note:**   ', 'Risk note: plain text is not the field', null]) {
    const d = decide(input({tier: 3, body, reviews: [review(HUMAN2)]}));
    assert.deepStrictEqual(codes(d), ['risk-note-missing'], String(body));
    assert.strictEqual(d.state, 'failure');
  }
  assert.strictEqual(decide(input({tier: 3, reviews: [review(HUMAN2)]})).mergeable_by_policy, true);
  assert.strictEqual(decide(input({tier: 2, body: '', reviews: [review(HUMAN2)]})).mergeable_by_policy, true);
  assert.strictEqual(riskNote('x\r\n**Risk note:** a <!-- c --> b\r\n'), 'a  b');
});

test('the base must be the default branch of this repository', () => {
  const d = decide(input({base: 'lax', author: AGENT, reviews: [review(REVIEWER)]}));
  assert.strictEqual(d.state, 'failure');
  assert.ok(codes(d).includes('base-not-default'));
  assert.strictEqual(d.agent_merge_eligible, false);
  assert.ok(d.agent_merge_reasons.includes('base-not-default'));
});

test('kill switch off: an agent pull request needs a human and the agent never merges', () => {
  let d = decide(input({author: AGENT, kill_switch: false, reviews: [review(REVIEWER)]}));
  assert.strictEqual(d.mergeable_by_policy, false);
  assert.strictEqual(d.agent_merge_eligible, false);
  d = decide(input({author: AGENT, kill_switch: false, reviews: [review(HUMAN)]}));
  assert.strictEqual(d.mergeable_by_policy, true);
  assert.strictEqual(d.agent_merge_eligible, false);
  assert.deepStrictEqual(d.agent_merge_reasons, ['kill-switch-off']);
  assert.deepStrictEqual(d.statuses.map((s) => `${s.context}=${s.state}`), ['merge-policy=success', 'merge-policy/agent-merge=failure']);
});

test('a fork is never eligible; a draft and a closed pull request are not mergeable', () => {
  assert.strictEqual(decide(input({author: AGENT, head_repo: 'x/r', reviews: [review(HUMAN)]})).agent_merge_eligible, false);
  assert.deepStrictEqual(codes(decide(input({draft: true, reviews: [review(HUMAN2)]}))), ['draft']);
  assert.deepStrictEqual(codes(decide(input({state: 'closed', reviews: [review(HUMAN2)]}))), ['not-open']);
});

test('required checks', () => {
  const policy = {checks: [{name: 'build'}, {name: 'docs', optional: true}, {name: 'pinned', app_id: 15368, optional: true}]};
  const run = (name, conclusion, status = 'completed', app_id = 15368) => ({name, status, conclusion, app_id});
  // [runs, statuses, state, result of build]
  const table = [
    [[run('build', 'success')], [], 'success', 'success'],
    [[], [], 'pending', 'missing'],
    [[run('build', null, 'in_progress')], [], 'pending', 'pending'],
    [[run('build', null, 'queued')], [], 'pending', 'pending'],
    [[run('build', 'failure')], [], 'failure', 'failed'],
    [[run('build', 'cancelled')], [], 'failure', 'failed'],
    [[run('build', 'timed_out')], [], 'failure', 'failed'],
    [[run('build', 'action_required')], [], 'failure', 'failed'],
    [[run('build', 'neutral')], [], 'failure', 'neutral'],
    [[run('build', 'skipped')], [], 'failure', 'skipped'],
    [[run('build', 'something-new')], [], 'failure', 'unknown'],
    [[run('build', 'success'), run('build', 'failure')], [], 'failure', 'failed'],
    [[], [{context: 'build', state: 'success'}], 'success', 'success'],
    [[], [{context: 'build', state: 'pending'}], 'pending', 'pending'],
    [[], [{context: 'build', state: 'error'}], 'failure', 'failed'],
    [[run('build', 'success')], [{context: 'build', state: 'failure'}], 'failure', 'failed'],
    // Optional: absent or skipped passes, failed or running does not.
    [[run('build', 'success'), run('docs', 'skipped')], [], 'success', 'success'],
    [[run('build', 'success'), run('docs', 'failure')], [], 'failure', 'success'],
    [[run('build', 'success'), run('docs', null, 'in_progress')], [], 'pending', 'success'],
    // A check that names an App ignores runs of other Apps and all statuses.
    [[run('build', 'success'), run('pinned', 'failure', 'completed', 999)], [{context: 'pinned', state: 'failure'}], 'success', 'success'],
    [[run('build', 'success'), run('pinned', 'failure')], [], 'failure', 'success'],
  ];
  for (const [runs, statuses, state, build] of table) {
    const d = decide(input({policy, runs, statuses, reviews: [review(HUMAN2)]}));
    const at = JSON.stringify([runs, statuses]);
    assert.strictEqual(d.state, state, at);
    assert.strictEqual(d.checks[0].result, build, at);
    assert.strictEqual(d.mergeable_by_policy, state === 'success', at);
  }
  assert.strictEqual(decide(input({reviews: [review(HUMAN2)]})).checks.length, 0);
});

test('incomplete lists, errors and a moved head block', () => {
  for (const o of [{files_complete: false}, {commits_complete: false}, {reviews_complete: false}, {checks_complete: false},
    {errors: ['reviews: HTTP 502']}, {expected: OLD}, {after: OLD}, {base_after: 'other'}]) {
    const d = decide(input({...o, author: AGENT, reviews: [review(REVIEWER)]}));
    assert.strictEqual(d.state, 'failure', JSON.stringify(o));
    assert.strictEqual(d.mergeable_by_policy, false);
    assert.strictEqual(d.agent_merge_eligible, false);
  }
  assert.ok(codes(decide(input({expected: OLD}))).includes('head-moved'));
  assert.strictEqual(decide(input({expected: null, reviews: [review(HUMAN2)]})).mergeable_by_policy, true);
});

test('policy file: defaults, strictness', () => {
  // Without a file there is no reviewer App and no agent: humans only.
  let d = decide(input({policy_text: null, author: AGENT, reviews: [review(REVIEWER)]}));
  assert.strictEqual(d.mergeable_by_policy, false);
  d = decide(input({policy_text: null, reviews: [review(HUMAN2)]}));
  assert.strictEqual(d.mergeable_by_policy, true);
  for (const text of ['{', '[]', '{"version": 2}', '{"version": 1, "reviewer": {}}', '{"version": 1, "reviewer_app": {"login": "x"}}',
    '{"version": 1, "checks": [{"name": "merge-policy"}]}', '{"version": 1, "checks": [{"name": "a"}, {"name": "a"}]}',
    '{"version": 1, "checks": [{"name": "a", "optional": "yes"}]}', '{"version": 1, "agent_prs_without_human": "always"}',
    '{"version": 1, "agent_approval": {"max_changed_files": -1, "max_changed_lines": 1}}', '{"version": 1, "audit_issue": "1"}',
    '{"version": 1, "agent_authors": [{"login": "a", "id": 1, "commit_emails": ["x"]}]}']) {
    assert.throws(() => parsePolicy(text), undefined, text);
    d = decide(input({policy_text: text, reviews: [review(HUMAN2)]}));
    assert.strictEqual(d.state, 'failure', text);
  }
  // The login and the id must both agree.
  d = decide(input({tier: 1, reviews: [review({...REVIEWER, id: 201})]}));
  assert.strictEqual(d.mergeable_by_policy, false);
  d = decide(input({tier: 1, reviews: [review({...REVIEWER, login: 'dg-reviewer2[bot]'})]}));
  assert.strictEqual(d.mergeable_by_policy, false);
  // A user cannot pass for the App.
  d = decide(input({tier: 1, reviews: [review({...REVIEWER, type: 'User'})]}));
  assert.strictEqual(d.mergeable_by_policy, false);
});

test('report mode never blocks and never looks like a pass', () => {
  for (const o of [{reviews: [review(HUMAN2)]}, {}, {tier: 3, body: ''}, {author: AGENT, reviews: [review(REVIEWER)]}]) {
    const d = decide(input({...o, mode: 'report'}));
    for (const s of d.statuses) {
      assert.ok(s.context.endsWith('(report)'));
      assert.strictEqual(s.state, 'success');
      assert.ok(s.description.startsWith('report only: '));
      assert.ok(s.description.length <= 140);
    }
  }
  assert.strictEqual(decide(input({mode: 'anything'})).mode, 'report');
});

test('same input, same decision; descriptions fit a commit status', () => {
  const make = () => input({tier: 3, body: '', base: 'x'.repeat(200), errors: ['e'.repeat(500)], reviews: [review(HUMAN2, 'CHANGES_REQUESTED')]});
  reviewId = 0;
  const a = decide(make());
  reviewId = 0;
  assert.deepStrictEqual(decide(make()), a);
  assert.ok(a.statuses.every((s) => s.description.length <= 140));
});

test('a changed path with a control character or a line separator is tier 3 and blocked', () => {
  for (const path of ['docs/a\u2028.md', 'docs/a\u2029b', 'docs/a\nb', 'docs/a\rb', 'docs/\u0000', 'docs/a\u0085b', 'docs/a\tb']) {
    for (const files of [[{path, previous_path: null}], [{path: 'docs/ok.md', previous_path: path}]]) {
      const d = decide(input({files, author: AGENT, reviews: [review(HUMAN)]}));
      assert.ok(codes(d).includes('unsafe-path'), JSON.stringify(path));
      assert.strictEqual(d.risk.tier, 3);
      assert.strictEqual(d.state, 'failure');
      assert.strictEqual(d.agent_merge_eligible, false);
    }
  }
  assert.strictEqual(decide(input({files: [{path: 'docs/\u00e9 \u4e2d.md', previous_path: null}], reviews: [review(HUMAN2)]})).mergeable_by_policy, true);
});

test('a risk decision with a reason, or with the agent merge taken away by a rule, is honoured', () => {
  let d = decide(input({risk: {status: 'ok', tier: 0, reasons: ['something-new'], ...TIERS[0]}, reviews: [review(HUMAN2)]}));
  assert.strictEqual(d.state, 'failure');
  d = decide(input({risk: {status: 'ok', tier: 0, reasons: [], ...TIERS[0], agent_merge_allowed: false}, author: AGENT, reviews: [review(REVIEWER)]}));
  assert.strictEqual(d.agent_merge_eligible, false);
  assert.strictEqual(d.mergeable_by_policy, false);
  d = decide(input({risk: {status: 'ok', tier: 0, reasons: [], ...TIERS[0], agent_merge_allowed: 'yes'}, author: AGENT, reviews: [review(HUMAN)]}));
  assert.strictEqual(d.agent_merge_eligible, false);
});

// H1: an agent with pull request write access dismisses the human's request for changes.
test('a request for changes stays until a human with write access who did not write the pull request dismisses it', () => {
  const run = (actor, o = {}) => {
    const objection = review(HUMAN2, 'DISMISSED');
    return decide(input({author: o.author || AGENT, commits: o.commits, permissions: o.permissions,
      reviews: [review(REVIEWER), objection],
      dismissals: actor === undefined ? [] : [{review_id: objection.id, state: o.state || 'changes_requested', actor}]}));
  };
  // [who dismissed, extra, blocks]
  const table = [
    ['the author agent', AGENT, {}, true],
    ['another bot', OTHER_BOT, {}, true],
    ['the reviewer App', REVIEWER, {}, true],
    ['a reader', READER, {}, true],
    ['nobody known (no timeline event)', undefined, {}, true],
    ['an event without an actor', null, {}, true],
    ['the human author', HUMAN, {author: HUMAN}, true],
    ['a human committer', HUMAN, {commits: [commit(AGENT), commit(HUMAN, AGENT)]}, true],
    ['a human with write access', HUMAN, {}, false],
    ['the reviewer themself', HUMAN2, {}, false],
  ];
  for (const [who, actor, o, blocks] of table) {
    const d = run(actor, o);
    assert.strictEqual(codes(d).includes('changes-requested'), blocks, who);
    assert.strictEqual(d.state, blocks ? 'failure' : 'success', who);
    assert.strictEqual(d.agent_merge_eligible, !blocks && !o.author, who);
  }
  // A dismissed comment never blocks.
  assert.strictEqual(run(AGENT, {state: 'commented'}).state, 'success');
  // The timeline must be complete.
  const d = decide(input({reviews: [review(HUMAN2)], dismissals_complete: false}));
  assert.ok(codes(d).includes('incomplete'));
});

// M1: the size limit of agent approvals holds in the gate, not only in the reviewer workflow.
test('an approval by the reviewer App counts only within agent_approval', () => {
  const cases = [
    [{changed_files: 20, additions: 300, deletions: 100}, true],
    [{changed_files: 21, additions: 1, deletions: 0}, false],
    [{changed_files: 1, additions: 300, deletions: 101}, false],
    [{changed_files: undefined, additions: undefined, deletions: undefined}, false],
  ];
  for (const [size, counts] of cases) {
    const d = decide(input({author: AGENT, size, reviews: [review(REVIEWER)]}));
    assert.strictEqual(d.mergeable_by_policy, counts, JSON.stringify(size));
    if (!counts)
      assert.match(d.reviews[0].why, /too large for an agent approval/);
  }
  // A human approval has no size limit; the policy file can set its own.
  assert.strictEqual(decide(input({size: {changed_files: 900, additions: 9e4}, reviews: [review(HUMAN2)]})).mergeable_by_policy, true);
  assert.strictEqual(decide(input({author: AGENT, size: {changed_files: 30}, policy: {agent_approval: {max_changed_files: 40, max_changed_lines: 400}},
    reviews: [review(REVIEWER)]})).mergeable_by_policy, true);
});

// L2: people named in Co-authored-by trailers wrote the pull request.
test('a co-author tied to an account cannot approve; an address without one is reported', () => {
  const co = (user, email = 'x@example.com') => ({...commit(HUMAN), co_authors: [{name: 'n', email, user}]});
  let d = decide(input({commits: [co(HUMAN2)], reviews: [review(HUMAN2)]}));
  assert.strictEqual(d.mergeable_by_policy, false);
  assert.strictEqual(d.reviews[0].why, 'wrote the pull request');
  d = decide(input({commits: [co(null, 'noreply@anthropic.com')], reviews: [review(HUMAN2)]}));
  assert.strictEqual(d.mergeable_by_policy, true);
  assert.match(d.notes[0], /noreply@anthropic.com/);
  d = decide(input({author: AGENT, commits: [co(null, 'autofix@noreply.example')], reviews: [review(HUMAN2)]}));
  assert.deepStrictEqual(d.notes, []);
});
