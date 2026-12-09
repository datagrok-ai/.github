'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync, spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {globToRegExp, parseRisk, resolve, coverage, declaredTier, loadTiers} = require('./resolve.js');
const {render} = require('./pr.js');

const tiers = loadTiers();
const risk = (rules) => JSON.stringify({version: 1, rules});
const RULES = [
  {path: '*', tier: 3, owner: '@datagrok-ai/infra'},
  {path: 'docs/**', tier: 0, owner: '@datagrok-ai/core'},
  {path: 'packages/**', tier: 1, owner: '@pkg'},
  {path: 'packages/Chem/**', tier: 1, owner: '@chem'},
  {path: 'packages/*/dockerfiles/**', tier: 3, owner: '@datagrok-ai/infra'},
  {path: 'js-api/**', tier: 2, owner: '@api'},
  {path: '**/*.md', tier: 0, owner: '@datagrok-ai/core'},
  {path: 'server/**', tier: 2, owner: '@server'},
  {path: 'server/migrations/**', tier: 3, owner: '@server'},
  {path: '.github/**', tier: 3, owner: '@datagrok-ai/infra'},
  {path: 'RISK.yaml', tier: 3, owner: '@datagrok-ai/infra'},
];
const decide = (paths, options) => resolve(risk(RULES), tiers, paths, options);
const one = (file) => decide([file]).paths[0];

test('patterns: * stays in a segment, ** crosses segments, anchored and case-sensitive', () => {
  const m = (glob, file) => globToRegExp(glob).test(file);
  assert.ok(m('docs/**', 'docs/a/b.md'));
  assert.ok(!m('docs/**', 'docs'));
  assert.ok(!m('docs/**', 'x/docs/a'));
  assert.ok(m('*', 'README.md'));
  assert.ok(!m('*', 'a/README.md'));
  assert.ok(m('**/*.md', 'README.md'));
  assert.ok(m('**/*.md', 'a/b/c.md'));
  assert.ok(!m('**/*.md', 'a/b/c.mdx'));
  assert.ok(m('packages/*/dockerfiles/**', 'packages/Chem/dockerfiles/x/Dockerfile'));
  assert.ok(!m('packages/*/dockerfiles/**', 'packages/a/b/dockerfiles/x'));
  assert.ok(m('a/**/b', 'a/b'));
  assert.ok(m('a/**/b', 'a/x/y/b'));
  assert.ok(!m('Docs/**', 'docs/a'));
  assert.ok(m('a.b/c+d (1)/*', 'a.b/c+d (1)/x'));
  assert.ok(!m('a.b/*', 'aXb/x'));
});

test('patterns: catch-all and unsupported syntax are refused', () => {
  for (const glob of ['**', '**/*', '*/**', '**/**', '', '/a', 'a/', 'a//b', 'a/**b', 'a/[bc]', 'a/{b,c}', '!a', 'a?', 'a\\b'])
    assert.throws(() => globToRegExp(glob), `pattern ${glob}`);
});

test('precedence: the last matching rule wins', () => {
  assert.deepEqual(one('packages/Chem/src/a.ts'), {path: 'packages/Chem/src/a.ts', change: 'modified', tier: 1,
    owner: '@chem', pattern: 'packages/Chem/**', rule: 4, floor: false});
  assert.equal(one('packages/Bio/src/a.ts').owner, '@pkg');
  assert.equal(one('packages/Chem/dockerfiles/Dockerfile').tier, 3);
  assert.equal(one('packages/Chem/README.md').tier, 0);
  assert.equal(one('server/a.dart').tier, 2);
  assert.equal(one('server/migrations/1.sql').tier, 3);
  // A later, broader rule beats an earlier, narrower one: order is the only precedence.
  assert.equal(one('packages/Chem/dockerfiles/README.md').tier, 0);
  const reordered = resolve(risk([RULES[8], RULES[7]]), tiers, ['server/migrations/1.sql']);
  assert.equal(reordered.tier, 2);
});

