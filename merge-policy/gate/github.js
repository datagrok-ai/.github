'use strict';
// Reads one pull request through the API, as data: nothing of it is checked out or run.

const {latestReviews} = require('./decide.js');
const {resolve, loadTiers} = require('../../risk/resolve.js');
const {changesOf} = require('../../risk/pr.js');

const POLICY_FILE = '.github/merge-policy.json';
const WORKFLOW_TOKEN = {login: 'github-actions[bot]', id: 41898282};
const api = process.env.GITHUB_API_URL || 'https://api.github.com';

function client(repo, token) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo)) || !token)
    throw new Error('bad repository name or no token');
  async function gh(url, options = {}) {
    const response = await fetch(url.startsWith('https://') ? url : `${api}/repos/${repo}${url ? '/' : ''}${url}`, {
      method: options.method || 'GET',
      headers: {authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'datagrok-merge-policy',
        accept: options.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json'},
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    if (options.optional && response.status === 404)
      return undefined;
    if (!response.ok)
      throw new Error(`${options.method || 'GET'} ${url.replace(/\?.*/, '')}: HTTP ${response.status}`);
    return options.raw ? response.text() : response.json();
  }
  // Every page, or `complete: false` past `limit` pages.
  async function pages(url, pick = (x) => x, limit = 30) {
    const items = [];
    for (let page = 1; page <= limit; page++) {
      const batch = pick(await gh(`${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`));
      if (!Array.isArray(batch))
        throw new Error(`GET ${url}: not a list`);
      items.push(...batch);
      if (batch.length < 100)
        return {complete: true, items};
    }
    return {complete: false, items};
  }
  return {repo, gh, pages};
}

const user = (u) => u && Number.isInteger(u.id) ? {login: u.login, id: u.id, type: u.type} : null;

// The resolver's decision on the changed files with their modes, so a link or submodule is tier 3.
function riskOf(riskText, files, headTree, baseTree, changedFiles) {
  const {changes, count} = changesOf(files.items, headTree, baseTree);
  return resolve(riskText, loadTiers(), changes, {incomplete: !files.complete || count !== changedFiles,
    fallback: headTree && baseTree ? [] : ['file-modes-unknown']});
}

async function treeAt(c, sha) {
  const tree = await c.gh(`git/trees/${sha}?recursive=1`);
  return tree.truncated ? null : new Map(tree.tree.filter((e) => e.type !== 'tree').map((e) => [e.path, e.mode]));
}

function coAuthors(message) {
  return [...String(message || '').matchAll(/^co-authored-by:[ \t]*.*?[ \t]*<([^<>\s]+@[^<>\s]+)>[ \t]*$/gim)]
    .map((m) => ({email: m[1].toLowerCase()}));
}

// A noreply address names its account; any other is looked up among the repository's commits.
async function accountOf(c, email, cache) {
  if (!cache.has(email)) {
    const m = /^(?:(\d+)\+)?([a-z0-9-]+(?:\[bot\])?)@users\.noreply\.github\.com$/i.exec(email);
    let found = null;
    if (m) {
      const u = await c.gh(`${api}/users/${encodeURIComponent(m[2])}`, {optional: true});
      found = u && (!m[1] || String(u.id) === m[1]) ? user(u) : null;
    }
    else {
      const commits = await c.gh(`commits?author=${encodeURIComponent(email)}&per_page=1`);
      found = commits[0] ? user(commits[0].author) : null;
    }
    cache.set(email, found);
  }
  return cache.get(email);
}

// The input of decide(). A failed read lands in `errors`, which blocks. `onHead(pr)` runs before anything else is read.
async function collect(c, number, options = {}) {
  const errors = [];
  const attempt = async (what, f) => {
    try {
      await f();
    }
    catch (e) {
      errors.push(`${what}: ${e.message}`);
    }
  };
  const pr = await c.gh(`pulls/${number}`);
  if (options.onHead)
    await options.onHead(pr);
  const repository = await c.gh('');
  const head = pr.head.sha;
  const input = {
    repository: c.repo, default_branch: repository.default_branch, mode: options.mode, kill_switch: options.killSwitch === true,
    expected_head_sha: options.expectedHeadSha || null,
    pull_request: {
      number: pr.number, state: pr.state, draft: pr.draft === true, author: user(pr.user), merged_by: user(pr.merged_by),
      merged_at: pr.merged_at, title: pr.title, body: pr.body || '', base_ref: pr.base.ref,
      base_repository: pr.base.repo.full_name, head_sha: head, head_repository: pr.head.repo ? pr.head.repo.full_name : null,
      changed_files: pr.changed_files, additions: pr.additions, deletions: pr.deletions,
    },
    base_sha: null, policy_text: undefined, risk: null, permissions: {}, errors, dismissals: {complete: false, items: []},
    commits: {complete: false, items: []}, reviews: {complete: false, items: []}, checks: {complete: false, runs: [], statuses: []},
  };

  // RISK.yaml and the policy come from the base branch (for the audit: as it was just before the merge).
  await attempt('base branch', async () => input.base_sha = options.baseSha ||
    (await c.gh(`git/ref/heads/${pr.base.ref.split('/').map(encodeURIComponent).join('/')}`)).object.sha);
  if (input.base_sha) {
    await attempt('policy', async () => input.policy_text = await c.gh(`contents/${POLICY_FILE}?ref=${input.base_sha}`, {raw: true, optional: true}));
    await attempt('risk', async () => {
      const riskText = await c.gh(`contents/RISK.yaml?ref=${input.base_sha}`, {raw: true, optional: true});
      const files = await c.pages(`pulls/${number}/files`);
      input.risk = riskOf(riskText, files, await treeAt(c, head), await treeAt(c, pr.base.sha), pr.changed_files);
    });
  }

  await attempt('commits', async () => {
    const commits = await c.pages(`pulls/${number}/commits`, undefined, 3);
    const items = commits.items.map((x) => ({
      sha: x.sha, author: user(x.author), committer: user(x.committer), co_authors: coAuthors(x.commit.message),
      author_email: x.commit.author && x.commit.author.email, committer_email: x.commit.committer && x.commit.committer.email,
    }));
    if (new Set(items.flatMap((x) => x.co_authors.map((a) => a.email))).size > 20)
      throw new Error('more than 20 co-author addresses');
    const cache = new Map();
    for (const a of items.flatMap((x) => x.co_authors))
      a.user = await accountOf(c, a.email, cache);
    input.commits = {complete: commits.complete && commits.items.length === pr.commits, items};
  });

  await attempt('reviews', async () => {
    const reviews = await c.pages(`pulls/${number}/reviews`);
    input.reviews = {complete: reviews.complete, items: reviews.items.map((x) => ({id: x.id, user: user(x.user), state: x.state,
      commit_id: x.commit_id}))};
    // Who dismissed which review, and what it was: the reviews API only says DISMISSED.
    const timeline = await c.pages(`issues/${number}/timeline`, undefined, 10);
    input.dismissals = {complete: timeline.complete, items: timeline.items.filter((e) => e.event === 'review_dismissed' &&
      e.dismissed_review).map((e) => ({review_id: e.dismissed_review.review_id, state: String(e.dismissed_review.state || ''),
      actor: user(e.actor)}))};
    const people = new Set([...latestReviews(input.reviews.items).map((x) => x.user), ...input.dismissals.items.map((x) => x.actor)]
      .filter((u) => u && u.type === 'User').map((u) => u.login));
    if (people.size > 50)
      throw new Error('too many reviewers');
    for (const login of people)
      input.permissions[login] = (await c.gh(`collaborators/${encodeURIComponent(login)}/permission`)).permission;
  });

  await attempt('checks', async () => {
    let total = 0;
    const runs = await c.pages(`commits/${head}/check-runs?filter=latest`, (x) => (total = x.total_count, x.check_runs));
    const statuses = await c.pages(`commits/${head}/status`, (x) => x.statuses);
    input.checks = {complete: runs.complete && statuses.complete && runs.items.length === total,
      runs: runs.items.map((x) => ({name: x.name, status: x.status, conclusion: x.conclusion, app_id: x.app ? x.app.id : null})),
      statuses: statuses.items.map((x) => ({context: x.context, state: x.state}))};
  });

  // The lists may describe two commits if the pull request moved meanwhile.
  let after = null;
  await attempt('pull request', async () => after = await c.gh(`pulls/${number}`));
  input.head_sha_after = after ? after.head.sha : null;
  input.base_ref_after = after ? after.base.ref : null;
  return input;
}

// Latest status of a context on a commit, optionally only those created by `before` (an ISO time).
async function lastStatus(c, sha, context, before) {
  const statuses = await c.pages(`commits/${sha}/statuses`, undefined, 10);
  return statuses.items.find((s) => s.context === context && (!before || Date.parse(s.created_at) <= Date.parse(before)));
}

// Posts unless this account's last status there already says the same.
async function postStatus(c, sha, status, targetUrl, self) {
  const last = await lastStatus(c, sha, status.context);
  if (last && last.creator && last.creator.id === self.id && last.state === status.state && last.description === status.description)
    return false;
  await c.gh(`statuses/${sha}`, {method: 'POST', body: {...status, target_url: targetUrl}});
  return true;
}

module.exports = {POLICY_FILE, WORKFLOW_TOKEN, client, collect, riskOf, lastStatus, postStatus};
