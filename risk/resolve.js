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
const RULE_KEYS = ['path', 'tier', 'owner', 'review', 'agent_merge', 'note'];

function loadTiers(file) {
  return JSON.parse(fs.readFileSync(file || path.join(__dirname, 'tiers.json'), 'utf8'));
}

// `*` matches inside one path segment, a `**` segment matches any number of segments.
// Patterns are anchored at the repository root and case-sensitive; nothing else is special.
function globToRegExp(glob) {
  if (typeof glob !== 'string' || glob === '' || /[\\?\[\]{}!\n\r]/.test(glob) || /^\/|\/$|\/\//.test(glob))
    throw new Error(`bad path pattern ${JSON.stringify(glob)}`);
  const segments = glob.split('/');
  if (segments.includes('**') && segments.every((s) => /^\*+$/.test(s)))
    throw new Error(`pattern ${JSON.stringify(glob)} matches everything: classify each top-level area`);
  return new RegExp('^' + segments.map((segment, i) => {
    const last = i === segments.length - 1;
    if (segment === '**')
      return last ? '.+' : '(?:[^/]+/)*';
    if (segment.includes('**'))
      throw new Error(`bad path pattern ${JSON.stringify(glob)}: ** must be a whole segment`);
    return segment.replace(/[.+^$()|]/g, '\\$&').replace(/\*/g, '[^/]*') + (last ? '' : '/');
  }).join('') + '$');
}

// RISK.yaml is JSON, which is also YAML, plus whole-line `#` comments.
function parseRisk(text, tiers) {
  if (typeof text !== 'string')
    throw new Error('RISK.yaml is missing');
  const json = text.replace(/^﻿/, '').split('\n').map((line) => /^\s*#/.test(line) ? '' : line).join('\n');
  let doc;
  try {
    doc = JSON.parse(json);
  } catch (e) {
    throw new Error(`RISK.yaml is not valid JSON: ${e.message}`);
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc))
    throw new Error('RISK.yaml must be an object');
  const extra = Object.keys(doc).filter((k) => k !== 'version' && k !== 'rules');
  if (extra.length)
    throw new Error(`unknown key ${extra[0]}`);
  if (doc.version !== SCHEMA)
    throw new Error(`version must be ${SCHEMA}`);
  if (!Array.isArray(doc.rules) || doc.rules.length === 0)
    throw new Error('rules must be a non-empty list');
  const seen = new Set();
  return doc.rules.map((rule, i) => {
    const at = `rule ${i + 1}`;
    if (rule === null || typeof rule !== 'object' || Array.isArray(rule))
      throw new Error(`${at} must be an object`);
    const unknown = Object.keys(rule).filter((k) => !RULE_KEYS.includes(k));
    if (unknown.length)
      throw new Error(`${at}: unknown key ${unknown[0]}`);
    let regexp;
    try {
      regexp = globToRegExp(rule.path);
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
    return {
      index: i + 1, pattern: rule.path, regexp, tier: tier ? rule.tier : null, owner: rule.owner || null,
      review: tier && (rule.review || tier.review), agent_merge: tier && (rule.agent_merge === false ? false : tier.agent_merge),
    };
  });
}

const protectedRegExps = PROTECTED.map(globToRegExp);

// The tier of a path comes from the last matching rule that gives a tier, its owner from the last
// matching rule that gives an owner: the order of the rules is the only precedence.
function matchPath(rules, tiers, file) {
  let rule = null;
  let owner = null;
  for (const candidate of rules) {
    if (!candidate.regexp.test(file))
      continue;
    if (candidate.tier !== null)
      rule = candidate;
    if (candidate.owner !== null)
      owner = candidate.owner;
  }
  const top = tiers[TOP_TIER];
  if (!rule)
    return {tier: TOP_TIER, owner, pattern: null, rule: null, floor: false, review: top.review, agent_merge: false};
  const floor = rule.tier < TOP_TIER && protectedRegExps.some((r) => r.test(file));
  return {
    tier: floor ? TOP_TIER : rule.tier, owner, pattern: rule.pattern, rule: rule.index, floor,
    review: floor ? top.review : rule.review, agent_merge: floor ? false : rule.agent_merge,
  };
}

// changes: paths, or {path, change}. A rename is two entries: the new path and the old one.
// options.incomplete: the list of changes could not be obtained in full.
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
  const seen = new Set();
  const paths = [];
  for (const entry of changes) {
    const change = typeof entry === 'string' ? {path: entry} : entry;
    if (typeof change.path !== 'string' || change.path === '' || seen.has(change.path))
      continue;
    seen.add(change.path);
    const m = matchPath(rules, tiers, change.path);
    paths.push({path: change.path, change: change.change || 'modified', tier: m.tier, owner: m.owner,
      pattern: m.pattern, rule: m.rule, floor: m.floor, review: m.review, agent_merge: m.agent_merge});
  }
  const unclassified = paths.filter((p) => p.pattern === null).map((p) => p.path);
  if (unclassified.length && !reasons.some((r) => r.startsWith('risk-file-invalid')))
    reasons.push('unclassified-paths');
  const fallback = reasons.length > 0;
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
    reasons,
    tier,
    required_review: review,
    risk_note_required: tiers[tier].risk_note,
    agent_implement_allowed: tiers[tier].agent_implement,
    agent_merge_allowed: !fallback && tiers[tier].agent_merge && paths.every((p) => p.agent_merge),
    owners,
    tiers: counts,
    unclassified,
    paths: paths.map(({review: _r, agent_merge: _m, ...p}) => p),
  };
}

