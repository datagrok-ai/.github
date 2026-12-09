#!/usr/bin/env node
'use strict';
// Risk tier resolver: RISK.yaml + changed paths -> decision (JSON). No dependencies.
// Schema, precedence and the output contract: README.md next to this file.

const fs = require('fs');
const path = require('path');

const SCHEMA = 1;
const TOP_TIER = 3;
const REVIEWS = ['agent', 'human_or_agent', 'human']; // weakest to strictest
// Paths that decide the tier itself: never below the top tier, whatever RISK.yaml says.
const PROTECTED = ['.github/**', 'RISK.yaml'];
const OWNER = /^@[A-Za-z0-9][A-Za-z0-9-]*(\/[A-Za-z0-9._-]+)?$/;
const TOP_KEYS = ['version', 'rules', 'samples'];
const RULE_KEYS = ['path', 'tier', 'owner', 'review', 'agent_merge', 'note', 'owner_note'];
const SAMPLE_KEYS = ['path', 'min_tier', 'agent_merge', 'note'];
// A file larger than this is refused, so that reading it always takes a bounded time.
const LIMITS = {bytes: 1 << 20, rules: 2000, samples: 500, pattern: 256};
// Control and format characters (line ends, bidi marks, zero width), line and paragraph separators, broken
// UTF-8: a path with one of these cannot be shown or matched safely, and no real path has them.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}�]/u;
const LINK_MODES = {'120000': 'symlink', '160000': 'submodule'};

function loadTiers(file) {
  return JSON.parse(fs.readFileSync(file || path.join(__dirname, 'tiers.json'), 'utf8'));
}

const isUnsafePath = (file) => UNSAFE.test(file) || file.split('/').some((s) => s === '' || s === '.' || s === '..');

// `*` matches inside one path segment, a `**` segment matches any number of segments.
// Patterns are anchored at the repository root and case-sensitive; nothing else is special.
// Returns the segments of the pattern: a string with `*`, ANY (`**`, zero or more segments) or ONE (any one
// segment). A trailing `**` needs at least one segment: ONE, ANY.
const ANY = Symbol('**');
const ONE = Symbol('one segment');
function compileGlob(glob) {
  if (typeof glob !== 'string' || glob === '' || glob.length > LIMITS.pattern || /[\\?\[\]{}!]/.test(glob) ||
      UNSAFE.test(glob) || /^\/|\/$|\/\//.test(glob))
    throw new Error(`bad path pattern ${JSON.stringify(glob)}`);
  const segments = glob.split('/');
  if (segments.includes('**') && segments.every((s) => /^\*+$/.test(s)))
    throw new Error(`pattern ${JSON.stringify(glob)} matches everything: classify each top-level area`);
  const compiled = [];
  segments.forEach((segment, i) => {
    if (segment !== '**' && segment.includes('**'))
      throw new Error(`bad path pattern ${JSON.stringify(glob)}: ** must be a whole segment`);
    if (segment !== '**')
      compiled.push(segment);
    else if (i === segments.length - 1)
      compiled.push(ONE, ANY);
    else if (compiled[compiled.length - 1] !== ANY)
      compiled.push(ANY);
  });
  return compiled;
}

// Both matchers below walk the text once and go back only to the last wildcard: time is at most
// (length of the pattern) x (length of the text), whatever the pattern. No regular expression is built.
function matchSegment(pattern, text) {
  if (!pattern.includes('*'))
    return pattern === text;
  let p = 0, t = 0, star = -1, mark = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] !== '*' && pattern[p] === text[t]) {
      p++; t++;
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++; mark = t;
    } else if (star >= 0) {
      p = star + 1; t = ++mark;
    } else
      return false;
  }
  while (pattern[p] === '*')
    p++;
  return p === pattern.length;
}

