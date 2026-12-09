#!/usr/bin/env node
'use strict';
// GitHub Actions side of the risk tier report, run by .github/workflows/risk-tier.yaml on a pull request.
// Resolves the tier of the changed paths against RISK.yaml of the base branch, writes risk-tier.json, the job
// summary and one maintained comment.
// Everything of the pull request is read through the API as data; none of its code is checked out or run.

const fs = require('fs');
const {resolve, coverage, declaredTier, loadTiers, BudgetError, LINK_MODES} = require('./resolve.js');

const MARKER = '<!-- datagrok-risk-tier -->';
const RISK_FILE = 'RISK.yaml';
const REVIEW_TEXT = {agent: 'a second agent', human_or_agent: 'a human or a second agent', human: 'a human'};
// The whole report, and the check of the RISK.yaml a pull request proposes, each stop after this long.
const BUDGET_MS = 30000;
const PROPOSED_BUDGET_MS = 5000;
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
    signal: AbortSignal.timeout(20000),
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

// Path -> file mode for every file of a commit, or null when GitHub truncates the tree.
async function treeAt(sha) {
  const tree = await gh(`git/trees/${sha}?recursive=1`);
  return tree.truncated ? null : new Map(tree.tree.filter((e) => e.type !== 'tree').map((e) => [e.path, e.mode]));
}

// Text that came from the pull request, made inert for Markdown: no formatting, no mentions, no HTML, one line.
const inert = (text) => String(text).replace(/[`|<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, '?').slice(0, 200);
const code = (text) => '`' + inert(text) + '`';
const short = (sha) => String(sha).slice(0, 7);

function render(d) {
  const pr = d.pull_request;
  const lines = [MARKER, `### Risk tier ${d.tier}: review by ${REVIEW_TEXT[d.required_review]}`, '',
    `For ${code(short(pr.head_sha))} on ${code(pr.base_ref)}. A later commit needs a later report.`, ''];
  if (d.status === 'fallback')
    lines.push(`**Treated as tier 3, the safest answer:** ${d.reasons.map(code).join(', ')}.`, '');
  if (d.base_is_default === false) {
    lines.push(`**${code(pr.base_ref)} is not the default branch (${code(pr.default_branch)}):** its ` +
      `\`${RISK_FILE}\` is not the reviewed one, so no merge by an agent.`, '');
  }
  lines.push(`Risk note: ${d.risk_note_required ? 'required' : 'not required'}. ` +
    `Merge by an agent without a human: ${d.agent_merge_allowed ? 'allowed' : 'not allowed'}.`);
  if (d.declared_tier === null)
    lines.push('The description declares no tier.');
  else if (d.tier_mismatch)
    lines.push(`**The description declares tier ${d.declared_tier}, the changed paths give tier ${d.tier}.**`);
  else
    lines.push(`The description declares the same tier.`);
  if (d.paths.length === 0)
    lines.push('The pull request changes no files.');
  const groups = new Map();
  for (const p of d.paths) {
    const key = JSON.stringify([p.tier, p.pattern, p.owner, p.fallback]);
    if (!groups.has(key))
      groups.set(key, {...p, files: []});
    groups.get(key).files.push(p.path);
  }
  const rows = [...groups.values()].sort((a, b) => b.tier - a.tier || b.files.length - a.files.length);
  if (rows.length) {
    lines.push('', '| Tier | Owner | Rule | Paths |', '|---|---|---|---|');
    for (const g of rows.slice(0, 30)) {
      const rule = g.fallback === 'unclassified-paths' ? '**unclassified**'
        : (g.pattern === null ? '' : code(g.pattern)) + (g.floor ? ' (protected path)' : '') +
          (g.fallback ? ` **${g.fallback}**` : '');
      lines.push(`| ${g.tier} | ${g.owner ? code(g.owner) : 'none'} | ${rule} | ` +
        `${g.files.length}: ${g.files.slice(0, 3).map(code).join(', ')}${g.files.length > 3 ? ', ...' : ''} |`);
    }
    if (rows.length > 30)
      lines.push(`| | | | ${rows.length - 30} more rows: see the \`risk-tier\` artifact |`);
  }
  const proposed = d.proposed_risk_file;
  if (proposed) {
    lines.push('', proposed.valid === null
      ? `This pull request changes \`${RISK_FILE}\`: its version was not checked (${code(proposed.error)}).`
      : proposed.valid
        ? `This pull request changes \`${RISK_FILE}\`: its version is valid and leaves ${proposed.unclassified_count === null ?
          'an unknown number of' : proposed.unclassified_count} paths unclassified` +
          `${proposed.unclassified.length ? ': ' + proposed.unclassified.slice(0, 10).map(code).join(', ') : ''}.`
        : `**This pull request leaves \`${RISK_FILE}\` invalid or missing:** ${code(proposed.error)}. ` +
          'Every later pull request would be treated as tier 3.');
  }
  lines.push('', `<sub>Paths are judged by \`${RISK_FILE}\` of ${code(pr.base_ref)} ` +
    `at ${short(pr.risk_sha)}, not by the copy in this pull request. Report only. ` +
    `[How it works](https://github.com/datagrok-ai/.github/blob/main/risk/README.md)</sub>`);
  return lines.join('\n') + '\n';
}