test('pull request tier is the highest tier of its paths', () => {
  const d = decide(['docs/a.md', 'packages/Chem/src/a.ts', 'js-api/src/a.ts']);
  assert.equal(d.status, 'ok');
  assert.equal(d.tier, 2);
  assert.equal(d.required_review, 'human');
  assert.equal(d.agent_merge_allowed, false);
  assert.deepEqual(d.owners, ['@api', '@chem', '@datagrok-ai/core']);
  assert.deepEqual(d.tiers, {0: 1, 1: 1, 2: 1});
  assert.deepEqual(d.unclassified, []);
});

test('requirements per tier', () => {
  const t0 = decide(['docs/a.md']);
  assert.deepEqual([t0.tier, t0.required_review, t0.risk_note_required, t0.agent_merge_allowed], [0, 'agent', false, true]);
  const t1 = decide(['packages/Bio/a.ts']);
  assert.deepEqual([t1.tier, t1.required_review, t1.risk_note_required, t1.agent_merge_allowed], [1, 'human_or_agent', false, false]);
  const t3 = decide(['server/migrations/1.sql']);
  assert.deepEqual([t3.tier, t3.required_review, t3.risk_note_required, t3.agent_merge_allowed], [3, 'human', true, false]);
});

test('rename: the old and the new path both count', () => {
  const d = decide([{path: 'server/migrations/a.md.sql', change: 'renamed'}, {path: 'docs/a.md', change: 'renamed-from'}]);
  assert.equal(d.tier, 3);
  const back = decide([{path: 'docs/a.md', change: 'renamed'}, {path: 'server/migrations/a.sql', change: 'renamed-from'}]);
  assert.equal(back.tier, 3);
  assert.equal(back.paths[1].change, 'renamed-from');
});

test('deletion is judged like any change', () => {
  const d = decide([{path: 'server/migrations/1.sql', change: 'removed'}, {path: 'docs/a.md', change: 'removed'}]);
  assert.equal(d.tier, 3);
  assert.equal(d.paths[0].change, 'removed');
});

test('unclassified path: tier 3, flagged, never low risk', () => {
  const d = decide(['docs/a.md', 'newdir/a.ts']);
  assert.equal(d.status, 'fallback');
  assert.deepEqual(d.reasons, ['unclassified-paths']);
  assert.equal(d.tier, 3);
  assert.equal(d.required_review, 'human');
  assert.equal(d.risk_note_required, true);
  assert.equal(d.agent_merge_allowed, false);
  assert.deepEqual(d.unclassified, ['newdir/a.ts']);
  assert.deepEqual(d.paths[1], {path: 'newdir/a.ts', change: 'modified', tier: 3, owner: null, pattern: null, rule: null, floor: false});
});

test('incomplete list of changes: tier 3', () => {
  const d = decide(['docs/a.md'], {incomplete: true});
  assert.deepEqual([d.status, d.tier, d.agent_merge_allowed], ['fallback', 3, false]);
  assert.deepEqual(d.reasons, ['changed-paths-incomplete']);
});

test('no changed paths: tier 0', () => {
  const d = decide([]);
  assert.deepEqual([d.status, d.tier, d.paths.length], ['ok', 0, 0]);
});