function matchGlob(compiled, file) {
  const parts = file.split('/');
  let p = 0, t = 0, star = -1, mark = 0;
  while (t < parts.length) {
    if (p < compiled.length && compiled[p] !== ANY && (compiled[p] === ONE || matchSegment(compiled[p], parts[t]))) {
      p++; t++;
    } else if (p < compiled.length && compiled[p] === ANY) {
      star = p++; mark = t;
    } else if (star >= 0) {
      p = star + 1; t = ++mark;
    } else
      return false;
  }
  while (compiled[p] === ANY)
    p++;
  return p === compiled.length;
}

// Kept for callers of the first version: an object with test(), not a regular expression.
function globToRegExp(glob) {
  const compiled = compileGlob(glob);
  return {test: (file) => matchGlob(compiled, file)};
}

// JSON.parse keeps the last of two equal keys and says nothing: a second "tier" would win unseen.
// Runs on text that JSON.parse has accepted.
function duplicateKey(json) {
  const stack = [];
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    const top = stack[stack.length - 1];
    if (c === '{')
      stack.push({keys: new Set(), key: true});
    else if (c === '[')
      stack.push(null);
    else if (c === '}' || c === ']')
      stack.pop();
    else if (c === ',' && top)
      top.key = true;
    else if (c === '"') {
      let end = i + 1;
      while (json[end] !== '"')
        end += json[end] === '\\' ? 2 : 1;
      if (top && top.key) {
        const key = JSON.parse(json.slice(i, end + 1));
        if (top.keys.has(key))
          return key;
        top.keys.add(key);
        top.key = false;
      }
      i = end;
    }
  }
  return null;
}

function check(object, at, keys) {
  if (object === null || typeof object !== 'object' || Array.isArray(object))
    throw new Error(`${at} must be an object`);
  const unknown = Object.keys(object).filter((k) => !keys.includes(k));
  if (unknown.length)
    throw new Error(`${at}: unknown key ${unknown[0]}`);
}

