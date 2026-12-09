'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {decide} = require('./decide.js');
const {riskOf} = require('./github.js');

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const ALICE = {login: 'alice', id: 1, type: 'User'};
const BOB = {login: 'bob', id: 2, type: 'User'};
const CAROL = {login: 'carol', id: 3, type: 'User'};
const AGENT = {login: 'agent[bot]', id: 100, type: 'Bot'};
const REVIEWER = {login: 'reviewer[bot]', id: 200, type: 'Bot'};
const POLICY = JSON.stringify({version: 1, reviewer_app: {login: REVIEWER.login, id: REVIEWER.id},
  agent_authors: [{login: AGENT.login, id: AGENT.id}]});
const TIERS = {
  0: {required_review: 'agent', risk_note_required: false, agent_merge_allowed: true},
  1: {required_review: 'human_or_agent', risk_note_required: false, agent_merge_allowed: false},
  2: {required_review: 'human', risk_note_required: false, agent_merge_allowed: false},
};

let id = 0;
const review = (user, state = 'APPROVED', commit = HEAD) => ({id: ++id, user, state, commit_id: commit});
const dismissed = (user, by) => {
  const r = review(user, 'DISMISSED');
  return {r, d: {review_id: r.id, state: 'changes_requested', actor: by}};
};

function input(o = {}) {
  const author = o.author || ALICE;
  return {
    repository: 'o/r', default_branch: 'master', mode: 'enforce', kill_switch: o.kill !== false, expected_head_sha: HEAD,
    head_sha_after: HEAD, base_ref_after: 'master', base_sha: 'd'.repeat(40), policy_text: POLICY,
    pull_request: {number: 7, state: 'open', author, body: '', base_ref: 'master', base_repository: 'o/r', head_sha: HEAD,
      head_repository: 'o/r', changed_files: 2, additions: 10, deletions: 3},
    risk: 'risk' in o ? o.risk : {status: 'ok', tier: o.tier || 0, reasons: [], ...TIERS[o.tier || 0]},
    commits: {complete: true, items: [{sha: 'c'.repeat(40), author, committer: author, co_authors: o.co || []}]},
    reviews: {complete: true, items: o.reviews || []},
    dismissals: {complete: true, items: o.dismissals || []},
    permissions: {alice: 'admin', bob: 'write', carol: 'write'},
    checks: {complete: true, runs: [], statuses: []},
    errors: o.errors || [],
  };
}

test('decision table', () => {
  const coBob = [{email: 'bob@x', user: BOB}];
  const byAgent = dismissed(BOB, AGENT);
  const byAuthor = dismissed(BOB, ALICE);
  const byWriterOfCommit = dismissed(ALICE, BOB);
  const byPeer = dismissed(BOB, ALICE);
  // [name, input, state, agent may merge]
  const table = [
    ['human approves', input({reviews: [review(BOB)]}), 'success', false],
    ['author approves own', input({reviews: [review(ALICE)]}), 'pending', false],
    ['co-author approves', input({co: coBob, reviews: [review(BOB)]}), 'pending', false],
    ['co-author requests changes: still blocks', input({co: coBob, reviews: [review(BOB, 'CHANGES_REQUESTED')]}), 'failure', false],
    ['request for changes blocks', input({reviews: [review(BOB, 'CHANGES_REQUESTED'), review(REVIEWER)]}), 'failure', false],
    ['dismissed by the agent: still blocks', input({author: AGENT, reviews: [byAgent.r, review(REVIEWER)], dismissals: [byAgent.d]}), 'failure', false],
    ['dismissed by the author: still blocks', input({reviews: [byAuthor.r], dismissals: [byAuthor.d]}), 'failure', false],
    ['dismissed by a co-author: still blocks', input({author: CAROL, co: coBob, reviews: [byWriterOfCommit.r],
      dismissals: [byWriterOfCommit.d]}), 'failure', false],
    ['dismissal unexplained: still blocks', input({reviews: [review(BOB, 'DISMISSED')]}), 'failure', false],
    ['dismissed by a qualified human', input({author: CAROL, reviews: [byPeer.r], dismissals: [byPeer.d]}), 'pending', false],
    ['approval of an older commit', input({reviews: [review(BOB, 'APPROVED', OLD)]}), 'pending', false],
    ['reviewer App, tier 1', input({tier: 1, reviews: [review(REVIEWER)]}), 'success', false],
    ['reviewer App, tier 2', input({tier: 2, reviews: [review(REVIEWER)]}), 'pending', false],
    ['agent, tier 0, reviewer App', input({author: AGENT, reviews: [review(REVIEWER)]}), 'success', true],
    ['agent, tier 0, kill switch off', input({author: AGENT, kill: false, reviews: [review(REVIEWER)]}), 'pending', false],
    ['agent, tier 1', input({author: AGENT, tier: 1, reviews: [review(BOB)]}), 'success', false],
    ['no risk decision', input({risk: null, reviews: [review(BOB)]}), 'failure', false],
    ['resolver fallback', input({risk: {...TIERS[0], status: 'fallback', tier: 3, reasons: ['link-changed']}, reviews: [review(BOB)]}), 'failure', false],
    ['read error', input({errors: ['risk: HTTP 502'], reviews: [review(BOB)]}), 'failure', false],
  ];
  for (const [name, i, state, eligible] of table) {
    const d = decide(i);
    assert.strictEqual(d.state, state, name);
    assert.strictEqual(d.agent_merge_eligible, eligible, name);
  }
});

test('a symlink under a tier-0 path is tier 3', () => {
  const yaml = JSON.stringify({version: 1, rules: [{path: 'docs/**', tier: 0, owner: '@a'}]});
  const files = {complete: true, items: [{filename: 'docs/x.md', status: 'added'}]};
  const plain = riskOf(yaml, files, new Map([['docs/x.md', '100644']]), new Map(), 1);
  const link = riskOf(yaml, files, new Map([['docs/x.md', '120000']]), new Map(), 1);
  assert.deepStrictEqual([plain.tier, plain.agent_merge_allowed], [0, true]);
  assert.deepStrictEqual([link.tier, link.agent_merge_allowed, link.reasons], [3, false, ['link-changed']]);
  assert.strictEqual(riskOf(yaml, files, null, new Map(), 1).tier, 3);
});

test('a failed first read still posts failure on the event head', async (t) => {
  const posted = [];
  t.mock.method(globalThis, 'fetch', async (url, o) => {
    if (o.method === 'POST')
      posted.push([url, JSON.parse(o.body).state]);
    return new Response(/statuses\?/.test(url) ? '[]' : '{}', {status: /pulls\/7$/.test(url) ? 502 : 200});
  });
  const event = require('path').join(require('os').tmpdir(), `gate-event-${process.pid}.json`);
  require('fs').writeFileSync(event, JSON.stringify({pull_request: {number: 7, head: {sha: HEAD}}}));
  t.mock.method(console, 'log', () => {});
  await assert.rejects(require('./gate.js').main({MERGE_POLICY_MODE: 'enforce', MERGE_POLICY_STAND_IN: 'true',
    GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event}));
  assert.deepStrictEqual(posted, [[`https://api.github.com/repos/o/r/statuses/${HEAD}`, 'failure']]);
});