test('malformed or missing RISK.yaml: tier 3 for every path', () => {
  const bad = [undefined, '', 'rules:\n  - path: docs/**\n', '{"version": 1}', '{"version": 2, "rules": []}', '[]', 'null',
    risk([]), risk([{path: '**', tier: 0, owner: '@a'}]), risk([{path: 'a/**', tier: 4, owner: '@a'}]),
    risk([{path: 'a/**', tier: '0', owner: '@a'}]), risk([{path: 'a/**'}]), risk([{path: 'a/**', owner: '@a', review: 'human'}]), risk([{path: 'a/**', tier: 0, owner: 'a'}]),
    risk([{path: 'a/**', tier: 0, owner: '@a', teir: 1}]), risk([{path: 'a/**', tier: 0, owner: '@a'}, {path: 'a/**', tier: 1, owner: '@a'}]),
    risk([{path: 'a/**', tier: 2, owner: '@a', review: 'agent'}]), risk([{path: 'a/**', tier: 0, owner: '@a', agent_merge: true}]),
    '{"version": 1, "rules": [{"path": "a/**", "tier": 0, "owner": "@a"}], "tiers": {}}'];
  for (const text of bad) {
    const d = resolve(text, tiers, ['a/x.md']);
    assert.equal(d.status, 'fallback', String(text));
    assert.match(d.reasons[0], /^risk-file-invalid: /);
    assert.deepEqual([d.tier, d.required_review, d.agent_merge_allowed, d.unclassified], [3, 'human', false, ['a/x.md']]);
    assert.throws(() => coverage(text, tiers, ['a/x.md']));
  }
});

test('RISK.yaml: whole-line comments are allowed, the rest is JSON', () => {
  const text = '# header\n{\n  "version": 1,\n  # group\n  "rules": [\n    {"path": "a/**", "tier": 1, "owner": "@a", "note": "# not a comment"}\n  ]\n}\n';
  assert.equal(parseRisk(text, tiers).length, 1);
  assert.equal(resolve(text.replace(/\n/g, '\r\n'), tiers, ['a/b']).tier, 1);
});

test('overrides only tighten a tier', () => {
  const text = risk([{path: 'a/**', tier: 0, owner: '@a', agent_merge: false}, {path: 'b/**', tier: 1, owner: '@b', review: 'human'},
    {path: 'c/**', tier: 0, owner: '@c'}]);
  assert.equal(resolve(text, tiers, ['c/x']).agent_merge_allowed, true);
  const a = resolve(text, tiers, ['a/x', 'c/x']);
  assert.deepEqual([a.tier, a.required_review, a.agent_merge_allowed], [0, 'agent', false]);
  const b = resolve(text, tiers, ['b/x', 'c/x']);
  assert.deepEqual([b.tier, b.required_review], [1, 'human']);
});

test('protected paths cannot be classified below tier 3', () => {
  const text = risk([{path: '.github/**', tier: 0, owner: '@a'}, {path: '*', tier: 0, owner: '@a'}]);
  const d = resolve(text, tiers, ['.github/workflows/x.yaml', 'RISK.yaml', 'README.md']);
  assert.deepEqual(d.paths.map((p) => [p.tier, p.floor]), [[3, true], [3, true], [0, false]]);
  assert.deepEqual([d.tier, d.required_review, d.agent_merge_allowed], [3, 'human', false]);
  assert.equal(resolve(text, tiers, ['docs/RISK.yaml']).status, 'fallback');
});

test('tier and owner come from the last rule that gives each', () => {
  const text = risk([{path: 'packages/**', tier: 1, owner: '@pkg'}, {path: 'packages/Chem/**', owner: '@chem'},
    {path: 'packages/*/dockerfiles/**', tier: 3}, {path: 'packages/*/tests/**', tier: 0}, {path: 'packages/Chem/tests/slow/**', owner: '@qa'},
    {path: 'owned/**', owner: '@a'}, {path: 'tiered/**', tier: 0}]);
  const d = resolve(text, tiers, ['packages/Chem/src/a.ts', 'packages/Chem/dockerfiles/Dockerfile', 'packages/Bio/tests/a.ts',
    'packages/Chem/tests/slow/a.ts']);
  assert.deepEqual(d.paths.map((p) => [p.tier, p.owner, p.pattern]), [[1, '@chem', 'packages/**'],
    [3, '@chem', 'packages/*/dockerfiles/**'], [0, '@pkg', 'packages/*/tests/**'], [0, '@qa', 'packages/*/tests/**']]);
  // An owner without a tier is still unclassified; a tier without an owner is a coverage gap.
  const o = resolve(text, tiers, ['owned/a']);
  assert.deepEqual([o.status, o.tier, o.unclassified, o.owners], ['fallback', 3, ['owned/a'], ['@a']]);
  assert.equal(resolve(text, tiers, ['tiered/a']).tier, 0);
  assert.deepEqual(coverage(text, tiers, ['owned/a', 'tiered/a', 'packages/x/a']), ['owned/a', 'tiered/a']);
});

