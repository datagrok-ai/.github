'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync, spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {globToRegExp, parseRisk, resolve, coverage, declaredTier, loadTiers, isUnsafePath, ownerRules} = require('./resolve.js');
const {render, changesOf} = require('./pr.js');
const owners = require('./owners.js');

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
    owner: '@chem', pattern: 'packages/Chem/**', rule: 4, floor: false, fallback: null});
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
  assert.deepEqual(d.paths[1], {path: 'newdir/a.ts', change: 'modified', tier: 3, owner: null, pattern: null, rule: null, floor: false,
    fallback: 'unclassified-paths'});
});

test('incomplete list of changes: tier 3', () => {
  const d = decide(['docs/a.md'], {incomplete: true});
  assert.deepEqual([d.status, d.tier, d.agent_merge_allowed], ['fallback', 3, false]);
  assert.deepEqual(d.reasons, ['changed-paths-incomplete']);
});

test('no changed paths: tier 0, and no merge by an agent', () => {
  const d = decide([]);
  assert.deepEqual([d.status, d.tier, d.paths.length, d.agent_merge_allowed, d.reasons], ['ok', 0, 0, false, ['no-changes']]);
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
  // An owner without a tier is unclassified; a tier without an owner is no answer either.
  const o = resolve(text, tiers, ['owned/a']);
  assert.deepEqual([o.status, o.tier, o.unclassified, o.owners], ['fallback', 3, ['owned/a'], ['@a']]);
  const t = resolve(text, tiers, ['tiered/a']);
  assert.deepEqual([t.status, t.reasons, t.tier, t.agent_merge_allowed, t.paths[0].pattern], ['fallback', ['no-owner'], 3, false, 'tiered/**']);
  assert.deepEqual(coverage(text, tiers, ['owned/a', 'tiered/a', 'packages/x/a']), ['owned/a', 'tiered/a']);
});

test('coverage lists paths without a rule', () => {
  assert.deepEqual(coverage(risk(RULES), tiers, ['docs/a.md', 'newdir/a.ts', 'top.txt', 'x/y/z.md', 'x/y/z.ts']),
    ['newdir/a.ts', 'x/y/z.md', 'x/y/z.ts']);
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
  // A blank line between the heading and the boxes; the group still ends at the next blank line.
  assert.equal(declaredTier('**Risk tier**\n\n- [ ] 0: docs\n- [x] 2: api\n\n- [x] 3: not in the group\n'), 2);
  assert.equal(declaredTier('**Risk tier**\n\ntext\n- [x] 2: api\n'), null);
});