// Tracked paths left without a tier or without an owner. Throws when RISK.yaml is invalid.
function coverage(riskText, tiers, files) {
  const rules = parseRisk(riskText, tiers);
  return files.filter((f) => {
    if (f === '')
      return false;
    const m = matchPath(rules, tiers, f);
    return m.pattern === null || m.owner === null;
  });
}

// The tier ticked in the pull request description (organization template); null unless exactly one is ticked.
function declaredTier(body) {
  const lines = String(body || '').replace(/<!--[\s\S]*?(-->|$)/g, '').replace(/\r/g, '').split('\n');
  const ticked = [];
  let inGroup = false;
  for (const line of lines) {
    if (/^\*\*Risk tier\*\*/.test(line))
      inGroup = true;
    else if (/^\s*$/.test(line) || /^#/.test(line) || /^\*\*/.test(line))
      inGroup = false;
    else if (inGroup && /^\s*[-*] \[[xX]\]/.test(line))
      ticked.push(line.replace(/^\s*[-*] \[[xX]\]\s*/, ''));
  }
  return ticked.length === 1 && /^[0-3]\b/.test(ticked[0]) ? Number(ticked[0][0]) : null;
}

function readPaths(file, nul) {
  const text = fs.readFileSync(file === '-' ? 0 : file, 'utf8');
  return text.split(nul ? '\0' : '\n').map((s) => nul ? s : s.replace(/\r$/, '')).filter((s) => s !== '');
}

function main(argv) {
  const args = {risk: 'RISK.yaml', paths: '-'};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--coverage' || a === '-z')
      args[a.replace(/^-+/, '')] = true;
    else if (['--risk', '--tiers', '--paths'].includes(a) && i + 1 < argv.length)
      args[a.slice(2)] = argv[++i];
    else {
      console.error('Usage: resolve.js [--coverage] [--risk RISK.yaml] [--tiers tiers.json] [--paths FILE|-] [-z]\n' +
        'Paths: one per line, or NUL-separated with -z (git diff --name-only -z, git ls-files -z).\n' +
        'Default: prints the decision as JSON, exit 0. --coverage: lists unclassified paths, exit 1 if there are any.');
      return 2;
    }
  }
  const tiers = loadTiers(args.tiers);
  const riskText = fs.existsSync(args.risk) ? fs.readFileSync(args.risk, 'utf8') : undefined;
  const paths = readPaths(args.paths, args.z);
  if (!args.coverage) {
    console.log(JSON.stringify(resolve(riskText, tiers, paths), null, 2));
    return 0;
  }
  let missing;
  try {
    missing = coverage(riskText, tiers, paths);
  } catch (e) {
    console.error(e.message);
    return 1;
  }
  for (const p of missing)
    console.log(p);
  console.error(`${missing.length} of ${paths.length} paths unclassified`);
  return missing.length ? 1 : 0;
}

module.exports = {SCHEMA, PROTECTED, loadTiers, globToRegExp, parseRisk, resolve, coverage, declaredTier};

if (require.main === module)
  process.exitCode = main(process.argv.slice(2));
