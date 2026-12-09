'use strict';
// The security rules that decide whether a pull request may merge without a human.
const test = require('node:test');
const assert = require('node:assert/strict');
const {decide, changesOf} = require('./resolve.js');

const RISK = '"*": 3\n"docs/**": 0\n"packages/**": 1\n"packages/*/auth/**": 2 # comment\n".github/**": 3\n';
const d = (paths, options) => decide(RISK, paths.map((p) => typeof p === 'string' ? {path: p} : p), options);

test('highest tier wins; tiers 0 and 1 may merge without a human', () => {
  assert.deepEqual(d(['docs/a.md', 'packages/A/x.ts']), {tier: 1, agent_merge_allowed: true, reasons: []});
  assert.deepEqual(d(['docs/a.md', 'packages/A/auth/x.ts']), {tier: 2, agent_merge_allowed: false, reasons: []});
  assert.equal(d(['docs/.hidden/x', 'docs/a/.github/b']).tier, 0);
});

test('unsafe, unclassified, link and submodule paths are tier 3', () => {
  for (const p of ['docs/../.github/x', 'docs/a b', 'docs//a', 'docs/a\x01', './docs/a'])
    assert.deepEqual(d([p]), {tier: 3, agent_merge_allowed: false, reasons: ['unsafe-path']});
  assert.deepEqual(d(['newdir/a.md']).reasons, ['unclassified-path']);
  assert.deepEqual(d([{path: 'docs/a', mode: '120000'}, {path: 'docs/b', mode: '160000'}]).reasons, ['link-changed']);
  const changes = changesOf([{filename: 'docs/a'}, {filename: 'docs/b', previous_filename: 'packages/A/auth/b'}],
    new Map([['docs/a', '100644']]), new Map([['docs/a', '120000']]));
  assert.equal(d(changes).tier, 3);
  assert.equal(d(changes.slice(1)).tier, 2);
});

test('invalid RISK.yaml, an incomplete list or another base: no merge without a human', () => {
  for (const text of [undefined, '', '"a": 4\n', '"a": 0\n"a": 1\n', 'a: 0\n'])
    assert.deepEqual([decide(text, [{path: 'a'}]).tier, decide(text, [{path: 'a'}]).agent_merge_allowed], [3, false]);
  assert.deepEqual(d(['docs/a'], {complete: false}), {tier: 3, agent_merge_allowed: false, reasons: ['changed-paths-incomplete']});
  assert.deepEqual(d(['docs/a'], {baseIsDefault: false}), {tier: 0, agent_merge_allowed: false, reasons: ['base-not-default']});
  assert.deepEqual(d([]), {tier: 0, agent_merge_allowed: false, reasons: ['no-changes']});
});