test('comment text: pull request data cannot format, mention or inject', () => {
  const d = resolve(risk(RULES), tiers, ['docs/`@skalkin` <img src=x>|a.md', 'newdir/x', 'docs/a\u2028b\u202e.md']);
  Object.assign(d, {declared_tier: 0, tier_mismatch: true, base_is_default: true,
    pull_request: {base_ref: 'mas`ter\n@x', default_branch: 'master', risk_sha: 'abcdef1234', head_sha: 'f00ba4f00ba4', number: 1}});
  const text = render(d);
  assert.ok(text.startsWith('<!-- datagrok-risk-tier -->\n### Risk tier 3: review by a human\n\nFor `f00ba4f` on `mas?ter?@x`.'));
  assert.ok(text.includes('`docs/a?b?.md`'));
  assert.ok(text.includes('**unsafe-path**'));
  assert.ok(!/[\u2028\u202e]/.test(text));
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

// ---- Findings of the security review ----

test('F1: a line terminator in a path cannot dodge a rule or the protected floor', () => {
  const m = (glob, file) => globToRegExp(glob).test(file);
  for (const ch of ['\n', '\r', ' ', ' ', '\u0085', '\0']) {
    assert.ok(m('.github/**', `.github/x${ch}y/a.md`), `** matches ${JSON.stringify(ch)}`);
    assert.ok(m('docs/*', `docs/a${ch}b`));
    assert.ok(m('**/*.md', `a${ch}b/c${ch}.md`));
    const d = decide([`.github/x${ch}y/a.md`, `docs/a${ch}.md`]);
    assert.deepEqual([d.status, d.reasons, d.tier, d.agent_merge_allowed], ['fallback', ['unsafe-path'], 3, false]);
    assert.deepEqual(d.paths.map((p) => [p.tier, p.fallback]), [[3, 'unsafe-path'], [3, 'unsafe-path']]);
    assert.deepEqual(coverage(risk(RULES), tiers, [`docs/a${ch}.md`]), [`docs/a${ch}.md`]);
  }
  for (const file of ['docs/‮gnp.md', 'docs/a​b.md', 'docs/﻿a.md', 'docs/\ud800.md', 'docs/a�.md', 'docs//a.md', 'docs/../a.md',
    './docs/a.md', '/docs/a.md', 'docs/a.md/'])
    assert.ok(isUnsafePath(file), JSON.stringify(file));
  for (const file of ['docs/a b.md', 'docs/éè 中文.md', 'docs/😀.md', 'a/.hidden/..b', 'docs/a...md'])
    assert.ok(!isUnsafePath(file), JSON.stringify(file));
  // A pattern cannot carry them either.
  for (const glob of ['docs/a\nb', 'docs/ /**', 'docs/‮*'])
    assert.throws(() => globToRegExp(glob));
});

test('F6: no pattern takes long to match, and a file is bounded in size', () => {
  const start = process.hrtime.bigint();
  const stars = '*a'.repeat(20) + '*b';
  assert.equal(globToRegExp(`docs/${stars}`).test('docs/' + 'a'.repeat(80)), false);
  assert.equal(globToRegExp(`docs/${stars}`).test('docs/' + 'a'.repeat(80) + 'b'), true);
  const deep = '**/'.repeat(12) + 'b';
  assert.equal(globToRegExp(deep).test('a/'.repeat(60) + 'c'), false);
  assert.equal(globToRegExp(deep).test('a/'.repeat(60) + 'b'), true);
  const mixed = Array(12).fill('**/*a*a*a').join('/') + '/b';
  assert.equal(globToRegExp(mixed).test(Array(200).fill('aaaaaaaaaaaaaaaaaaaa').join('/') + '/c'), false);
  const text = risk([{path: `docs/${stars}`, tier: 0, owner: '@a'}, {path: `docs/${deep}`, tier: 0, owner: '@a'}]);
  assert.equal(resolve(text, tiers, Array.from({length: 500}, (_, i) => `docs/${'a'.repeat(80)}/${'a/'.repeat(60)}${i}`)).tier, 3);
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  assert.ok(ms < 500, `${ms} ms`);
  // Limits checked when the file is read.
  assert.throws(() => parseRisk(risk([{path: 'a/' + 'b'.repeat(300), tier: 0, owner: '@a'}]), tiers), /bad path pattern/);
  assert.throws(() => parseRisk(risk(Array.from({length: 2001}, (_, i) => ({path: `a/${i}`, tier: 0, owner: '@a'}))), tiers), /rules must be/);
  assert.throws(() => parseRisk('#' + ' '.repeat(1 << 20) + '\n' + risk(RULES), tiers), /too large/);
  // A time budget stops the work with an error instead of running on.
  assert.throws(() => coverage(risk(RULES), tiers, Array(5000).fill('docs/a.md'), {deadline: Date.now() - 1}), /time budget/);
});

test('matcher: the same answers as the patterns promise, on awkward cases', () => {
  const m = (glob, file) => globToRegExp(glob).test(file);
  assert.ok(m('a/**/b/**/c', 'a/b/c'));
  assert.ok(m('a/**/b/**/c', 'a/x/b/b/y/c'));
  assert.ok(!m('a/**/b/**/c', 'a/x/c'));
  assert.ok(m('a/**/**/b', 'a/b'));
  assert.ok(m('**/a/**', 'a/x'));
  assert.ok(!m('**/a/**', 'a'));
  assert.ok(m('*a*b*', 'xaxbx'));
  assert.ok(m('*a*b*', 'ab'));
  assert.ok(!m('*a*b*', 'ba'));
  assert.ok(m('a*', 'a'));
  assert.ok(!m('a*b', 'a'));
  assert.ok(m('a.*', 'a.b.c'));
  assert.ok(!m('a.*', 'axb'));
  assert.ok(m('a/*/c', 'a/b/c'));
  assert.ok(!m('a/*/c', 'a/c'));
  assert.ok(m('a/*', 'a/$^()|+.'));
});

test('F8: a pattern not tied to a top-level name refines, it does not classify', () => {
  const text = risk([{path: '*', tier: 3, owner: '@root'}, {path: 'docs/**', tier: 1, owner: '@docs'},
    {path: '**/*.md', tier: 0, owner: '@md'}, {path: '*/README.md', tier: 0, owner: '@md'}, {path: '**/CLAUDE.md', tier: 2}]);
  const d = resolve(text, tiers, ['newdir/a.md', 'newdir/README.md', 'newdir/CLAUDE.md', 'new/deep/er/x.md']);
  assert.deepEqual([d.status, d.reasons, d.tier, d.agent_merge_allowed], ['fallback', ['unclassified-paths'], 3, false]);
  assert.equal(d.unclassified.length, 4);
  assert.deepEqual(d.paths.map((p) => [p.tier, p.pattern]), Array(4).fill([3, null]));
  // Inside a classified area they still refine.
  const inside = resolve(text, tiers, ['docs/a.md', 'docs/CLAUDE.md', 'docs/a.ts', 'top.txt', 'TOP.md']);
  assert.deepEqual(inside.paths.map((p) => [p.tier, p.owner]), [[0, '@md'], [2, '@md'], [1, '@docs'], [3, '@root'], [0, '@md']]);
  assert.deepEqual(coverage(text, tiers, ['newdir/a.md', 'docs/a.md', 'top.txt']), ['newdir/a.md']);
});

test('F9: a repeated key is refused, in a rule and at the top', () => {
  const rule = '{"path": "a/**", "tier": 3, "owner": "@a", "tier": 0}';
  const bad = [`{"version": 1, "rules": [${rule}]}`,
    '{"version": 1, "rules": [{"path": "b/**", "tier": 3, "owner": "@a"}], "rules": [{"path": "a/**", "tier": 0, "owner": "@a"}]}',
    '{"version": 1, "rules": [{"path": "a/**", "tier": 3, "owner": "@a", "\\u0074ier": 0}]}',
    '{"version": 1, "rules": [{"path": "a/**", "tier": 0, "owner": "@a"}], "samples": [{"path": "a/b", "min_tier": 0, "path": "c"}]}'];
  for (const text of bad) {
    const d = resolve(text, tiers, ['a/x']);
    assert.deepEqual([d.status, d.tier, d.agent_merge_allowed], ['fallback', 3, false], text);
    assert.match(d.reasons[0], /^risk-file-invalid: key ".*" is repeated/);
  }
  // The same key in two objects, and a key that is also a value, are fine.
  assert.equal(parseRisk('{"version": 1, "rules": [{"path": "a/**", "tier": 0, "owner": "@a", "note": "tier"}, {"path": "b/**", "tier": 0, "owner": "@a"}]}', tiers).length, 2);
});

test('samples: a file whose rules put a sample below its tier is invalid', () => {
  const rules = [{path: 'server/**', tier: 2, owner: '@s'}, {path: 'server/auth.dart', tier: 3}, {path: 'server/test/**', tier: 0, agent_merge: false}];
  const samples = [{path: 'server/auth.dart', min_tier: 3, note: 'request authentication'}, {path: 'server/test/auth_test.dart', min_tier: 0, agent_merge: false}];
  const text = (r, s) => JSON.stringify({version: 1, rules: r, samples: s});
  assert.equal(resolve(text(rules, samples), tiers, ['server/a.dart']).tier, 2);
  // A later rule lowers the sample: every path is tier 3 until the file is fixed.
  const lowered = resolve(text([...rules, {path: 'server/*.dart', tier: 1}], samples), tiers, ['server/a.dart']);
  assert.deepEqual([lowered.status, lowered.tier], ['fallback', 3]);
  assert.match(lowered.reasons[0], /sample 1: server\/auth.dart is tier 1 by rule 4 \(server\/\*.dart\), must be at least 3/);
  const merged = resolve(text([...rules, {path: 'server/test/auth*', tier: 0}], samples), tiers, ['server/a.dart']);
  assert.match(merged.reasons[0], /sample 2: .* may be merged by an agent/);
  assert.throws(() => coverage(text(rules, [{path: 'server/a.dart', min_tier: 3}]), tiers, ['server/a.dart']));
  for (const s of [[{path: 'a'}], [{path: 'a', min_tier: 5}], [{path: 'a\nb', min_tier: 0}], [{path: 'a', min_tier: 0, tier: 1}], {}, [{path: 'a', min_tier: 0, agent_merge: true}]])
    assert.throws(() => parseRisk(text(rules, s), tiers), JSON.stringify(s));
});

test('links: a changed symbolic link or submodule is tier 3', () => {
  const d = decide([{path: 'docs/a.md', mode: '100644'}, {path: 'docs/link.md', mode: '120000'}]);
  assert.deepEqual([d.status, d.reasons, d.tier, d.agent_merge_allowed], ['fallback', ['link-changed'], 3, false]);
  assert.deepEqual(d.paths.map((p) => [p.tier, p.fallback, p.pattern]), [[0, null, '**/*.md'], [3, 'link-changed', '**/*.md']]);
  assert.equal(decide([{path: 'docs/sub', mode: '160000'}]).tier, 3);
  assert.equal(decide([{path: 'docs/run.sh', mode: '100755'}]).tier, 0);
});

test('reasons that only forbid a merge by an agent, and reasons given by the caller', () => {
  const blocked = decide(['docs/a.md'], {block: ['base-not-default']});
  assert.deepEqual([blocked.status, blocked.tier, blocked.agent_merge_allowed, blocked.reasons], ['ok', 0, false, ['base-not-default']]);
  const moved = decide(['docs/a.md'], {fallback: ['inputs-changed']});
  assert.deepEqual([moved.status, moved.tier, moved.agent_merge_allowed, moved.reasons], ['fallback', 3, false, ['inputs-changed']]);
});

test('F10: the comment has one row per tier, rule and owner', () => {
  const d = decide(['packages/Chem/a.ts', 'packages/Bio/a.ts', 'packages/Bio/b.ts', 'docs/link.md'].map((p) =>
    ({path: p, mode: p.includes('link') ? '120000' : '100644'})), {block: ['base-not-default']});
  Object.assign(d, {declared_tier: null, tier_mismatch: null, base_is_default: false,
    pull_request: {base_ref: 'side', default_branch: 'master', risk_sha: 'abcdef1234', head_sha: 'f00ba4f00ba4', number: 1},
    proposed_risk_file: {valid: null, error: 'could not read it: HTTP 502', unclassified_count: null, unclassified: []}});
  const text = render(d);
  assert.ok(text.includes('| 1 | `@pkg` | `packages/**` | 2: `packages/Bio/a.ts`, `packages/Bio/b.ts` |'));
  assert.ok(text.includes('| 1 | `@chem` | `packages/Chem/**` | 1: `packages/Chem/a.ts` |'));
  assert.ok(text.includes('`**/*.md` **link-changed**'));
  assert.ok(text.includes('`side` is not the default branch (`master`)'));
  assert.ok(text.includes('was not checked (`could not read it: HTTP 502`)'));
  assert.ok(!text.includes('invalid or missing'));
});

test('command line: file modes, empty input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-'));
  const file = path.join(dir, 'RISK.yaml');
  fs.writeFileSync(file, risk(RULES));
  const cli = path.join(__dirname, 'resolve.js');
  const run = (args, input) => spawnSync('node', [cli, '--risk', file, ...args], {input});
  // No paths: a failed `git diff` upstream must not read as "tier 0".
  assert.equal(run([], '').status, 1);
  assert.equal(run(['--coverage'], '').status, 1);
  const empty = JSON.parse(run(['--allow-empty'], '').stdout);
  assert.deepEqual([empty.tier, empty.agent_merge_allowed, empty.reasons], [0, false, ['no-changes']]);
  // git ls-files -s -z
  const staged = '100644 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 0\tdocs/a.md\0' + '120000 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 0\tdocs/l i\tnk\0';
  const s = JSON.parse(run(['-s', '-z'], staged).stdout);
  assert.deepEqual(s.paths.map((p) => [p.path, p.fallback]), [['docs/a.md', null], ['docs/l i\tnk', 'unsafe-path']]);
  const cov = run(['--coverage', '-s', '-z'], staged.replace('l i\tnk', 'link'));
  assert.deepEqual([cov.status, /1 links .*docs\/link/.test(cov.stderr.toString())], [0, true]);
  // git diff --raw -z: added link, deleted link, rename, type change, plain change
  const z = '0'.repeat(7);
  const raw = [`:000000 120000 ${z} ${z} A`, 'docs/new-link', `:120000 000000 ${z} ${z} D`, 'docs/old-link',
    `:100644 100644 ${z} ${z} R100`, 'server/migrations/1.sql', 'docs/1.md', `:120000 100644 ${z} ${z} T`, 'docs/was-link',
    `:100644 100755 ${z} ${z} M`, 'docs/a.md', ''].join('\0');
  const r = JSON.parse(run(['--raw'], raw).stdout);
  assert.deepEqual(r.paths.map((p) => [p.path, p.change, p.tier, p.fallback]), [['docs/new-link', 'added', 3, 'link-changed'],
    ['docs/old-link', 'removed', 3, 'link-changed'], ['server/migrations/1.sql', 'renamed-from', 3, null], ['docs/1.md', 'renamed', 0, null],
    ['docs/was-link', 'modified', 3, 'link-changed'], ['docs/a.md', 'modified', 0, null]]);
  assert.equal(run(['--raw'], 'docs/a.md\0').status, 2);
  assert.equal(run(['-s'], 'docs/a.md\n').status, 2);
});

