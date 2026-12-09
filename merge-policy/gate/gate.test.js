'use strict';
// gate.js against a fake GitHub API: what is posted when reading fails (fail closed).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {main} = require('./gate.js');

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);

// routes: {'GET pulls/7': body | (() => body) | {status}}; every POST is recorded.
function fakeApi(routes) {
  const posts = [];
  global.fetch = async (url, options) => {
    const key = `${options.method} ${url.replace(/^.*\/repos\/o\/r\/?/, '').replace(/\?.*/, '')}`;
    if (options.method === 'POST')
      posts.push({key, body: JSON.parse(options.body)});
    let r = routes[key];
    r = typeof r === 'function' ? r() : r;
    const status = r && r.status ? r.status : r === undefined && options.method !== 'POST' ? 500 : 200;
    return {ok: status < 300, status, headers: {get: () => new Date().toUTCString()},
      json: async () => r, text: async () => JSON.stringify(r)};
  };
  return posts;
}

function env(mode, event, name = 'pull_request_target') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-test-'));
  const file = path.join(dir, 'event.json');
  fs.writeFileSync(file, JSON.stringify(event));
  process.chdir(dir);
  return {MERGE_POLICY_MODE: mode, MERGE_POLICY_STAND_IN: 'true', GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't',
    GITHUB_EVENT_PATH: file, GITHUB_EVENT_NAME: name, GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '1'};
}
const prEvent = (sha = HEAD) => ({pull_request: {number: 7, head: {sha}}});
const pr = {number: 7, state: 'open', head: {sha: HEAD}, base: {ref: 'master', repo: {full_name: 'o/r'}}, user: {login: 'x', id: 1, type: 'User'}};
const success = (context) => [{context, state: 'success', description: 'tier 0: approved by bob', creator: {id: 41898282}}];

test('the pull request cannot be read: failure on the event\'s head, the run fails', async () => {
  const posts = fakeApi({[`GET commits/${HEAD}/statuses`]: []});
  await assert.rejects(main(env('enforce', prEvent())), /1 of 1/);
  assert.deepStrictEqual(posts.map((p) => [p.key, p.body.context, p.body.state]), [[`POST statuses/${HEAD}`, 'merge-policy', 'failure']]);
  assert.match(posts[0].body.description, /^error: GET pulls\/7: HTTP 500/);
});

test('a pass on the head turns pending before reading, and failure when reading then fails', async () => {
  const posts = fakeApi({'GET pulls/7': pr, [`GET commits/${HEAD}/statuses`]: () => [...success('merge-policy'), ...success('merge-policy/agent-merge')]});
  await assert.rejects(main(env('enforce', prEvent())));
  assert.deepStrictEqual(posts.map((p) => `${p.body.context}:${p.body.state}`),
    ['merge-policy:pending', 'merge-policy/agent-merge:pending', 'merge-policy:failure', 'merge-policy/agent-merge:failure']);
  assert.strictEqual(posts[0].body.description, 'evaluating…');
  assert.match(posts[2].body.description, /error: GET : HTTP 500/);
});

test('a stale run leaves the head alone; report mode never posts an error', async () => {
  let posts = fakeApi({'GET pulls/7': pr, [`GET commits/${HEAD}/statuses`]: success('merge-policy')});
  await assert.rejects(main(env('enforce', prEvent(OLD))));
  assert.deepStrictEqual(posts.map((p) => `${p.key}:${p.body.state}`), [`POST statuses/${OLD}:failure`]);
  posts = fakeApi({[`GET commits/${HEAD}/statuses`]: []});
  await assert.rejects(main(env('report', prEvent())));
  assert.strictEqual(posts.length, 0);
});

test('the sweep decides again only the open pull requests without a pass', async () => {
  const {targets} = require('./gate.js');
  const {client} = require('./github.js');
  const open = [1, 2, 3].map((n) => ({number: n, head: {sha: String(n).repeat(40)}}));
  fakeApi({'GET pulls': open, [`GET commits/${'1'.repeat(40)}/statuses`]: success('merge-policy'),
    [`GET commits/${'2'.repeat(40)}/statuses`]: [{context: 'merge-policy', state: 'pending'}], [`GET commits/${'3'.repeat(40)}/statuses`]: []});
  const list = await targets(client('o/r', 't'), 'schedule', {repository: {default_branch: 'master'}}, '', 'enforce');
  assert.deepStrictEqual(list.map((t) => t.number), [2, 3]);
});
