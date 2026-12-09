#!/usr/bin/env node
'use strict';
// GitHub Actions side of the risk tier report, run by .github/workflows/risk-tier.yaml.
// Pull request: resolves the tier of the changed paths against RISK.yaml of the base branch, writes
// risk-tier.json, the job summary and one maintained comment. Push: checks that RISK.yaml classifies every path.
// Everything of the pull request is read through the API as data; none of its code is checked out or run.

const fs = require('fs');
const {resolve, coverage, declaredTier, loadTiers} = require('./resolve.js');

const MARKER = '<!-- datagrok-risk-tier -->';
const RISK_FILE = 'RISK.yaml';
const REVIEW_TEXT = {agent: 'a second agent', human_or_agent: 'a human or a second agent', human: 'a human'};
const api = process.env.GITHUB_API_URL || 'https://api.github.com';
const repo = process.env.GITHUB_REPOSITORY;

async function gh(url, options = {}) {
  const response = await fetch(url.startsWith('http') ? url : `${api}/repos/${repo}/${url}`, {
    method: options.method || 'GET',
    headers: {
      'authorization': `Bearer ${process.env.GITHUB_TOKEN}`,
      'accept': options.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'datagrok-risk-tier',
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (options.optional && response.status === 404)
    return undefined;
  if (!response.ok)
    throw new Error(`${options.method || 'GET'} ${url}: HTTP ${response.status}`);
  return options.raw ? response.text() : response.json();
}

async function pages(url, limit = 30) {
  const all = [];
  for (let page = 1; page <= limit; page++) {
    const items = await gh(`${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    all.push(...items);
    if (items.length < 100)
      break;
  }
  return all;
}

const riskAt = (sha) => gh(`contents/${RISK_FILE}?ref=${sha}`, {raw: true, optional: true});

// Every path of a commit, or null when GitHub truncates the tree.
async function treeAt(sha) {
  const tree = await gh(`git/trees/${sha}?recursive=1`);
  return tree.truncated ? null : tree.tree.filter((e) => e.type !== 'tree').map((e) => e.path);
}

// Text that came from the pull request, made inert for Markdown: no formatting, no mentions, no HTML.
const code = (text) => '`' + String(text).replace(/[`|<>\r\n]/g, '?').slice(0, 200) + '`';
const short = (sha) => String(sha).slice(0, 7);

function render(d) {
  const lines = [MARKER, `### Risk tier ${d.tier}: review by ${REVIEW_TEXT[d.required_review]}`, ''];
  if (d.status === 'fallback')
    lines.push(`**Treated as tier 3, the safest answer:** ${d.reasons.map(code).join(', ')}.`, '');
  lines.push(`Risk note: ${d.risk_note_required ? 'required' : 'not required'}. ` +
    `Merge by an agent without a human: ${d.agent_merge_allowed ? 'allowed' : 'not allowed'}.`);
  if (d.declared_tier === null)
    lines.push('The description declares no tier.');
  else if (d.tier_mismatch)
    lines.push(`**The description declares tier ${d.declared_tier}, the changed paths give tier ${d.tier}.**`);
  else
    lines.push(`The description declares the same tier.`);
  const groups = new Map();
  for (const p of d.paths) {
    const key = `${p.tier}|${p.pattern}`;
    if (!groups.has(key))
      groups.set(key, {...p, files: []});
    groups.get(key).files.push(p.path);
  }
  const rows = [...groups.values()].sort((a, b) => b.tier - a.tier || b.files.length - a.files.length);
  if (rows.length) {
    lines.push('', '| Tier | Owner | Rule | Paths |', '|---|---|---|---|');
    for (const g of rows.slice(0, 30)) {
      lines.push(`| ${g.tier} | ${g.owner ? code(g.owner) : 'none'} | ` +
        `${g.pattern === null ? '**unclassified**' : code(g.pattern) + (g.floor ? ' (protected path)' : '')} | ` +
        `${g.files.length}: ${g.files.slice(0, 3).map(code).join(', ')}${g.files.length > 3 ? ', ...' : ''} |`);
    }
    if (rows.length > 30)
      lines.push(`| | | | ${rows.length - 30} more rules: see the \`risk-tier\` artifact |`);
  }
  const proposed = d.proposed_risk_file;
  if (proposed) {
    lines.push('', proposed.valid
      ? `This pull request changes \`${RISK_FILE}\`: its version is valid and leaves ${proposed.unclassified_count === null ?
        'an unknown number of' : proposed.unclassified_count} paths unclassified` +
        `${proposed.unclassified.length ? ': ' + proposed.unclassified.slice(0, 10).map(code).join(', ') : ''}.`
      : `**This pull request leaves \`${RISK_FILE}\` invalid or missing:** ${code(proposed.error)}. ` +
        'Every later pull request would be treated as tier 3.');
  }
  lines.push('', `<sub>Paths are judged by \`${RISK_FILE}\` of \`${d.pull_request.base_ref.replace(/[`|<>\r\n]/g, '?')}\` ` +
    `at ${short(d.pull_request.risk_sha)}, not by the copy in this pull request. Report only. ` +
    `[How it works](https://github.com/datagrok-ai/.github/blob/main/risk/README.md)</sub>`);
  return lines.join('\n') + '\n';
}

async function pullRequest(event, tiers) {
  const number = event.pull_request.number;
  const pr = await gh(`pulls/${number}`);
  const base = await gh(`git/ref/heads/${pr.base.ref.split('/').map(encodeURIComponent).join('/')}`);
  const riskSha = base.object.sha;
  const files = await pages(`pulls/${number}/files`);
  const changes = [];
  for (const f of files) {
    changes.push({path: f.filename, change: f.status});
    if (f.previous_filename)
      changes.push({path: f.previous_filename, change: 'renamed-from'});
  }
  // The API lists at most 3000 files; a push between the two calls also shows up as a difference.
  const incomplete = files.length !== pr.changed_files;
  const decision = resolve(await riskAt(riskSha), tiers, changes, {incomplete});
  decision.declared_tier = declaredTier(pr.body);
  decision.tier_mismatch = decision.declared_tier === null ? null : decision.declared_tier !== decision.tier;
  decision.pull_request = {
    repository: repo, number, base_ref: pr.base.ref, risk_sha: riskSha, head_sha: pr.head.sha,
    changed_files: pr.changed_files, listed_files: files.length,
  };
  if (changes.some((c) => c.path === RISK_FILE)) {
    const proposed = {valid: true, error: null, unclassified_count: null, unclassified: []};
    try {
      const text = await riskAt(pr.head.sha);
      const tree = await treeAt(pr.head.sha);
      const missing = coverage(text, tiers, tree || []);
      if (tree) {
        proposed.unclassified_count = missing.length;
        proposed.unclassified = missing.slice(0, 50);
      }
    } catch (e) {
      proposed.valid = false;
      proposed.error = e.message;
    }
    decision.proposed_risk_file = proposed;
  }
  fs.writeFileSync('risk-tier.json', JSON.stringify(decision, null, 2) + '\n');
  const {paths: _paths, ...summary} = decision;
  summary.unclassified = summary.unclassified.slice(0, 50);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `tier=${decision.tier}\nagent_merge_allowed=${decision.agent_merge_allowed}\n` +
    `decision=${JSON.stringify(summary)}\n`);
  const body = render(decision);
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
  if (decision.tier_mismatch)
    console.log(`::warning title=Risk tier::The description declares tier ${decision.declared_tier}, the changed paths give tier ${decision.tier}`);
  console.log(`Risk tier ${decision.tier} (${decision.status}), ${files.length} files, RISK.yaml at ${riskSha}`);
  try {
    const comments = await pages(`issues/${number}/comments`);
    const own = comments.find((c) => c.user.login === 'github-actions[bot]' && c.body.startsWith(MARKER));
    if (own && own.body === body)
      console.log(`Comment ${own.id} is up to date`);
    else if (own)
      await gh(`issues/comments/${own.id}`, {method: 'PATCH', body: {body}});
    else
      await gh(`issues/${number}/comments`, {method: 'POST', body: {body}});
  } catch (e) {
    // A read-only token (pull request from a fork or from Dependabot): the summary and the artifact still carry the report.
    console.log(`::notice title=Risk tier::Comment not written (${e.message}); the report is in the job summary`);
  }
}

async function push(tiers) {
  const sha = process.env.GITHUB_SHA;
  let problem = null;
  let missing = [];
  try {
    const tree = await treeAt(sha);
    if (!tree)
      problem = 'the list of files is too long for the API: run the check on a checkout';
    else
      missing = coverage(await riskAt(sha), tiers, tree);
  } catch (e) {
    problem = e.message;
  }
  if (!problem && missing.length === 0) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${RISK_FILE} classifies every path.\n`);
    return 0;
  }
  const text = problem ? `${RISK_FILE}: ${problem}` : `${missing.length} paths are not classified in ${RISK_FILE}`;
  console.log(`::error title=Risk tier coverage::${text.replace(/[\r\n]/g, ' ')}`);
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    `**${text}**\n\n${missing.slice(0, 200).map((p) => `- ${code(p)}`).join('\n')}\n`);
  return 1;
}

async function main() {
  const tiers = loadTiers();
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  if (event.pull_request) {
    try {
      await pullRequest(event, tiers);
    } catch (e) {
      // Report only: an error here must not turn the pull request red. No decision is published, and no decision means tier 3.
      console.log(`::warning title=Risk tier::Not computed: ${String(e.message).replace(/[\r\n]/g, ' ')}`);
      fs.appendFileSync(process.env.GITHUB_OUTPUT, 'tier=3\nagent_merge_allowed=false\n');
    }
    return 0;
  }
  return push(tiers);
}

module.exports = {render};

if (require.main === module)
  main().then((exitCode) => process.exitCode = exitCode);