test('owners: manifest authors against RISK.yaml, and the first-match rules for other tools', () => {
  const text = risk([{path: 'packages/**', tier: 1, owner: '@pkg'}, {path: 'packages/Chem/**', owner: '@chem'},
    {path: 'packages/Old/**', owner: '@heir', owner_note: 'the manifest names Ann, who left'}, {path: '**/*.md', tier: 0}]);
  const authors = {'ann@x.io': 'ann', 'Chem Person': 'chem', 'team@x.io': null};
  const manifests = [{path: 'packages/Chem/package.json', author: 'Chem Person'},
    {path: 'packages/Old/package.json', author: {name: 'Ann', email: 'Ann@x.io'}},
    {path: 'packages/New/package.json', author: 'Ann <ann@x.io>'},
    {path: 'packages/Who/package.json', author: 'Stranger <s@x.io>'},
    {path: 'packages/Team/package.json', author: {name: 'Team', email: 'team@x.io'}},
    {path: 'packages/None/package.json', author: undefined}];
  const problems = owners.check(text, tiers, manifests, authors);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /^packages\/New\/package.json: author is @ann, RISK.yaml says @pkg \(packages\/\*\*\)/);
  assert.match(problems[1], /^packages\/Who\/package.json: author "Stranger <s@x.io>" is not in authors.json/);
  assert.deepEqual(ownerRules(text, tiers).map((r) => [r.pattern, r.owner]),
    [['packages/Old/**', '@heir'], ['packages/Chem/**', '@chem'], ['packages/**', '@pkg']]);
  // A tier note does not explain an owner; an owner_note needs an owner.
  const tierNote = risk([{path: 'packages/**', tier: 1, owner: '@pkg'}, {path: 'packages/Old/**', owner: '@heir', note: 'tier reason'}]);
  assert.equal(owners.check(tierNote, tiers, [manifests[1]], authors).length, 1);
  assert.throws(() => parseRisk(risk([{path: 'packages/**', tier: 1, owner_note: 'x'}]), tiers), /owner_note/);
  assert.deepEqual(owners.emit(text, tiers, 'public/', {heir1: {github: 'heir'}})[0], {pattern: 'public/packages/Old/**', owner: 'heir1'});
  assert.deepEqual(owners.emit(text, tiers, '', null)[2], {pattern: 'packages/**', owner: 'pkg'});
});

