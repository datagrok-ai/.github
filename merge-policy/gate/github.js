'use strict';
// GitHub side of the gate: reads everything about one pull request through the API, as data.
// Nothing of the pull request is checked out or run. The only code executed is this repository's.

const fs = require('fs');
const os = require('os');
const path = require('path');
const {execFileSync} = require('child_process');
const {latestReviews} = require('./decide.js');

const POLICY_FILE = '.github/merge-policy.json';
const RISK_FILE = 'RISK.yaml';
const RESOLVER = path.join(__dirname, '..', '..', 'risk', 'resolve.js');
const api = process.env.GITHUB_API_URL || 'https://api.github.com';

function client(repo, token) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo)))
    throw new Error('bad repository name');
  if (!token)
    throw new Error('no token');
  async function gh(url, options = {}) {
    const response = await fetch(url.startsWith("https://") ? url : `${api}/repos/${repo}${url ? "/" : ""}${url}`, {
      method: options.method || 'GET',
      headers: {
        'authorization': `Bearer ${token}`,
        'accept': options.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'datagrok-merge-policy',
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    // GitHub's clock, for "was this status posted after my evaluation started".
    const date = Date.parse(response.headers.get('date') || '');
    if (!Number.isNaN(date))
      self.serverTime = date;
    if (options.optional && response.status === 404)
      return undefined;
    if (!response.ok)
      throw new Error(`${options.method || 'GET'} ${url.replace(/\?.*/, '')}: HTTP ${response.status}`);
    return options.raw ? response.text() : response.json();
  }
  // Every page, or `complete: false` when the list is longer than `limit` pages.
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
  const self = {repo, gh, pages, serverTime: null};
  return self;
}

const user = (u) => u && Number.isInteger(u.id) ? {login: u.login, id: u.id, type: u.type} : null;

// The risk decision, from the resolver's command line: its documented interface.
function resolveRisk(riskText, paths) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-policy-'));
  try {
    const file = path.join(dir, RISK_FILE);
    if (riskText !== undefined)
      fs.writeFileSync(file, riskText);
    // No changed files is a decision too (`no-changes`, tier 3), not an error of the resolver.
    const out = execFileSync(process.execPath, [RESOLVER, '--risk', file, '--paths', '-', '-z', '--allow-empty'],
      {input: paths.join('\0'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
    return JSON.parse(out);
  }
  finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

// `Co-authored-by:` trailers of a commit message: name and address.
function coAuthors(message) {
  const out = [];
  for (const m of String(message || '').matchAll(/^co-authored-by:[ \t]*(.*?)[ \t]*<([^<>\s]+@[^<>\s]+)>[ \t]*$/gim))
    out.push({name: m[1].slice(0, 100), email: m[2].toLowerCase()});
  return out;
}

// The account behind an address: a GitHub noreply address names it; any other address is looked up among the
// repository's commits. null when no account has it.
async function accountOf(c, email, cache) {
  if (cache.has(email))
    return cache.get(email);
  let found = null;
  const m = /^(?:(\d+)\+)?([a-z0-9-]+(?:\[bot\])?)@users\.noreply\.github\.com$/i.exec(email);
  if (m) {
    const u = await c.gh(`${api}/users/${encodeURIComponent(m[2])}`, {optional: true});
    found = u && (!m[1] || String(u.id) === m[1]) ? user(u) : null;
  }
  else {
    const commits = await c.gh(`commits?author=${encodeURIComponent(email)}&per_page=1`);
    found = Array.isArray(commits) && commits[0] ? user(commits[0].author) : null;
  }
  cache.set(email, found);
  return found;
}

// The input of decide() for the pull request as it is now. A failed call is recorded in `errors`, which blocks.
// A failure to read the repository or the pull request itself throws; `error.headSha` then names the head if known.
// `options.onHead(sha)` runs as soon as the head commit is known, before anything else is read.
async function collect(c, number, options = {}) {
  const errors = [];
  const attempt = async (what, fallback, f) => {
    try {
      return await f();
    }
    catch (e) {
      errors.push(`${what}: ${e.message}`);
      return fallback;
    }
  };
  const pr = await c.gh(`pulls/${number}`);
  const head = pr.head.sha;
  try {
    if (options.onHead)
      await options.onHead(head);
  }
  catch (e) {
    e.headSha = head;
    throw e;
  }
  let repository;
  try {
    repository = await c.gh('');
  }
  catch (e) {
    e.headSha = head;
    throw e;
  }
  const input = {
    repository: c.repo,
    default_branch: repository.default_branch,
    mode: options.mode,
    kill_switch: options.killSwitch === true,
    expected_head_sha: options.expectedHeadSha || null,
    pull_request: {
      number: pr.number, state: pr.state, draft: pr.draft === true, merged: pr.merged === true, author: user(pr.user),
      merged_by: user(pr.merged_by), merged_at: pr.merged_at, merge_commit_sha: pr.merge_commit_sha, title: pr.title,
      body: pr.body || '', base_ref: pr.base.ref, base_repository: pr.base.repo.full_name, head_sha: head,
      head_repository: pr.head.repo ? pr.head.repo.full_name : null,
      changed_files: pr.changed_files, additions: pr.additions, deletions: pr.deletions,
    },
    base_sha: null, policy_text: undefined, risk: null, permissions: {}, errors, dismissals: {complete: false, items: []},
    files: {complete: false, items: []}, commits: {complete: false, items: []}, reviews: {complete: false, items: []},
    checks: {complete: false, runs: [], statuses: []},
  };

  // RISK.yaml and the policy are read at the head of the base branch, never from the pull request.
  // The audit of a merged pull request names the commit the base branch was at just before the merge.
  input.base_sha = options.baseSha || await attempt('base branch', null, async () =>
    (await c.gh(`git/ref/heads/${pr.base.ref.split('/').map(encodeURIComponent).join('/')}`)).object.sha);
  if (input.base_sha) {
    input.policy_text = await attempt('policy', '{', () => c.gh(`contents/${POLICY_FILE}?ref=${input.base_sha}`, {raw: true, optional: true}));
    await attempt('risk', null, async () => {
      const files = await c.pages(`pulls/${number}/files`);
      // GitHub lists at most 3000 files; a push between the calls also shows up as a difference.
      input.files = {complete: files.complete && files.items.length === pr.changed_files,
        items: files.items.map((f) => ({path: f.filename, previous_path: f.previous_filename || null, status: f.status}))};
      const paths = [...new Set(input.files.items.flatMap((f) => f.previous_path ? [f.path, f.previous_path] : [f.path]))];
      input.risk = resolveRisk(await c.gh(`contents/${RISK_FILE}?ref=${input.base_sha}`, {raw: true, optional: true}), paths);
    });
  }

  await attempt('commits', null, async () => {
    // GitHub lists at most 250 commits of a pull request.
    const commits = await c.pages(`pulls/${number}/commits`, undefined, 3);
    const items = commits.items.map((x) => ({
      sha: x.sha, author: user(x.author), committer: user(x.committer),
      author_email: x.commit.author && x.commit.author.email, committer_email: x.commit.committer && x.commit.committer.email,
      co_authors: coAuthors(x.commit.message),
    }));
    const cache = new Map();
    if (new Set(items.flatMap((x) => x.co_authors.map((a) => a.email))).size > 20)
      throw new Error('more than 20 co-author addresses');
    for (const x of items) {
      for (const a of x.co_authors)
        a.user = await accountOf(c, a.email, cache);
    }
    input.commits = {complete: commits.complete && commits.items.length === pr.commits, items};
  });

  await attempt('reviews', null, async () => {
    const reviews = await c.pages(`pulls/${number}/reviews`);
    input.reviews = {complete: reviews.complete, items: reviews.items.map((x) => ({
      id: x.id, user: user(x.user), state: x.state, commit_id: x.commit_id, submitted_at: x.submitted_at,
    }))};
    // Who dismissed which review, and what that review was: the reviews API only says DISMISSED.
    const timeline = await c.pages(`issues/${number}/timeline`, undefined, 10);
    input.dismissals = {complete: timeline.complete, items: timeline.items.filter((e) => e.event === 'review_dismissed' &&
      e.dismissed_review).map((e) => ({review_id: e.dismissed_review.review_id, state: String(e.dismissed_review.state || ''),
      actor: user(e.actor)}))};
    const people = [...new Set([
      ...latestReviews(input.reviews.items).filter((x) => x.user.type === 'User').map((x) => x.user.login),
      ...input.dismissals.items.filter((x) => x.actor && x.actor.type === 'User').map((x) => x.actor.login)])];
    if (people.length > 50)
      throw new Error('too many reviewers');
    for (const login of people)
      input.permissions[login] = (await c.gh(`collaborators/${encodeURIComponent(login)}/permission`)).permission;
  });

  await attempt('checks', null, async () => {
    let total = 0;
    const runs = await c.pages(`commits/${head}/check-runs?filter=latest`, (x) => (total = x.total_count, x.check_runs));
    const statuses = await c.pages(`commits/${head}/status`, (x) => x.statuses);
    input.checks = {
      complete: runs.complete && statuses.complete && runs.items.length === total,
      runs: runs.items.map((x) => ({name: x.name, status: x.status, conclusion: x.conclusion, app_id: x.app ? x.app.id : null})),
      statuses: statuses.items.map((x) => ({context: x.context, state: x.state})),
    };
  });

  // Read the pull request again: if it moved while the lists were read, they may describe two different commits.
  const after = await attempt('pull request', null, () => c.gh(`pulls/${number}`));
  input.head_sha_after = after ? after.head.sha : null;
  input.base_ref_after = after ? after.base.ref : null;
  return input;
}

// The last status of a context on a commit, or undefined.
async function lastStatus(c, sha, context) {
  const statuses = await c.pages(`commits/${sha}/statuses`, undefined, 10);
  return statuses.items.find((s) => s.context === context);
}

const EVALUATING = 'evaluating…';

// The same status is not posted twice. `self` is the account this token posts as: somebody else's status with the
// same text does not count as ours.
async function postStatus(c, sha, status, targetUrl, self) {
  const last = await lastStatus(c, sha, status.context);
  if (last && last.creator && last.creator.id === self.id && last.state === status.state && last.description === status.description)
    return false;
  await c.gh(`statuses/${sha}`, {method: 'POST', body: {...status, target_url: targetUrl}});
  return true;
}

module.exports = {POLICY_FILE, EVALUATING, client, collect, coAuthors, lastStatus, postStatus, user};
