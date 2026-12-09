#!/usr/bin/env node
'use strict';
// --check: package.json authors vs RISK.yaml owners. --emit: owner rules for autofix cfg/owners.json.

const fs = require('fs');
const path = require('path');
const {loadTiers, ownerRules, ownersOf} = require('./resolve.js');

// authors.json: e-mail or name -> login; null: not a person.
function loginOf(author, authors) {
  const text = typeof author === 'string' ? author : author && typeof author === 'object' ? `${author.name || ''} <${author.email || ''}>` : '';
  const email = (/<([^<>]+)>/.exec(text) || /(\S+@\S+)/.exec(text) || [])[1];
  const name = text.replace(/<[^<>]*>/, '').trim();
  for (const key of [email && email.toLowerCase(), name]) {
    if (key && Object.prototype.hasOwnProperty.call(authors, key))
      return {known: true, login: authors[key], text};
  }
  return {known: false, login: null, text};
}

function check(riskText, tiers, manifests, authors) {
  const problems = [];
  const owners = ownersOf(riskText, tiers, manifests.map((m) => m.path));
  manifests.forEach((manifest, i) => {
    const author = loginOf(manifest.author, authors);
    if (author.text.trim() === '' || author.text.trim() === '<>')
      return;
    if (!author.known) {
      problems.push(`${manifest.path}: author ${JSON.stringify(author.text)} is not in authors.json`);
      return;
    }
    const {owner, pattern, owner_note: ownerNote} = owners[i];
    if (author.login === null || owner === `@${author.login}`)
      return;
    const dir = path.posix.dirname(manifest.path);
    const explained = ownerNote && pattern !== null && pattern.startsWith(dir + '/');
    if (!explained)
      problems.push(`${manifest.path}: author is @${author.login}, RISK.yaml says ${owner} (${pattern}). ` +
        `Make them agree, or say why not in the "owner_note" of a rule for ${dir}/**`);
  });
  return problems;
}

function emit(riskText, tiers, prefix, people) {
  const keyOf = (owner) => {
    const login = owner.slice(1);
    const key = people && Object.keys(people).find((k) => people[k].github === login);
    return key || login;
  };
  return ownerRules(riskText, tiers).map((r) => ({pattern: prefix + r.pattern, owner: keyOf(r.owner)}));
}

function main(argv) {
  const args = {risk: 'RISK.yaml', authors: path.join(__dirname, 'authors.json'), prefix: ''};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check' || a === '--emit')
      args.mode = a.slice(2);
    else if (['--risk', '--authors', '--prefix', '--people'].includes(a) && i + 1 < argv.length)
      args[a.slice(2)] = argv[++i];
    else
      args.mode = undefined, i = argv.length;
  }
  if (!args.mode) {
    console.error('Usage: git ls-files -z | owners.js --check [--risk RISK.yaml] [--authors authors.json]   (in the repository root)\n' +
      '       owners.js --emit [--risk RISK.yaml] [--prefix public/] [--people owners.json]');
    return 2;
  }
  const tiers = loadTiers();
  const riskText = fs.readFileSync(args.risk, 'utf8');
  if (args.mode === 'emit') {
    const people = args.people ? JSON.parse(fs.readFileSync(args.people, 'utf8')).people : null;
    console.log(JSON.stringify(emit(riskText, tiers, args.prefix, people), null, 2));
    return 0;
  }
  const tracked = fs.readFileSync(0, 'utf8').split('\0').filter(Boolean);
  if (tracked.length === 0) {
    console.error('No paths given: pass `git ls-files -z`.');
    return 1;
  }
  const files = tracked.filter((f) => path.posix.basename(f) === 'package.json');
  const manifests = [];
  for (const file of files) {
    try {
      manifests.push({path: file, author: JSON.parse(fs.readFileSync(file, 'utf8')).author});
    } catch (e) {
      // Invalid JSON is a fixture; a missing file is a broken checkout.
      if (e.code)
        throw e;
    }
  }
  let problems;
  try {
    problems = check(riskText, tiers, manifests, JSON.parse(fs.readFileSync(args.authors, 'utf8')));
  } catch (e) {
    console.error(e.message);
    return 1;
  }
  for (const p of problems)
    console.log(p);
  console.error(`${problems.length} problems in ${manifests.length} manifests`);
  return problems.length ? 1 : 0;
}

module.exports = {loginOf, check, emit};

if (require.main === module)
  process.exitCode = main(process.argv.slice(2));
