// Says which fields of .github/pull_request_template.md a pull request description leaves empty.
// Usage: node pr-description.js <event.json>. Prints one line of fixed names, empty when complete.
// The description is untrusted text: it is matched against patterns and never printed.
const FIELDS = ['Issue', 'Summary', 'Changelog', 'Risk note', 'Co-authored-by'];
const GROUPS = ['Risk tier', 'Tests', 'Touches', 'Author'];
const MEDIA = [
  /<video\b/i, /user-attachments\/assets\//, /github\.com\/[^\s)]+\/assets\//, // uploads
  /https?:\/\/(www\.)?(loom\.com|youtube\.com|youtu\.be|vimeo\.com)\//i, // video hosts
];
const IMAGE = /!\[[^\]]*\]\(([^)\s]+)|<img\b[^>]*\bsrc=["']?([^"'\s>]+)/gi;

const hasText = (s) => /[\p{L}\p{N}]/u.test(s);
// The value without a leading "none" or "n/a": what is left is the reason.
const beyondNone = (s) => s.replace(/[`*_]/g, '').trim().replace(/^(none|n\/a|na|no)(?![\p{L}\p{N}])/iu, '');

function check(body) {
  // Only closed comments are dropped: an unclosed `<!--` is text.
  const text = String(body || '').replace(/\r/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const value = {}, ticks = {}, seen = new Set();
  let field = null, group = null;
  for (const line of text.split('\n')) {
    const label = /^\*\*([^*:]+)(:?)\*\*:?[ \t]*(.*)$/.exec(line);
    const name = label && label[1].trim();
    const known = label && (FIELDS.includes(name) || GROUPS.includes(name));
    if (/^#{1,6}\s/.test(line) || (label && (known || group))) {
      // A heading or the next label ends a group; a label that repeats does not open it again.
      field = group = null;
      if (known && !seen.has(name)) {
        seen.add(name);
        if (FIELDS.includes(name)) value[field = name] = label[3];
        else ticks[group = name] = [];
      }
      continue;
    }
    const box = /^\s*[-*+] \[([ xX])\]\s*(.*)$/.exec(line);
    if (box) {
      field = null;
      if (group && box[1] !== ' ') ticks[group].push(box[2]);
    } else if (!line.trim()) field = null; // a value may go on to the next lines, up to a blank one
    else if (field) value[field] += ' ' + line;
  }
  const filled = (name) => hasText(value[name] || '');
  const reasoned = (name) => hasText(beyondNone(value[name] || ''));
  const count = (name) => (ticks[name] || []).length;
  const ticked = (name, pattern) => (ticks[name] || []).some((item) => pattern.test(item));
  const media = MEDIA.some((pattern) => pattern.test(text)) ||
    [...text.matchAll(IMAGE)].some((m) => !/badge|shields\.io/i.test(m[1] || m[2]));
  const none = ticks.Tests && ticks.Tests.find((item) => /^None\b/i.test(item));

  const missing = [];
  if (!reasoned('Issue')) missing.push('Issue');
  if (!filled('Summary')) missing.push('Summary');
  if (!filled('Changelog')) missing.push('Changelog');
  if (count('Risk tier') !== 1) missing.push('Risk tier (tick one)');
  if (ticked('Risk tier', /^3/) && !reasoned('Risk note')) missing.push('Risk note (tier 3)');
  if (count('Tests') !== 1) missing.push('Tests (tick one)');
  if (none !== undefined && !hasText(beyondNone(none.replace(/^None\b[\s,]*(because)?[\s:]*/i, ''))))
    missing.push('Tests (the reason for none)');
  if (ticked('Touches', /^UI/) && !media) missing.push('UI screenshot or video');
  if (count('Author') !== 1) missing.push('Author (tick one)');
  // Provenance: whenever an agent took part, the description names it.
  if (ticked('Author', /AI agent/i) && !reasoned('Co-authored-by')) missing.push('Co-authored-by');
  return missing;
}

module.exports = { check };
if (require.main === module) {
  const event = JSON.parse(require('fs').readFileSync(process.argv[2], 'utf8'));
  console.log(check(event.pull_request && event.pull_request.body).join(', '));
}