test('file into link: the API lists the path twice, the link and the count both hold (probe private#64, run 48292406501)', () => {
  // GET pulls/64/files, patches left out; the pull request says changed_files: 3.
  const files = [
    {filename: 'plugins/bio/Bio/src/tests/Palettes-test.ts', status: 'removed'},
    {filename: 'plugins/bio/Bio/src/tests/Palettes-test.ts', status: 'added'},
    {filename: 'plugins/bio/Bio/src/tests/moved/container.json', status: 'renamed', previous_filename: 'plugins/bio/Bio/dockerfiles/container.json'},
    {filename: 'plugins/bio/Bio/src/tests/vendored', status: 'added'},
  ];
  const base = new Map([['plugins/bio/Bio/src/tests/Palettes-test.ts', '100644'], ['plugins/bio/Bio/dockerfiles/container.json', '100644']]);
  const head = new Map([['plugins/bio/Bio/src/tests/Palettes-test.ts', '120000'], ['plugins/bio/Bio/src/tests/moved/container.json', '100644'],
    ['plugins/bio/Bio/src/tests/vendored', '160000']]);
  const {changes, count} = changesOf(files, head, base);
  assert.equal(count, 3);
  assert.deepEqual(changes.slice(0, 2).map((c) => c.mode), ['120000', '120000']);
  const rules = [{path: 'plugins/**', tier: 1, owner: '@bio'}, {path: 'plugins/*/*/src/tests/**', tier: 0},
    {path: 'plugins/*/*/dockerfiles/**', tier: 3}];
  const d = resolve(risk(rules), tiers, changes, {incomplete: count !== 3});
  assert.deepEqual(d.reasons, ['link-changed']);
  assert.deepEqual(d.paths.map((p) => [p.path, p.change, p.tier, p.fallback]), [
    ['plugins/bio/Bio/src/tests/Palettes-test.ts', 'modified', 3, 'link-changed'],
    ['plugins/bio/Bio/src/tests/moved/container.json', 'renamed', 0, null],
    ['plugins/bio/Bio/dockerfiles/container.json', 'renamed-from', 3, null],
    ['plugins/bio/Bio/src/tests/vendored', 'added', 3, 'link-changed']]);
  // Merging keeps the stricter entry whatever the order, and a link given only once.
  const twice = resolve(risk(rules), tiers, [{path: 'plugins/bio/Bio/src/tests/a.ts', change: 'added', mode: '120000'},
    {path: 'plugins/bio/Bio/src/tests/a.ts', change: 'removed', mode: '100644'}]);
  assert.deepEqual([twice.tier, twice.paths.length, twice.paths[0].fallback, twice.agent_merge_allowed], [3, 1, 'link-changed', false]);
});
