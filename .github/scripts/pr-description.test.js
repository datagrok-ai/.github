// Tests the script inside ../workflows/pr-description.yaml. Run: node --test .github/scripts/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const workflow = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'pr-description.yaml'), 'utf8');
const script = /<<'JS'\n([\s\S]*?)\n *JS\n/.exec(workflow)[1];
const check = new Function('require', 'console', script + '\nreturn check;')(
  () => ({ readFileSync: () => '{}' }), { log() {} });

const template = fs.readFileSync(path.join(__dirname, '..', 'pull_request_template.md'), 'utf8');

// A complete description; each case changes one thing in it.
const complete = `**Issue:** Closes #12
**Summary:** The grid keeps its sort order after a filter.
**Changelog:** Grid: sort order survives filtering

**Risk tier**
- [ ] 0: docs, tests, help, release notes
- [x] 1: plugins, non-core packages
- [ ] 2: JS API, grid, viewers, core client and server
- [ ] 3: security, auth, migrations, infra

**Risk note:**

**Tests**
- [x] Added or updated
- [ ] Existing tests cover it
- [ ] None, because:

**Touches**
- [ ] JS API
- [ ] UI, with a screenshot or video below

**Author**
- [x] Human
- [ ] Human with an AI agent
- [ ] AI agent

**Co-authored-by:**
`;
const change = (...pairs) => {
  let body = complete;
  for (let i = 0; i < pairs.length; i += 2) {
    assert.ok(body.includes(pairs[i]), `the complete body has no "${pairs[i]}"`);
    body = body.replace(pairs[i], pairs[i + 1]);
  }
  return body;
};
const ui = ['- [ ] UI,', '- [x] UI,'];
const withAgent = ['- [x] Human\n', '- [ ] Human\n', '- [ ] Human with', '- [x] Human with'];
const everything = 'Issue, Summary, Changelog, Risk tier (tick one), Tests (tick one), Author (tick one)';

const cases = [
  ['complete', complete, ''],
  ['the template untouched', template, everything],
  ['a blank line between a label and its boxes', complete.replace(/(\*\*(Risk tier|Tests|Touches|Author)\*\*)\n/g, '$1\n\n'), ''],
  ['a value on the line after its label', change('**Summary:** The grid', '**Summary:**\nThe grid'), ''],
  ['a value after a blank line is not the value', change('**Summary:** The grid', '**Summary:**\n\nThe grid'), 'Summary'],
  ['a heading, a blank line, then the value', change('**Summary:** The grid', '## Summary\n\nThe grid'), ''],
  ['a code block inside a value', change(...withAgent, '**Co-authored-by:**', '**Co-authored-by:**\n```\nx\n```\nClaude'), ''],
  ['a longer closing fence ends the block', '```\nx\n````\n' + complete + '\n```\ny\n```\n', ''],
  ['a shorter fence inside a block does not end it', change('- [ ] 2:', '````\n```\n- [x] 2:\n````\n- [ ] 2:'), ''],
  ['a second Tests label does not open the group again', complete + '\n**Tests**\n- [x] ran it by hand\n', ''],
  ['the template pasted twice, the first filled', complete + '\n' + template, ''],
  ['a task list after Author', complete.replace('\n**Co-authored-by:**\n', '') + '\n- [x] wrote the code\n- [x] ran it\n', ''],
  ['with an agent, co-author n/a', change(...withAgent, '**Co-authored-by:**', '**Co-authored-by:** n/a'), 'Co-authored-by'],
  ['UI with only a badge', change(...ui) + '\n![build](https://img.shields.io/badge/build-passing-green)\n', 'UI screenshot or video'],
];

for (const [name, body, expected] of cases)
  test(name, () => assert.strictEqual(check(body).join(', '), expected));

test('the script reads the event file and prints only the names', () => {
  const file = path.join(os.tmpdir(), `pr-description-${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ pull_request: { body: change('Closes #12', 'none') + '\nSECRET-TEXT' } }));
  const out = execFileSync(process.execPath, ['-'], { input: script, encoding: 'utf8', env: { GITHUB_EVENT_PATH: file } });
  fs.unlinkSync(file);
  assert.strictEqual(out, 'Issue\n');
});