// The RISK.yaml a pull request proposes: valid or not, and what it leaves unclassified. `valid` stays null when
// the check itself could not run: that is not the file's fault.
async function checkProposed(sha, tree, tiers) {
  const proposed = {valid: null, error: null, unclassified_count: null, unclassified: []};
  let text;
  try {
    text = await riskAt(sha);
  } catch (e) {
    proposed.error = `could not read it: ${e.message}`;
    return proposed;
  }
  try {
    const missing = coverage(text, tiers, tree ? [...tree.keys()] : [], {deadline: Date.now() + PROPOSED_BUDGET_MS});
    proposed.valid = true;
    if (tree) {
      proposed.unclassified_count = missing.length;
      proposed.unclassified = missing.slice(0, 50);
    }
  } catch (e) {
    if (e instanceof BudgetError)
      proposed.error = `it took more than ${PROPOSED_BUDGET_MS / 1000} s to check`;
    else {
      proposed.valid = false;
      proposed.error = e.message;
    }
  }
  return proposed;
}

// The files of a pull request, as the API lists them, -> changes with file modes, and the number of distinct
// files. A file that changes type (a file into a link) is listed twice, `removed` then `added`, and counts once.
// The mode is looked up in both trees, as `git diff --raw` gives both: a link on either side counts.
function changesOf(files, headTree, baseTree) {
  const modeOf = (file) => {
    const modes = [headTree && headTree.get(file), baseTree && baseTree.get(file)];
    return modes.find((m) => LINK_MODES[m]) || modes.find((m) => m !== undefined);
  };
  const changes = [];
  for (const f of files) {
    changes.push({path: f.filename, change: f.status, mode: modeOf(f.filename)});
    if (f.previous_filename)
      changes.push({path: f.previous_filename, change: 'renamed-from', mode: modeOf(f.previous_filename)});
  }
  return {changes, count: new Set(files.map((f) => f.filename)).size};
}

async function pullRequest(event, tiers) {
  const deadline = Date.now() + BUDGET_MS;
  const number = event.pull_request.number;
  const pr = await gh(`pulls/${number}`);
  const base = await gh(`git/ref/heads/${pr.base.ref.split('/').map(encodeURIComponent).join('/')}`);
  const riskSha = base.object.sha;
  const riskText = await riskAt(riskSha);
  const files = await pages(`pulls/${number}/files`);
  // File modes show symbolic links and submodules; the list of files does not carry them.
  const headTree = await treeAt(pr.head.sha);
  const baseTree = await treeAt(pr.base.sha);
  const {changes, count} = changesOf(files, headTree, baseTree);
  // The decision is for the head and the base it was computed from: if either moved meanwhile, there is none.
  const now = await gh(`pulls/${number}`);
  const fallback = [];
  if (now.head.sha !== pr.head.sha || now.base.sha !== pr.base.sha || now.base.ref !== pr.base.ref)
    fallback.push('inputs-changed');
  if (!headTree || !baseTree)
    fallback.push('file-modes-unknown');
  // The API lists at most 3000 files.
  const incomplete = count !== pr.changed_files;
  const defaultBranch = pr.base.repo.default_branch;
  const baseIsDefault = pr.base.ref === defaultBranch;
  // A branch other than the default one can carry any RISK.yaml: whoever can push a branch can write it.
  const decision = resolve(riskText, tiers, changes, {incomplete, fallback, deadline, block: baseIsDefault ? [] : ['base-not-default']});
  decision.base_is_default = baseIsDefault;
  decision.declared_tier = declaredTier(pr.body);
  decision.tier_mismatch = decision.declared_tier === null ? null : decision.declared_tier !== decision.tier;
  decision.pull_request = {
    repository: repo, number, base_ref: pr.base.ref, default_branch: defaultBranch, base_sha: pr.base.sha,
    risk_sha: riskSha, head_sha: pr.head.sha, changed_files: pr.changed_files, listed_files: files.length,
  };
  if (changes.some((c) => c.path === RISK_FILE))
    decision.proposed_risk_file = await checkProposed(pr.head.sha, headTree, tiers);
  fs.writeFileSync('risk-tier.json', JSON.stringify(decision, null, 2) + '\n');
  const {paths: _paths, ...summary} = decision;
  summary.unclassified = summary.unclassified.slice(0, 50);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `tier=${decision.tier}\nagent_merge_allowed=${decision.agent_merge_allowed}\n` +
    `head_sha=${pr.head.sha}\ndecision=${JSON.stringify(summary)}\ncomputed=true\n`);
  const body = render(decision);
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
  if (decision.tier_mismatch)
    console.log(`::warning title=Risk tier::The description declares tier ${decision.declared_tier}, the changed paths give tier ${decision.tier}`);
  console.log(`Risk tier ${decision.tier} (${decision.status}${decision.reasons.length ? ': ' + decision.reasons.map(inert).join(', ') : ''}), ` +
    `${files.length} files, head ${pr.head.sha}, RISK.yaml at ${riskSha}`);
  try {
    const comments = await pages(`issues/${number}/comments`);
    const own = comments.find((c) => c.user && c.user.login === 'github-actions[bot]' && String(c.body).startsWith(MARKER));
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

async function main() {
  const tiers = loadTiers();
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  if (!event.pull_request) {
    console.log('::error title=Risk tier::Not a pull request event');
    return 1;
  }
  try {
    await pullRequest(event, tiers);
  } catch (e) {
    // Report only: an error here must not turn the pull request red. Nothing is written to the outputs, the
    // workflow gives tier 3 for them and rewrites the comment: no decision means tier 3.
    console.log(`::warning title=Risk tier::Not computed: ${String(e.message).replace(/[\r\n]/g, ' ')}`);
    fs.rmSync('risk-tier.json', {force: true});
  }
  return 0;
}

module.exports = {render, inert, changesOf};

if (require.main === module)
  main().then((exitCode) => process.exitCode = exitCode);
