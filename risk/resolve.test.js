'use strict';
// The cases that decide whether an agent may merge.
const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {resolve, coverage, loadTiers, isUnsafePath} = require('./resolve.js');
const {changesOf, render} = require('./pr.js');

const tiers = loadTiers();
const risk = (rules) => JSON.stringify({version: 1, rules});
const RULES = [
  {path: '*', tier: 3, owner: '@infra'},
  {path: 'docs/**', tier: 0, owner: '@core'},
  {path: 'packages/**', tier: 1, owner: '@pkg'},
  {path: 'js-api/**', tier: 2, owner: '@api'},
  {path: '**/*.md', tier: 0, owner: '@core'},
  {path: 'server/migrations/**', tier: 3, owner: '@server'},
  {path: '.github/**', tier: 0, owner: '@infra'},
];
const decide = (paths, options) => resolve(risk(RULES), tiers, paths, options);
const verdict = (d) => [d.status, d.reasons, d.tier, d.agent_merge_allowed];

test('highest tier wins, only tier 0 may be merged by an agent', () => {
  assert.deepEqual(verdict(decide(['docs/a.md'])), ['ok', [], 0, true]);
  const d = decide(['docs/a.md', 'packages/Chem/a.ts', 'js-api/a.ts']);
  assert.deepEqual(verdict(d), ['ok', [], 2, false]);
  assert.deepEqual(d.owners, ['@api', '@pkg', '@core']);
  assert.equal(decide([{path: 'server/migrations/1.sql', change: 'renamed-from'}, 'docs/1.md']).tier, 3);
});

test('protected paths are tier 3 whatever RISK.yaml says', () => {
  const d = decide(['.github/workflows/a.yaml']);
  assert.deepEqual(verdict(d), ['ok', [], 3, false]);
  assert.equal(d.paths[0].floor, true);
});

test('unclassified, no owner, invalid RISK.yaml: tier 3', () => {
  const d = decide(['docs/a.md', 'newdir/a.md']);
  assert.deepEqual(verdict(d), ['fallback', ['unclassified-paths'], 3, false]);
  assert.deepEqual(d.unclassified, ['newdir/a.md']);
  const noOwner = resolve(risk([{path: 'docs/**', tier: 0}]), tiers, ['docs/a.md']);
  assert.deepEqual(verdict(noOwner), ['fallback', ['no-owner'], 3, false]);
  for (const text of [undefined, '{', risk([{path: '**', tier: 0, owner: '@a'}]), '{"version":1,"version":1,"rules":[]}']) {
    const bad = resolve(text, tiers, ['docs/a.md']);
    assert.deepEqual([bad.status, bad.tier, bad.agent_merge_allowed], ['fallback', 3, false]);
    assert.match(bad.reasons[0], /^risk-file-invalid/);
  }
  const lowered = JSON.stringify({version: 1, rules: RULES, samples: [{path: 'server/migrations/1.sql', min_tier: 3}]})
    .replace('"server/migrations/**","tier":3', '"server/migrations/**","tier":0');
  assert.match(resolve(lowered, tiers, ['docs/a.md']).reasons[0], /^risk-file-invalid: sample 1/);
  assert.deepEqual(verdict(decide(['docs/a.md'], {incomplete: true})), ['fallback', ['changed-paths-incomplete'], 3, false]);
});

test('unsafe paths, including line separators, cannot dodge a rule', () => {
  for (const ch of ['\n', '\r', ' ', ' ', '\u0085', '\0', '‮', '​']) {
    const d = decide([`.github/x${ch}y/a.md`, `docs/a${ch}.md`]);
    assert.deepEqual(verdict(d), ['fallback', ['unsafe-path'], 3, false], JSON.stringify(ch));
    assert.deepEqual(coverage(risk(RULES), tiers, [`docs/a${ch}.md`]), [`docs/a${ch}.md`]);
  }
  for (const file of ['docs//a.md', 'docs/../a.md', './docs/a.md', '/docs/a.md', 'docs/\ud800.md'])
    assert.ok(isUnsafePath(file), JSON.stringify(file));
  assert.ok(!isUnsafePath('docs/a b é.md'));
});

test('a changed symlink or submodule is tier 3, on either side', () => {
  const d = decide([{path: 'docs/a.md', mode: '100644'}, {path: 'docs/link.md', mode: '120000'}]);
  assert.deepEqual(verdict(d), ['fallback', ['link-changed'], 3, false]);
  assert.equal(decide([{path: 'docs/sub', mode: '160000'}]).tier, 3);
  // A file that becomes a link: the API lists it twice, removed then added.
  const files = [{filename: 'docs/a.md', status: 'removed'}, {filename: 'docs/a.md', status: 'added'}];
  const {changes, count} = changesOf(files, new Map([['docs/a.md', '120000']]), new Map([['docs/a.md', '100644']]));
  assert.equal(count, 1);
  const twice = decide(changes);
  assert.deepEqual([...verdict(twice), twice.paths.length], ['fallback', ['link-changed'], 3, false, 1]);
  const reversed = decide([{path: 'docs/a.md', mode: '120000'}, {path: 'docs/a.md', mode: '100644'}]);
  assert.equal(reversed.paths[0].fallback, 'link-changed');
});

test('comment text: paths, owners and the base cannot mention, link or inject', () => {
  const d = decide(['docs/`@x` [a](http://e) <img src=x>|.md', 'js-api/a.ts']);
  d.pull_request = {base_ref: 'mas`ter\n@x', default_branch: 'master', risk_sha: 'abcdef1234', head_sha: 'f00ba4f00ba4', number: 1};
  const text = render(d);
  assert.ok(text.includes('`docs/?@x? [a](http://e) ?img src=x??.md`'));
  assert.ok(text.includes('`@api`') && text.includes('`mas?ter?@x`'));
  assert.ok(!text.includes('<img'));
  // Outside code spans, only the fixed marker, <sub> and README link use @, [ or <.
  const bare = text.replace(/`[^`\n]*`/g, '').replace(/^<!--.*-->$|<\/?sub>|\[How it works\]\(https:[^)]*\)/gm, '');
  assert.ok(!/[@[<]/.test(bare), bare);
});

test('no changes, or a non-default base: no merge by an agent', () => {
  assert.deepEqual(verdict(decide([])), ['ok', ['no-changes'], 0, false]);
  assert.deepEqual(verdict(decide(['docs/a.md'], {block: ['base-not-default']})), ['ok', ['base-not-default'], 0, false]);
});

test('command line: empty input is an error, --raw keeps link modes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-'));
  const file = path.join(dir, 'RISK.yaml');
  fs.writeFileSync(file, risk(RULES));
  const run = (args, input) => spawnSync('node', [path.join(__dirname, 'resolve.js'), '--risk', file, ...args], {input});
  assert.equal(run([], '').status, 1);
  assert.equal(run(['--coverage'], '').status, 1);
  const z = '0'.repeat(7);
  const raw = [`:120000 100644 ${z} ${z} T`, 'docs/was-link', `:100644 100644 ${z} ${z} M`, 'docs/a.md', ''].join('\0');
  const r = JSON.parse(run(['--raw'], raw).stdout);
  assert.deepEqual(r.paths.map((p) => [p.path, p.fallback]), [['docs/was-link', 'link-changed'], ['docs/a.md', null]]);
});
