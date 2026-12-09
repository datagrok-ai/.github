#!/usr/bin/env node
'use strict';
// Risk tier of a change: RISK.yaml of the base branch + changed paths -> {tier, agent_merge_allowed, reasons}. See README.md.

const fs = require('fs');
const {matchesGlob} = require('path');

const LINKS = new Set(['120000', '160000']); // symlink, submodule
// Control and format characters, line separators, broken UTF-8.
const UNSAFE = /[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}�]/u;
const isUnsafePath = (p) => typeof p !== 'string' || UNSAFE.test(p) || p.split('/').some((s) => ['', '.', '..'].includes(s));
// Node's glob lets `*` and `**` skip names that start with a dot: hide those dots on both sides (\x01 is unsafe in a path).
const undot = (s) => s.replace(/(^|[/{,])\./g, '$1\x01');

// RISK.yaml: one `"glob": tier` per line, `#` comments.
function parseRisk(text) {
  if (typeof text !== 'string')
    throw new Error('no RISK.yaml');
  const rules = [];
  const seen = new Set();
  text.split('\n').forEach((line, i) => {
    const m = /^"([^"\\]+)": ([0-3])\s*(#.*)?$/.exec(line.replace(/\r$/, ''));
    if (m && !UNSAFE.test(m[1]) && !seen.has(m[1]))
      rules.push({glob: undot(m[1]), tier: Number(m[2])}), seen.add(m[1]);
    else if (!/^\s*(#.*)?$/.test(line))
      throw new Error(`RISK.yaml line ${i + 1} is not a new "glob": 0-3`);
  });
  if (rules.length === 0)
    throw new Error('RISK.yaml has no rules');
  return rules;
}

// [tier, reason]: the last matching rule wins; an unsafe path, a link or submodule, an unmatched path are tier 3.
function tierOf(rules, {path, mode}) {
  if (isUnsafePath(path))
    return [3, 'unsafe-path'];
  if (LINKS.has(mode))
    return [3, 'link-changed'];
  const rule = rules.findLast((r) => matchesGlob(undot(path), r.glob));
  return rule ? [rule.tier, null] : [3, 'unclassified-path'];
}

// changes: [{path, mode}], mode from either side when one is a link. The highest tier wins; tiers 0 and 1 into the default branch are agent-mergeable.
function decide(riskText, changes, {baseIsDefault = true, complete = true} = {}) {
  const reasons = new Set();
  let tier = 0;
  try {
    const rules = parseRisk(riskText);
    for (const change of changes) {
      const [t, reason] = tierOf(rules, change);
      tier = Math.max(tier, t);
      if (reason)
        reasons.add(reason);
    }
  } catch (e) {
    tier = 3;
    reasons.add(`risk-file-invalid: ${e.message}`);
  }
  if (!complete)
    tier = 3, reasons.add('changed-paths-incomplete');
  if (changes.length === 0)
    reasons.add('no-changes');
  if (!baseIsDefault)
    reasons.add('base-not-default');
  return {tier, agent_merge_allowed: tier <= 1 && reasons.size === 0, reasons: [...reasons]};
}

// Pull request files (REST) and trees (path -> mode) -> changes; a renamed file counts at both paths.
function changesOf(files, headTree, baseTree) {
  const mode = (p) => [headTree, baseTree].map((t) => t && t.get(p)).find((m) => LINKS.has(m));
  return files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean).map((path) => ({path, mode: mode(path)})));
}

module.exports = {decide, changesOf, parseRisk, tierOf, isUnsafePath};

// `git ls-files -s -z | node resolve.js [RISK.yaml]`: the tier of each path, then the decision.
if (require.main === module) {
  const rules = parseRisk(fs.readFileSync(process.argv[2] || 'RISK.yaml', 'utf8'));
  const changes = fs.readFileSync(0, 'utf8').split('\0').filter(Boolean).map((r) => /^(\d{6}) \S+ \d\t([\s\S]*)$/.exec(r))
    .map(([, mode, path]) => ({path, mode}));
  for (const c of changes)
    console.log(`${tierOf(rules, c).join('\t')}\t${JSON.stringify(c.path)}`);
  console.log(JSON.stringify(decide(fs.readFileSync(process.argv[2] || 'RISK.yaml', 'utf8'), changes)));
}
