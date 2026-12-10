#!/usr/bin/env node
'use strict';
// Risk tier of the pull request in GITHUB_EVENT_PATH, read through the API only: step outputs and the job summary.

const fs = require('fs');
const {decide, changesOf} = require('./resolve.js');

const api = `${process.env.GITHUB_API_URL || 'https://api.github.com'}/repos/${process.env.GITHUB_REPOSITORY}/`;

async function gh(url, raw = false) {
  const response = await fetch(api + url, {
    headers: {authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: `application/vnd.github${raw ? '.raw' : ''}+json`},
    signal: AbortSignal.timeout(20000),
  });
  if (raw && response.status === 404)
    return undefined;
  if (!response.ok)
    throw new Error(`GET ${url}: HTTP ${response.status}`);
  return raw ? response.text() : response.json();
}

// Path -> mode, or null when the tree is truncated.
const treeAt = async (sha) => {
  const tree = await gh(`git/trees/${sha}?recursive=1`);
  return tree.truncated ? null : new Map(tree.tree.map((e) => [e.path, e.mode]));
};

async function main() {
  const {number} = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request;
  const pr = await gh(`pulls/${number}`);
  const files = [];
  for (let page = 1, more = true; more && page <= 30; page++) {
    const items = await gh(`pulls/${number}/files?per_page=100&page=${page}`);
    files.push(...items);
    more = items.length === 100;
  }
  const [riskText, headTree, baseTree] = await Promise.all([gh(`contents/RISK.yaml?ref=${pr.base.sha}`, true), treeAt(pr.head.sha), treeAt(pr.base.sha)]);
  const d = decide(riskText, changesOf(files, headTree, baseTree), {
    baseIsDefault: pr.base.ref === pr.base.repo.default_branch,
    complete: files.length === pr.changed_files && headTree !== null && baseTree !== null,
  });
  // Tier 3 needs text on the template's `**Risk note:**` line, comments aside.
  const note = /^\*\*Risk note:\*\*(.*)$/mi.exec(String(pr.body || '').replace(/\r/g, '').replace(/<!--[\s\S]*?-->/g, ''));
  const noteMissing = d.tier === 3 && !/\w/.test(note ? note[1] : '');
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `tier=${d.tier}\nagent_merge_allowed=${d.agent_merge_allowed}\nhead_sha=${pr.head.sha}\ndecision=${JSON.stringify(d)}\n` +
    `risk_note_missing=${noteMissing}\n`);
  // Reasons are fixed words; an error message is cut to one plain line.
  const reasons = d.reasons.map((r) => '`' + r.replace(/[^\w .:"/-]/g, '?').slice(0, 120) + '`').join(', ') || 'none';
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Risk tier ${d.tier}\n\nFor ${pr.head.sha.slice(0, 7)}, ${files.length} files, ` +
    `RISK.yaml of the base at ${pr.base.sha.slice(0, 7)}. Agent merge: ${d.agent_merge_allowed ? 'allowed' : 'not allowed'}. Reasons: ${reasons}.\n`);
  console.log(JSON.stringify(d));
}

main().catch((e) => console.log(`::warning title=Risk tier::Not computed, treated as tier 3: ${String(e.message).replace(/[\r\n]/g, ' ')}`));