// RISK.yaml is JSON, which is also YAML, plus whole-line `#` comments.
function parseRisk(text, tiers) {
  if (typeof text !== 'string')
    throw new Error('RISK.yaml is missing');
  if (text.length > LIMITS.bytes)
    throw new Error('RISK.yaml is too large');
  const json = text.replace(/^﻿/, '').split('\n').map((line) => /^\s*#/.test(line) ? '' : line).join('\n');
  let doc;
  try {
    doc = JSON.parse(json);
  } catch (e) {
    throw new Error(`RISK.yaml is not valid JSON: ${e.message}`);
  }
  const repeated = duplicateKey(json);
  if (repeated !== null)
    throw new Error(`key ${JSON.stringify(repeated)} is repeated in one object`);
  check(doc, 'RISK.yaml', TOP_KEYS);
  if (doc.version !== SCHEMA)
    throw new Error(`version must be ${SCHEMA}`);
  if (!Array.isArray(doc.rules) || doc.rules.length === 0 || doc.rules.length > LIMITS.rules)
    throw new Error(`rules must be a list of 1 to ${LIMITS.rules}`);
  const seen = new Set();
  const rules = doc.rules.map((rule, i) => {
    const at = `rule ${i + 1}`;
    check(rule, at, RULE_KEYS);
    let glob;
    try {
      glob = compileGlob(rule.path);
    } catch (e) {
      throw new Error(`${at}: ${e.message}`);
    }
    if (seen.has(rule.path))
      throw new Error(`${at}: pattern ${rule.path} is repeated`);
    seen.add(rule.path);
    const tier = rule.tier === undefined ? null : tiers[rule.tier];
    if (rule.tier === undefined && rule.owner === undefined)
      throw new Error(`${at}: needs a tier, an owner or both`);
    if (rule.tier !== undefined && (!Number.isInteger(rule.tier) || !tier))
      throw new Error(`${at}: tier must be one of ${Object.keys(tiers).join(', ')}`);
    if (rule.owner !== undefined && (typeof rule.owner !== 'string' || !OWNER.test(rule.owner)))
      throw new Error(`${at}: owner must be @login or @org/team`);
    if ((rule.review !== undefined || rule.agent_merge !== undefined) && !tier)
      throw new Error(`${at}: review and agent_merge go with a tier`);
    // An override may only tighten what the tier asks for.
    if (rule.review !== undefined && REVIEWS.indexOf(rule.review) < REVIEWS.indexOf(tier.review))
      throw new Error(`${at}: review must be ${REVIEWS.slice(REVIEWS.indexOf(tier.review)).join(' or ')}`);
    if (rule.agent_merge !== undefined && rule.agent_merge !== false)
      throw new Error(`${at}: agent_merge can only be false`);
    if (rule.note !== undefined && typeof rule.note !== 'string')
      throw new Error(`${at}: note must be text`);
    if (rule.owner_note !== undefined && (typeof rule.owner_note !== 'string' || rule.owner_note.trim() === '' || rule.owner === undefined))
      throw new Error(`${at}: owner_note must be text and goes with an owner`);
    const first = rule.path.split('/')[0];
    return {
      index: i + 1, pattern: rule.path, glob, regexp: {test: (file) => matchGlob(glob, file)},
      // A pattern that is not tied to one top-level name (`**/*.md`, `*/README.md`) only refines: see matchPath.
      refines: first.includes('*') && rule.path.includes('/'),
      tier: tier ? rule.tier : null, owner: rule.owner || null, note: rule.note || null, owner_note: rule.owner_note || null,
      review: tier && (rule.review || tier.review), agent_merge: tier && (rule.agent_merge === false ? false : tier.agent_merge),
    };
  });
  // Samples: paths that must never fall below a tier. A file whose rules break one of them is invalid as a whole.
  if (doc.samples !== undefined && (!Array.isArray(doc.samples) || doc.samples.length > LIMITS.samples))
    throw new Error(`samples must be a list of at most ${LIMITS.samples}`);
  (doc.samples || []).forEach((sample, i) => {
    const at = `sample ${i + 1}`;
    check(sample, at, SAMPLE_KEYS);
    if (typeof sample.path !== 'string' || sample.path === '' || isUnsafePath(sample.path))
      throw new Error(`${at}: path must be a path`);
    if (!Number.isInteger(sample.min_tier) || !tiers[sample.min_tier])
      throw new Error(`${at}: min_tier must be one of ${Object.keys(tiers).join(', ')}`);
    if (sample.agent_merge !== undefined && sample.agent_merge !== false)
      throw new Error(`${at}: agent_merge can only be false`);
    if (sample.note !== undefined && typeof sample.note !== 'string')
      throw new Error(`${at}: note must be text`);
    const m = matchPath(rules, tiers, sample.path);
    if (m.tier < sample.min_tier)
      throw new Error(`${at}: ${sample.path} is tier ${m.tier} by rule ${m.rule} (${m.pattern}), must be at least ${sample.min_tier}`);
    if (sample.agent_merge === false && m.agent_merge)
      throw new Error(`${at}: ${sample.path} may be merged by an agent by rule ${m.rule} (${m.pattern}), must not`);
  });
  return rules;
}

const protectedGlobs = PROTECTED.map(compileGlob);

class BudgetError extends Error {}
let ticks = 0;

// The tier of a path comes from the last matching rule that gives a tier, its owner from the last
// matching rule that gives an owner: the order of the rules is the only precedence.
// A path is classified when a rule tied to its top-level name matches it, and it gets a tier and an owner.
// Anything else is tier 3, and `fallback` says why.
function matchPath(rules, tiers, file, options = {}) {
  const top = tiers[TOP_TIER];
  const forced = (fallback, m = {}) => ({tier: TOP_TIER, owner: m.owner || null, pattern: m.pattern || null,
    rule: m.rule || null, floor: false, fallback, review: top.review, agent_merge: false});
  if (isUnsafePath(file))
    return forced('unsafe-path');
  let rule = null;
  let owner = null;
  let anchored = false;
  for (const candidate of rules) {
    if (options.deadline && (++ticks & 127) === 0 && Date.now() > options.deadline)
      throw new BudgetError('time budget exceeded');
    if (!matchGlob(candidate.glob, file))
      continue;
    anchored = anchored || !candidate.refines;
    if (candidate.tier !== null)
      rule = candidate;
    if (candidate.owner !== null)
      owner = candidate.owner;
  }
  if (!rule || !anchored)
    return forced('unclassified-paths', {owner});
  const matched = {owner, pattern: rule.pattern, rule: rule.index};
  if (!owner)
    return forced('no-owner', matched);
  // A symbolic link or a submodule pointer is not the content its path promises.
  if (LINK_MODES[options.mode])
    return forced('link-changed', matched);
  const floor = rule.tier < TOP_TIER && protectedGlobs.some((g) => matchGlob(g, file));
  return {
    ...matched, tier: floor ? TOP_TIER : rule.tier, floor, fallback: null,
    review: floor ? top.review : rule.review, agent_merge: floor ? false : rule.agent_merge,
  };
}

// changes: paths, or {path, change, mode}. A rename is two entries: the new path and the old one.
// options.incomplete: the list of changes could not be obtained in full.
// options.fallback: more reasons to give the safest answer; options.block: reasons that only forbid a merge by an agent.
// options.deadline: Date.now() value after which the work stops with an error.
function resolve(riskText, tiers, changes, options = {}) {
  const reasons = [];
  let rules = [];
  try {
    rules = parseRisk(riskText, tiers);
  } catch (e) {
    reasons.push(`risk-file-invalid: ${e.message}`);
  }
  if (options.incomplete)
    reasons.push('changed-paths-incomplete');
  reasons.push(...(options.fallback || []));
  // A path listed more than once (a file that became a link is `removed`, then `added`) is one entry: the
  // stricter of the two answers, so a link on either side counts.
  const byPath = new Map();
  const paths = [];
  for (const entry of changes) {
    const change = typeof entry === 'string' ? {path: entry} : entry;
    if (typeof change.path !== 'string' || change.path === '')
      continue;
    const m = matchPath(rules, tiers, change.path, {mode: change.mode, deadline: options.deadline});
    const p = {path: change.path, change: change.change || 'modified', tier: m.tier, owner: m.owner,
      pattern: m.pattern, rule: m.rule, floor: m.floor, fallback: m.fallback, review: m.review, agent_merge: m.agent_merge};
    const earlier = byPath.get(change.path);
    if (!earlier) {
      byPath.set(change.path, p);
      paths.push(p);
    } else {
      const change2 = earlier.change === p.change ? p.change : 'modified';
      if (p.tier > earlier.tier || (p.tier === earlier.tier && p.fallback && !earlier.fallback))
        Object.assign(earlier, p);
      earlier.change = change2;
      earlier.agent_merge = earlier.agent_merge && p.agent_merge;
    }
  }
  const unclassified = paths.filter((p) => p.fallback === 'unclassified-paths').map((p) => p.path);
  if (!reasons.some((r) => r.startsWith('risk-file-invalid'))) {
    for (const reason of ['unsafe-path', 'unclassified-paths', 'no-owner', 'link-changed']) {
      if (paths.some((p) => p.fallback === reason))
        reasons.push(reason);
    }
  }
  const fallback = reasons.length > 0;
  // Reasons that leave the tier as computed and only forbid a merge by an agent.
  const block = [...(options.block || [])];
  if (paths.length === 0)
    block.push('no-changes');
  const tier = fallback ? TOP_TIER : paths.reduce((max, p) => Math.max(max, p.tier), 0);
  const counts = {};
  for (const p of paths)
    counts[p.tier] = (counts[p.tier] || 0) + 1;
  const review = fallback ? tiers[TOP_TIER].review
    : paths.reduce((max, p) => REVIEWS.indexOf(p.review) > REVIEWS.indexOf(max) ? p.review : max, tiers[tier].review);
  const owners = [...new Set(paths.slice().sort((a, b) => b.tier - a.tier).map((p) => p.owner).filter(Boolean))];
  return {
    schema: SCHEMA,
    status: fallback ? 'fallback' : 'ok',
    reasons: [...reasons, ...block],
    tier,
    required_review: review,
    risk_note_required: tiers[tier].risk_note,
    agent_implement_allowed: tiers[tier].agent_implement,
    agent_merge_allowed: !fallback && block.length === 0 && tiers[tier].agent_merge && paths.every((p) => p.agent_merge),
    owners,
    tiers: counts,
    unclassified,
    paths: paths.map(({review: _r, agent_merge: _m, ...p}) => p),
  };
}

// Tracked paths that a pull request could not change below tier 3 for lack of a rule: no tier, no owner,
// or a path that is not safe to match. Throws when RISK.yaml is invalid.
function coverage(riskText, tiers, files, options = {}) {
  const rules = parseRisk(riskText, tiers);
  return files.filter((f) => f !== '' && matchPath(rules, tiers, f, {deadline: options.deadline}).fallback !== null);
}

// The owner-giving rules in the order a first-match reader wants them: last rule first.
function ownerRules(riskText, tiers) {
  return parseRisk(riskText, tiers).filter((r) => r.owner !== null).reverse()
    .map((r) => ({pattern: r.pattern, owner: r.owner, note: r.note, owner_note: r.owner_note}));
}

// The owner RISK.yaml gives to each path, with the owner_note of the rule that gave it.
function ownersOf(riskText, tiers, files) {
  const rules = parseRisk(riskText, tiers);
  return files.map((file) => {
    const rule = rules.filter((r) => r.owner !== null && matchGlob(r.glob, file)).pop();
    return {path: file, owner: rule ? rule.owner : null, pattern: rule ? rule.pattern : null, owner_note: rule ? rule.owner_note : null};
  });
}

// The tier ticked in the pull request description (organization template); null unless exactly one is ticked.
function declaredTier(body) {
  const lines = String(body || '').replace(/<!--[\s\S]*?(-->|$)/g, '').replace(/\r/g, '').split('\n');
  const ticked = [];
  let inGroup = false;
  let boxes = 0;
  for (const line of lines) {
    if (/^\*\*Risk tier\*\*/.test(line)) {
      inGroup = true;
      boxes = 0;
    } else if (inGroup && /^\s*[-*] \[[ xX]\]/.test(line)) {
      boxes++;
      if (/^\s*[-*] \[[xX]\]/.test(line))
        ticked.push(line.replace(/^\s*[-*] \[[xX]\]\s*/, ''));
    } else if (!/^\s*$/.test(line) || boxes > 0)
      inGroup = false; // blank lines are fine between the heading and the first box
  }
  return ticked.length === 1 && /^[0-3]\b/.test(ticked[0]) ? Number(ticked[0][0]) : null;
}

// Paths from a file or stdin: one per line, NUL-separated with -z, `git ls-files -s` records with -s,
// `git diff --raw -z` records with --raw. Returns {path, change, mode}.
function readChanges(file, args) {
  const text = fs.readFileSync(file === '-' ? 0 : file, 'utf8');
  const nul = args.z || args.raw;
  const records = text.split(nul ? '\0' : '\n').map((s) => nul ? s : s.replace(/\r$/, '')).filter((s) => s !== '');
  if (args.raw) {
    // :oldmode newmode oldsha newsha status NUL path NUL [path NUL for a rename or a copy]
    const changes = [];
    for (let i = 0; i < records.length; i++) {
      const meta = /^:(\d{6}) (\d{6}) \S+ \S+ ([A-Z])\d*$/.exec(records[i]);
      if (!meta)
        throw new Error(`not a git diff --raw -z record: ${JSON.stringify(records[i].slice(0, 80))}`);
      const [, oldMode, newMode, status] = meta;
      if (status === 'R' || status === 'C') {
        changes.push({path: records[++i], change: status === 'R' ? 'renamed-from' : 'copied-from', mode: oldMode});
        changes.push({path: records[++i], change: status === 'R' ? 'renamed' : 'added', mode: newMode});
      } else {
        // A link on either side counts: a link replaced by a file, and a file replaced by a link.
        const mode = LINK_MODES[newMode] ? newMode : LINK_MODES[oldMode] ? oldMode : newMode;
        changes.push({path: records[++i], change: {A: 'added', D: 'removed'}[status] || 'modified', mode});
      }
    }
    return changes;
  }
  if (args.s) {
    return records.map((record) => {
      const meta = /^(\d{6}) \S+ \d\t([\s\S]+)$/.exec(record);
      if (!meta)
        throw new Error(`not a git ls-files -s record: ${JSON.stringify(record.slice(0, 80))}`);
      return {path: meta[2], mode: meta[1]};
    });
  }
  return records.map((p) => ({path: p}));
}

const USAGE = 'Usage: resolve.js [--coverage] [--risk RISK.yaml] [--tiers tiers.json] [--paths FILE|-] [-z] [-s] [--raw] [--allow-empty]\n' +
  'Paths: one per line, or NUL-separated with -z (git diff --name-only -z, git ls-files -z).\n' +
  '  -s: git ls-files -s records, --raw: git diff --raw -z records; both carry the file mode, which shows links.\n' +
  'Default: prints the decision as JSON, exit 0. --coverage: lists unclassified paths, exit 1 if there are any.\n' +
  'No paths at all is an error (exit 1) unless --allow-empty: an empty list is usually a command that failed upstream.';

function main(argv) {
  const args = {risk: 'RISK.yaml', paths: '-'};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--coverage', '-z', '-s', '--raw', '--allow-empty'].includes(a))
      args[a.replace(/^-+/, '')] = true;
    else if (['--risk', '--tiers', '--paths'].includes(a) && i + 1 < argv.length)
      args[a.slice(2)] = argv[++i];
    else {
      console.error(USAGE);
      return 2;
    }
  }
  const tiers = loadTiers(args.tiers);
  const riskText = fs.existsSync(args.risk) ? fs.readFileSync(args.risk, 'utf8') : undefined;
  let changes;
  try {
    changes = readChanges(args.paths, args);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  if (changes.length === 0 && !args['allow-empty']) {
    console.error('No paths given. Pass --allow-empty if that is expected.');
    return 1;
  }
  if (!args.coverage) {
    console.log(JSON.stringify(resolve(riskText, tiers, changes), null, 2));
    return 0;
  }
  let missing;
  try {
    missing = coverage(riskText, tiers, changes.map((c) => c.path));
  } catch (e) {
    console.error(e.message);
    return 1;
  }
  for (const p of missing)
    console.log(p);
  const links = changes.filter((c) => LINK_MODES[c.mode]);
  if (links.length)
    console.error(`${links.length} links (tier 3 when changed): ${links.slice(0, 20).map((c) => JSON.stringify(c.path)).join(', ')}`);
  console.error(`${missing.length} of ${changes.length} paths unclassified`);
  return missing.length ? 1 : 0;
}

module.exports = {SCHEMA, PROTECTED, LIMITS, LINK_MODES, BudgetError, loadTiers, compileGlob, matchGlob, globToRegExp, isUnsafePath,
  parseRisk, matchPath, resolve, coverage, ownerRules, ownersOf, declaredTier};

if (require.main === module)
  process.exitCode = main(process.argv.slice(2));