test('coverage lists paths without a rule', () => {
  assert.deepEqual(coverage(risk(RULES), tiers, ['docs/a.md', 'newdir/a.ts', 'top.txt', 'x/y/z.md', 'x/y/z.ts']), ['newdir/a.ts', 'x/y/z.ts']);
});

test('declared tier from the description', () => {
  const body = (ticks) => `**Summary:** x\n\n**Risk tier** <!-- tick one -->\r\n${[0, 1, 2, 3].map((t) =>
    `- [${ticks.includes(t) ? 'x' : ' '}] ${t}: text`).join('\r\n')}\n\n**Tests**\n- [x] 3: not a tier\n`;
  assert.equal(declaredTier(body([1])), 1);
  assert.equal(declaredTier(body([0])), 0);
  assert.equal(declaredTier(body([])), null);
  assert.equal(declaredTier(body([1, 2])), null);
  assert.equal(declaredTier('<!--\n**Risk tier**\n- [x] 0: docs\n-->'), null);
  assert.equal(declaredTier(null), null);
});

test('comment text: pull request data cannot format, mention or inject', () => {
  const d = resolve(risk(RULES), tiers, ['docs/`@skalkin` <img src=x>|a.md', 'new\ndir/x']);
  Object.assign(d, {declared_tier: 0, tier_mismatch: true,
    pull_request: {base_ref: 'master', risk_sha: 'abcdef1234', head_sha: 'f00', number: 1}});
  const text = render(d);
  assert.ok(text.startsWith('<!-- datagrok-risk-tier -->\n### Risk tier 3: review by a human\n'));
  assert.ok(text.includes('declares tier 0, the changed paths give tier 3'));
  assert.ok(text.includes('`docs/?@skalkin? ?img src=x??a.md`'));
  assert.ok(!text.includes('<img'));
  assert.ok(text.includes('**unclassified**'));
});

test('command line: decision, coverage, NUL-separated input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-'));
  const file = path.join(dir, 'RISK.yaml');
  fs.writeFileSync(file, risk(RULES));
  const cli = path.join(__dirname, 'resolve.js');
  const d = JSON.parse(execFileSync('node', [cli, '--risk', file], {input: 'docs/a.md\njs-api/a.ts\n'}));
  assert.equal(d.tier, 2);
  const z = JSON.parse(execFileSync('node', [cli, '--risk', file, '-z'], {input: 'docs/a\nb.md\0docs/c.md\0'}));
  assert.equal(z.paths.length, 2);
  const missing = JSON.parse(execFileSync('node', [cli, '--risk', path.join(dir, 'none.yaml')], {input: 'docs/a.md\n'}));
  assert.deepEqual([missing.status, missing.tier], ['fallback', 3]);
  const ok = spawnSync('node', [cli, '--coverage', '--risk', file], {input: 'docs/a.md\n'});
  assert.equal(ok.status, 0);
  const gap = spawnSync('node', [cli, '--coverage', '--risk', file], {input: 'docs/a.md\nnewdir/x\n'});
  assert.deepEqual([gap.status, gap.stdout.toString()], [1, 'newdir/x\n']);
  fs.writeFileSync(file, 'not json');
  assert.equal(spawnSync('node', [cli, '--coverage', '--risk', file], {input: 'docs/a.md\n'}).status, 1);
});
