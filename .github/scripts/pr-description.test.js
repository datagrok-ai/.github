// Tests the script inside ../workflows/pr-description.yaml. Run: node --test .github/scripts/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// The script is the heredoc between `<<'JS'` and `JS` in the workflow.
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
const tier3 = ['- [x] 1:', '- [ ] 1:', '- [ ] 3:', '- [x] 3:'];
const none = ['- [x] Added', '- [ ] Added', '- [ ] None, because:'];
const ui = ['- [ ] UI,', '- [x] UI,'];
const withAgent = ['- [x] Human\n', '- [ ] Human\n', '- [ ] Human with', '- [x] Human with'];
const agent = ['- [x] Human\n', '- [ ] Human\n', '- [ ] AI agent', '- [x] AI agent'];
const everything = 'Issue, Summary, Changelog, Risk tier (tick one), Tests (tick one), Author (tick one)';

const cases = [
  // The scenarios run on the pull requests so far
  ['complete', complete, ''],
  ['empty body', '', everything],
  ['no body', null, everything],
  ['the template untouched', template, everything],
  ['two tiers ticked', change('- [ ] 2:', '- [x] 2:'), 'Risk tier (tick one)'],
  ['no author ticked', change('- [x] Human\n', '- [ ] Human\n'), 'Author (tick one)'],
  ['two test boxes ticked', change('- [ ] Existing', '- [x] Existing'), 'Tests (tick one)'],
  ['ticks below the template are not counted', complete + '\nTo do:\n- [x] one\n- [x] two\n', ''],
  ['tier 3 without a risk note', change(...tier3), 'Risk note (tier 3)'],
  ['tier 3 with a risk note', change(...tier3, '**Risk note:**', '**Risk note:** a failed migration; ran on a copy'), ''],
  ['UI without a picture', change(...ui), 'UI screenshot or video'],
  ['with an agent, no co-author', change(...withAgent), 'Co-authored-by'],
  ['tier 3, UI and an agent, nothing added', change(...tier3, ...ui, ...withAgent),
    'Risk note (tier 3), UI screenshot or video, Co-authored-by'],
  ['tests: none without a reason', change(...none, '- [x] None, because:'), 'Tests (the reason for none)'],
  ['tests: none with a reason', change(...none, '- [x] None, because: a typo in a comment'), ''],
  ['issue: none without a reason', change('Closes #12', 'none'), 'Issue'],
  ['issue: none with a reason', change('Closes #12', 'none: a typo'), ''],
  ['tier written as a word', change('- [x] 1: plugins, non-core packages', 'one'), 'Risk tier (tick one)'],
  ['Windows line ends', complete.replace(/\n/g, '\r\n'), ''],
  ['indented boxes, other bullets', change('- [x] 1:', '  * [X] 1:'), ''],

  // Blank lines
  ['a blank line between a label and its boxes', complete.replace(/(\*\*(Risk tier|Tests|Touches|Author)\*\*)\n/g, '$1\n\n'), ''],
  ['blank lines between the boxes', change('- [x] 1: plugins, non-core packages\n', '\n- [x] 1: plugins, non-core packages\n\n'), ''],

  // A value on the next line
  ['a value on the line after its label', change('**Summary:** The grid', '**Summary:**\nThe grid'), ''],
  ['a value after a blank line is not the value', change('**Summary:** The grid', '**Summary:**\n\nThe grid'), 'Summary'],
  ['text below an empty last field is not its value', change(...withAgent) + '\nMore about the change.\n', 'Co-authored-by'],

  // Comments
  ['an unclosed comment mark is text', change('after a filter.', 'after a filter, see the `<!--` case.'), ''],
  ['a comment in a field is not a value', change('Closes #12', '<!-- `Closes #N` -->'), 'Issue'],
  ['a ticked box inside a comment is not counted', change('- [ ] 2:', '<!-- - [x] 2: -->'), ''],

  // Labels in free text
  ['a second Tests label does not open the group again', complete + '\n**Tests**\n- [x] ran it by hand\n', ''],
  ['a second Author label does not open the group again', change(...withAgent, '**Co-authored-by:**', '**Co-authored-by:** Claude') + '\n**Author**\n- [x] Human\n', ''],
  ['a heading ends a group', change('- [x] Human\n', '- [ ] Human\n') + '\n## Notes\n- [x] Human\n', 'Author (tick one)'],
  ['another bold label ends a group', change('**Author**\n', '**Author**\n**Note** see below\n'), 'Author (tick one)'],
  ['a bold line inside a value stays in it', change('**Summary:** The grid', '**Summary:**\n**Grid** the grid'), ''],

  // Provenance
  ['an agent alone, no co-author', change(...agent), 'Co-authored-by'],
  ['an agent alone, named', change(...agent, '**Co-authored-by:**', '**Co-authored-by:** Claude (autofix)'), ''],
  ['with an agent, named', change(...withAgent, '**Co-authored-by:**', '**Co-authored-by:** Claude'), ''],
  ['with an agent, named on the next line', change(...withAgent, '**Co-authored-by:**', '**Co-authored-by:**\nClaude'), ''],
  ['with an agent, co-author n/a', change(...withAgent, '**Co-authored-by:**', '**Co-authored-by:** n/a'), 'Co-authored-by'],
  ['a human needs no co-author', complete, ''],

  // none, `none`, n/a
  ['issue: none in backticks', change('Closes #12', '`none`'), 'Issue'],
  ['issue: None.', change('Closes #12', 'None.'), 'Issue'],
  ['issue: n/a', change('Closes #12', 'n/a'), 'Issue'],
  ['issue: N/A in bold', change('Closes #12', '**N/A**'), 'Issue'],
  ['issue: none in backticks with a reason', change('Closes #12', '`none`, a typo in the docs'), ''],
  ['issue: a word that starts with no', change('Closes #12', 'Notebooks crash, #12'), ''],
  ['tests: none because n/a', change(...none, '- [x] None, because: n/a'), 'Tests (the reason for none)'],
  ['tests: none because `none`', change(...none, '- [x] None, because: `none`'), 'Tests (the reason for none)'],
  ['tier 3 with a risk note of none', change(...tier3, '**Risk note:**', '**Risk note:** none'), 'Risk note (tier 3)'],
  ['changelog: none is an answer', change('Grid: sort order survives filtering', '`none`'), ''],
  ['summary of punctuation only', change('The grid keeps its sort order after a filter.', '...'), 'Summary'],

  // Screenshot or video for UI
  ['UI with a pasted image', change(...ui) + '\n![before](https://github.com/user-attachments/assets/1b2c)\n', ''],
  ['UI with an img tag', change(...ui) + '\n<img width="400" src="https://example.com/shot.png">\n', ''],
  ['UI with an uploaded video', change(...ui) + '\nhttps://github.com/user-attachments/assets/9f8e7d\n', ''],
  ['UI with an older upload link', change(...ui) + '\nhttps://github.com/datagrok-ai/public/assets/123/9f8e7d\n', ''],
  ['UI with a video tag', change(...ui) + '\n<video src="https://example.com/a.mp4"></video>\n', ''],
  ['UI with a Loom link', change(...ui) + '\nhttps://www.loom.com/share/0123abcd\n', ''],
  ['UI with a YouTube link', change(...ui) + '\n[demo](https://youtu.be/abc123)\n', ''],
  ['UI with only a badge', change(...ui) + '\n![build](https://img.shields.io/badge/build-passing-green)\n', 'UI screenshot or video'],
  ['UI with only a workflow badge', change(...ui) + '\n![ci](https://github.com/o/r/actions/workflows/ci.yaml/badge.svg)\n', 'UI screenshot or video'],
  ['UI with only a link to a page', change(...ui) + '\nhttps://example.com/page\n', 'UI screenshot or video'],
  ['a picture without UI ticked is fine', complete + '\n![x](https://example.com/x.png)\n', ''],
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
