#!/usr/bin/env node
/**
 * Read-only audit of /skills: does each skill's source still exist where the
 * catalog says, and does the catalog still describe what upstream ships?
 *
 * Reads the PUBLIC catalog only (GET /api/skills for the rows, the public MCP
 * `search_skills` tool with lang=en for the English text), never the database,
 * so it runs in a cloud session with no secrets. Emits one JSON object per row
 * on stdout:
 *
 *   {id, slug, status: ok|dead|suspect, reasons[], gaps[], systemic[], github_url,
 *    install, upstream: {name, description, doc_path}, catalog: {title, description_en},
 *    credit: {catalog, found: [{name, handle, url, source}], status, note}, hash}
 *
 * `hash` fingerprints the rest of the row so the routine can skip rows that
 * did not change since its last run.
 *
 * The status is mechanical:
 *   dead    = the repo or the skill's directory is gone (404), or a non-GitHub
 *             source does not resolve.
 *   suspect = archived repo, repo renamed/moved to another owner/repo, no
 *             SKILL.md where one is expected, an install command in the
 *             description that names another repo or an unpublished package,
 *             or a check that could not run (rate limit, timeout). Failed
 *             lookups are listed in `gaps[]`, not `reasons[]`.
 * Whether the upstream description still matches the catalog text is a
 * judgement the routine makes from `upstream` vs `catalog`, not this script.
 *
 * `credit` compares the catalog's creator credit (vibeCoder) with public
 * evidence: the repo owner's GitHub handle and profile name, a fork's upstream
 * owner, the SKILL.md `author`, and the LICENSE copyright holder. Every `found`
 * entry cites the public URL it came from; emails are stripped. status is
 * ok|missing|mismatch|unknown (see judgeCredit) and does not change the row's
 * status: proposing a credit is the routine's call, verified by a stronger model.
 *
 * `systemic[]` carries problems that come from the page template rather than
 * the row (it guards against the detail page rendering `git clone` for a
 * /tree/ subdirectory URL, which git cannot clone). They do not change
 * the row's status; the routine reports them once, aggregated.
 *
 * GitHub budget: one `GET /repos/{owner}/{repo}` per distinct repo, one
 * recursive tree per repo-root row's repo, and one `GET /users/{login}` per
 * owner whose handle does not already match the catalog credit. Unauthenticated that is close to
 * the 60/hour limit, so set GITHUB_TOKEN when one is available. When the limit
 * runs out the remaining rows get a "not checked" suspect reason instead of a
 * guessed verdict. SKILL.md reads go through raw.githubusercontent.com, which
 * the API limit does not cover.
 *
 * Exit code is always 0: this is a reporter, not a gate.
 *
 * Delta runs use the shared state in ./state.mjs (README section 4): each line
 * also carries `changed`, `judge` and `deferred`, and the summary on stderr
 * is one JSON line. A row with `gaps[]` never gets a stored hash. It is held
 * in `pending` for one run; if the gap is still there the next run, it is
 * judged with the gap visible (see planSkillsRun).
 *
 * Usage: [GITHUB_TOKEN=...] node scripts/audits/skills.mjs [--base https://vibetrends.dk]
 *          [--prev <issue body file>] [--state-out <file>] [--cap 25] [--full]
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseAuditState, parseStateArgs, planRun, renderAuditState } from './state.mjs';
import { guardedFetch } from './net.mjs';
import { parseInstallTarget } from '../check-submission-urls.mjs';
import { skillInstallCommand } from '../../src/lib/skillInstall.ts';
import { parseGithubDocSource, skillSlugCandidates, pickDocPathFromTree } from '../../src/lib/githubDocSource.ts';

const DEFAULT_BASE = 'https://vibetrends.dk';
const TIMEOUT_MS = 15000;
const RETRIES = 2;
const UA = 'vibetrends-catalog-audit (+https://vibetrends.dk)';

/**
 * name and description from a SKILL.md YAML frontmatter block. Handles plain,
 * quoted and folded/literal block scalars, which covers every SKILL.md in the
 * catalog; anything stranger comes back null rather than half-parsed.
 */
export function parseFrontmatter(markdown) {
  const out = { name: null, description: null, author: null, license: null };
  if (typeof markdown !== 'string') return out;
  const m = markdown.replace(/^﻿/, '').match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return out;
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    // name/description are top-level keys; author and license also appear
    // nested under `metadata:`, so those are accepted at any indent.
    const kv = lines[i].match(/^(name|description):\s*(.*)$/) ?? lines[i].match(/^\s*(author|license):\s*(.*)$/);
    if (!kv) continue;
    const [, key, rawValue] = kv;
    let value = rawValue.trim();
    if (/^[>|][+-]?$/.test(value)) {
      const block = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        block.push(lines[++i].trim());
      }
      value = value.startsWith('>') ? block.filter(Boolean).join(' ') : block.join('\n').trim();
    } else if (/^(["']).*\1$/.test(value)) {
      value = value.slice(1, -1);
      if (rawValue.trim().startsWith('"')) value = value.replace(/\\"/g, '"');
    }
    out[key] = value || null;
  }
  return out;
}

/** What the skill detail page renders as the install line (ConnectBlock). */
export function renderedInstallSnippet(githubUrl) {
  return skillInstallCommand(githubUrl);
}

/** Inline-code commands in the description that install something. */
export function descriptionInstallCommands(text) {
  if (typeof text !== 'string') return [];
  return [...text.matchAll(/`([^`\n]+)`/g)]
    .map((m) => m[1].trim())
    .filter((c) => /^(npx|pnpx|npm|pnpm|yarn|pip3?|git clone)\s/.test(c));
}

/** owner/repo named by `npx skills add <owner/repo>` or `git clone <github url>`, else null. */
function commandRepo(command) {
  const add = command.match(/\bskills\s+add\s+(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)/);
  if (add) return add[1].replace(/\.git$/, '');
  const clone = command.match(/git clone\s+https:\/\/github\.com\/([\w.-]+\/[\w.-]+)/);
  if (clone) return clone[1].replace(/\.git$/, '');
  return null;
}

const sameRepo = (a, b) => a.toLowerCase() === b.toLowerCase();

// --- credit ----------------------------------------------------------------

/**
 * Catalog credits that name the importer or a placeholder rather than a
 * creator. A row credited this way has no real credit yet.
 */
const PLACEHOLDER_CREDIT = /^(vibetrends ?bot|community|agent_[0-9a-f]+)?$/i;

const normName = (s) => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Drop email addresses: the report carries public names and handles only. */
export function stripEmails(s) {
  if (typeof s !== 'string') return null;
  const out = s
    .replace(/<?[^\s<>()]+@[^\s<>()]+\.[^\s<>()]+>?/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return out || null;
}

/**
 * Copyright holder from a LICENSE file's first `Copyright` line, or null.
 * Template placeholders (`[fullname]`, `<year>`) count as no holder.
 */
export function parseLicenseHolder(text) {
  if (typeof text !== 'string') return null;
  // A real notice has a year or a (c)/© mark. Requiring one skips prose such
  // as Apache-2.0's "copyright notice that is included in or attached to".
  const line = text.match(/^\s*Copyright\s*((?:\(c\)|©|\d{4}).*)$/im)?.[1];
  if (!line) return null;
  const holder = stripEmails(
    line
      .replace(/\(c\)|©/gi, '')
      .replace(/\b\d{4}(\s*[-\u2013,]\s*(\d{4}|present))*\b/gi, '')
      .replace(/all rights reserved\.?/i, '')
      .replace(/^[\s,.:]+|[\s,.]+$/g, '')
  );
  if (!holder || /[[\]{}<>]/.test(holder) || /^(the )?(copyright holders?|authors?)$/i.test(holder)) return null;
  return holder;
}

/**
 * Judge the catalog credit against public evidence.
 *   ok       = the catalog names someone the evidence names (name or handle).
 *   missing  = the catalog credit is a placeholder and evidence exists.
 *   mismatch = the catalog names someone the evidence does not, or credits a
 *              fork's owner instead of the upstream author.
 *   unknown  = no public evidence to compare against, or a lookup failed so a
 *              mismatch cannot be told apart from a gap.
 * Never proposes a name that is not in `found`, and `found` only holds what a
 * cited public URL says.
 */
export function judgeCredit(catalogCredit, found, gaps = []) {
  if (found.length === 0) {
    return { status: 'unknown', note: gaps.length ? `not checked: ${gaps[0]}` : 'no public creator evidence found' };
  }
  const c = normName(catalogCredit);
  if (!c || PLACEHOLDER_CREDIT.test((catalogCredit ?? '').trim())) {
    return { status: 'missing', note: `catalog credit "${catalogCredit ?? ''}" is a placeholder` };
  }
  const matches = (f) => (f.handle && normName(f.handle) === c) || (f.name && normName(f.name) === c);
  const parent = found.find((f) => f.source === 'github-fork-parent');
  if (parent && !matches(parent) && found.some((f) => f.source === 'github-owner' && matches(f))) {
    return {
      status: 'mismatch',
      note: `catalog credits the fork owner; upstream is ${parent.handle} (${parent.url})`,
    };
  }
  if (found.some(matches)) return { status: 'ok', note: null };
  // Evidence is incomplete: a lookup that might have named the credited
  // person failed. Saying "mismatch" would accuse on missing data.
  if (gaps.length) return { status: 'unknown', note: `not checked: ${gaps[0]}` };
  return { status: 'mismatch', note: `catalog credit "${catalogCredit}" not named by any public source` };
}

/**
 * Every outbound request goes through guardedFetch (scripts/audits/net.mjs):
 * redirects followed by hand with a public-address check on every hop, and
 * credentials dropped on a cross-origin hop. Catalog source URLs are
 * user-submitted, so without it a source (or a redirect from one) could reach
 * 127.0.0.1, the LAN or a cloud metadata endpoint.
 *
 * Returns {ok, status, body, url, headers} for a final response,
 * {ok:false, blocked:true, detail} when a hop is not a public address, or
 * {ok:false, status, detail} otherwise. 408/429/5xx and thrown errors (DNS,
 * timeout) are retried; a 4xx or a blocked hop is a verdict.
 */
async function fetchWithRetry(
  url,
  { fetchImpl = fetch, lookup, headers = {}, retries = RETRIES, delayMs = 1000, method = 'GET', maxBytes, memo }
) {
  // One run never fetches the same URL twice: rows sharing a repo-root URL
  // all probe its root SKILL.md, two rows may share a source or an npm
  // package. Keyed by retries too, so githubApi's deliberate slower retry of
  // a failed call still goes out.
  if (memo) {
    const key = `${method} ${url} r${retries}`;
    if (!memo.has(key)) {
      memo.set(key, fetchWithRetry(url, { fetchImpl, lookup, headers, retries, delayMs, method, maxBytes }));
    }
    return memo.get(key);
  }
  let last = { ok: false, status: null, detail: 'no response' };
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await guardedFetch(url, {
        fetchImpl,
        ...(lookup ? { lookup } : {}),
        method,
        headers: { 'user-agent': UA, ...headers },
        timeoutMs: TIMEOUT_MS,
        ...(maxBytes ? { maxBytes } : {}),
      });
      if (!r.ok) {
        if (r.kind === 'blocked') return { ok: false, status: null, blocked: true, detail: `${r.reason} at ${r.url}` };
        return { ok: false, status: null, detail: r.reason };
      }
      if (r.status >= 200 && r.status < 300) {
        return { ok: true, status: r.status, body: r.body, truncated: r.truncated, url: r.url, headers: r.headers };
      }
      last = { ok: false, status: r.status, headers: r.headers, detail: `HTTP ${r.status}` };
      // A 4xx is a verdict, not a flake. 408/429 and 5xx are worth retrying.
      if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) return last;
    } catch (err) {
      last = {
        ok: false,
        status: null,
        detail: err?.name === 'TimeoutError' ? `timed out after ${TIMEOUT_MS}ms` : String(err?.message ?? err),
      };
    }
    if (attempt < retries) await new Promise((r) => setTimeout(r, delayMs * (attempt + 1)));
  }
  return last;
}

/** JSON from a successful fetch, or a failure when the body was cut off or is not JSON. */
function jsonBody(r) {
  if (r.truncated) return { ok: false, status: r.status, detail: 'response larger than the size cap' };
  try {
    return { ok: true, status: r.status, url: r.url, body: JSON.parse(r.body) };
  } catch {
    return { ok: false, status: r.status, detail: 'response is not JSON' };
  }
}

// Recursive trees of large monorepos run past net.mjs's 2 MB default.
const API_MAX_BYTES = 32 * 1024 * 1024;

/**
 * GitHub REST client with a shared rate-limit budget: once GitHub says the
 * budget is spent, every later call returns {limited: true} without a request.
 */
export function githubApi({ fetchImpl = fetch, lookup, token = null, retries, delayMs, memo } = {}) {
  let limited = false;
  const headers = { accept: 'application/vnd.github+json' };
  if (token) headers.authorization = `Bearer ${token}`;
  return {
    get limited() {
      return limited;
    },
    async get(path) {
      if (limited) return { limited: true };
      const call = { fetchImpl, lookup, headers, delayMs, maxBytes: API_MAX_BYTES, memo };
      const r = await fetchWithRetry(`https://api.github.com${path}`, { ...call, retries: 0 });
      const remaining = r.headers?.get?.('x-ratelimit-remaining');
      if (!r.ok && (r.status === 403 || r.status === 429) && remaining === '0') {
        limited = true;
        return { limited: true };
      }
      if (remaining === '0') limited = true;
      if (!r.ok && r.status !== 404 && r.status !== 451 && retries !== 0) {
        // transient: one slower retry
        const again = await fetchWithRetry(`https://api.github.com${path}`, { ...call, retries });
        if (again.ok) return jsonBody(again);
        return { ok: false, status: again.status, detail: again.detail };
      }
      if (!r.ok) return { ok: false, status: r.status, detail: r.detail };
      return jsonBody(r);
    },
  };
}

async function readRaw(owner, repo, ref, path, opts) {
  const url = `https://raw.githubusercontent.com/${owner}/${repo}/${ref ?? 'HEAD'}/${path}`;
  const r = await fetchWithRetry(url, opts);
  if (!r.ok) return { ok: false, status: r.status, detail: r.detail };
  return { ok: true, text: r.body };
}

/** Per-run caches so N skills in one monorepo cost one repo call and one tree. */
function makeContext(opts) {
  // Network requests actually sent, per host (retries and redirect hops each
  // count). Reported in the run summary as `fetches`.
  const counts = opts.stats ?? {};
  const baseFetch = opts.fetchImpl ?? fetch;
  const countedFetch = (url, init) => {
    let host = 'invalid';
    try {
      host = new URL(url).host;
    } catch {
      /* guardedFetch rejects it before a request goes out */
    }
    counts[host] = (counts[host] ?? 0) + 1;
    return baseFetch(url, init);
  };
  const memo = new Map();
  const api = githubApi({ ...opts, fetchImpl: countedFetch, memo });
  const repoCache = new Map();
  const treeCache = new Map();
  const userCache = new Map();
  const licenseCache = new Map();
  const fetchOpts = { fetchImpl: countedFetch, lookup: opts.lookup, retries: opts.retries, delayMs: opts.delayMs, memo };
  return {
    api,
    fetchOpts,
    user(login) {
      const key = login.toLowerCase();
      if (!userCache.has(key)) userCache.set(key, api.get(`/users/${login}`));
      return userCache.get(key);
    },
    /** First LICENSE file at the repo root, via raw (no API budget). */
    license(owner, repo, ref) {
      const key = `${owner}/${repo}@${ref}`.toLowerCase();
      if (!licenseCache.has(key)) {
        licenseCache.set(
          key,
          (async () => {
            // 404 on every name = no LICENSE. Any other failure (timeout,
            // 5xx) is a gap: "no LICENSE" would drop evidence and move the hash.
            for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt']) {
              const r = await readRaw(owner, repo, ref, name, fetchOpts);
              if (r.ok) return { path: name, text: r.text };
              if (r.status !== 404) return { failed: `${name}: ${r.detail}` };
            }
            return null;
          })()
        );
      }
      return licenseCache.get(key);
    },
    repo(owner, repo) {
      const key = `${owner}/${repo}`.toLowerCase();
      if (!repoCache.has(key)) repoCache.set(key, api.get(`/repos/${owner}/${repo}`));
      return repoCache.get(key);
    },
    tree(owner, repo, ref) {
      const key = `${owner}/${repo}@${ref}`.toLowerCase();
      if (!treeCache.has(key)) {
        treeCache.set(key, api.get(`/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`));
      }
      return treeCache.get(key);
    },
  };
}

/** Fill name/description/doc_path from a SKILL.md; return its frontmatter author. */
function takeDoc(upstream, text, docPath) {
  const fm = parseFrontmatter(text);
  upstream.name = fm.name;
  upstream.description = fm.description;
  upstream.doc_path = docPath;
  return fm.author ? { author: fm.author, docPath } : null;
}

/**
 * Public evidence of who made the skill, each entry citing the URL it came
 * from: the repo owner (profile name only fetched when the handle alone does
 * not already match the catalog, to save API budget), a fork's upstream, the
 * SKILL.md `author`, and the LICENSE copyright holder.
 */
async function collectCreditEvidence(found, gaps, ctx, { meta, owner, repo, ref, catalogCredit, upstreamAuthor }) {
  const login = meta.owner?.login ?? owner;
  const ownerEntry = { name: null, handle: login, url: meta.owner?.html_url ?? `https://github.com/${login}`, source: 'github-owner' };
  found.push(ownerEntry);

  if (meta.fork && meta.parent?.owner?.login) {
    found.push({
      name: null,
      handle: meta.parent.owner.login,
      url: meta.parent.html_url ?? `https://github.com/${meta.parent.full_name}`,
      source: 'github-fork-parent',
    });
  }

  const author = stripEmails(upstreamAuthor?.author);
  if (author) {
    found.push({
      name: author,
      handle: null,
      url: `https://github.com/${owner}/${repo}/blob/${ref ?? 'HEAD'}/${upstreamAuthor.docPath}`,
      source: 'skill-frontmatter',
    });
  }

  const license = await ctx.license(owner, repo, ref ?? 'HEAD');
  if (license?.failed) gaps.push(`LICENSE could not be read: ${license.failed}`);
  const holder = parseLicenseHolder(license?.text);
  if (holder) {
    found.push({
      name: holder,
      handle: null,
      url: `https://github.com/${owner}/${repo}/blob/${ref ?? 'HEAD'}/${license.path}`,
      source: 'license',
    });
  }

  // The profile name costs an API call per owner, so ask only when nothing
  // free (handle, fork parent, SKILL.md author, LICENSE) already matches the
  // catalog credit. A refused call is recorded as a gap, never read as "the
  // owner has no name".
  const c = normName(catalogCredit);
  const matched = c && found.some((f) => normName(f.handle) === c || normName(f.name) === c);
  if (!matched) {
    const profile = await ctx.user(login);
    if (profile.ok) {
      ownerEntry.name = stripEmails(profile.body.name) ?? null;
      if (profile.body.blog) ownerEntry.blog = profile.body.blog;
    } else if (profile.limited) {
      gaps.push(`owner profile ${login} not checked: GitHub API rate limit reached (set GITHUB_TOKEN)`);
    } else if (profile.status !== 404) {
      gaps.push(`owner profile ${login} could not be checked: ${profile.detail}`);
    }
  }
}

/**
 * Audit one row. `row` is the joined public view:
 * {id, slug, title, githubUrl, source, description_en}.
 */
export async function auditRow(row, ctx) {
  const { fetchOpts } = ctx;
  const reasons = [];
  // Lookups that failed (rate limit, timeout). Not findings: they say what
  // this run could not see, and are left out of the row hash.
  const gaps = [];
  const systemic = [];
  let dead = false;
  const upstream = { name: null, description: null, doc_path: null };
  let upstreamAuthor = null;
  const found = [];
  let creditChecked = false;

  const snippet = renderedInstallSnippet(row.githubUrl);
  const source = parseGithubDocSource(row.githubUrl);

  if (snippet?.startsWith('git clone ') && source?.subpath) {
    systemic.push('detail page install snippet runs git clone on a /tree/ subdirectory URL, which git cannot clone');
  }

  if (!source) {
    // Not a GitHub repo URL (e.g. a skills.sh page). Only existence is checkable.
    const target = row.githubUrl || row.source;
    if (!target) {
      reasons.push('no source URL');
    } else {
      const r = await fetchWithRetry(target, fetchOpts);
      if (r.blocked) reasons.push('source URL resolves to a non-public address');
      else if (r.ok) reasons.push('source is not a GitHub repo, SKILL.md not verifiable');
      else if (r.status === 404 || r.status === 410) {
        dead = true;
        reasons.push(`source ${target} returned ${r.detail}`);
      } else gaps.push(`source ${target} could not be checked: ${r.detail}`);
    }
  } else {
    const { owner, repo } = source;
    const meta = await ctx.repo(owner, repo);
    let ref = source.ref;
    let liveOwner = owner;
    let liveRepo = repo;

    if (meta.limited) {
      gaps.push('not checked: GitHub API rate limit reached (set GITHUB_TOKEN)');
    } else if (!meta.ok && (meta.status === 404 || meta.status === 451)) {
      dead = true;
      reasons.push(`repo ${owner}/${repo} not found (${meta.status})`);
    } else if (!meta.ok) {
      gaps.push(`repo ${owner}/${repo} could not be checked: ${meta.detail}`);
    } else {
      const fullName = meta.body.full_name ?? `${owner}/${repo}`;
      if (!sameRepo(fullName, `${owner}/${repo}`)) {
        reasons.push(`repo moved: ${owner}/${repo} now redirects to ${fullName}`);
        [liveOwner, liveRepo] = fullName.split('/');
      }
      if (meta.body.archived) reasons.push(`repo ${fullName} is archived`);
      ref = ref ?? meta.body.default_branch ?? null;
    }

    if (!dead && !meta.limited && meta.ok) {
      let docPath = null;
      if (source.subpath) {
        docPath = `${source.subpath}/SKILL.md`;
      } else {
        const root = await readRaw(liveOwner, liveRepo, ref, 'SKILL.md', fetchOpts);
        if (root.ok) {
          docPath = 'SKILL.md';
          upstreamAuthor = takeDoc(upstream, root.text, docPath);
        } else {
          const tree = await ctx.tree(liveOwner, liveRepo, ref ?? 'HEAD');
          if (tree.limited) gaps.push('SKILL.md not located: GitHub API rate limit reached (set GITHUB_TOKEN)');
          else if (!tree.ok) gaps.push(`SKILL.md not located: tree lookup failed (${tree.detail})`);
          else {
            const paths = (tree.body.tree ?? []).map((t) => t.path);
            docPath = pickDocPathFromTree(paths, skillSlugCandidates(row.slug || row.id, row.title));
            if (!docPath) {
              // Say which: a repo with no skills at all, or a skills repo
              // where this row's slug matches none of them (a repoint fix).
              const skillFiles = paths.filter((p) => p === 'SKILL.md' || p.endsWith('/SKILL.md')).length;
              reasons.push(
                skillFiles > 0
                  ? `repo root URL; the repo has ${skillFiles} SKILL.md files, none matching slug ${row.slug || row.id}`
                  : `no SKILL.md for this skill in ${liveOwner}/${liveRepo} (URL names the repo root)`
              );
            }
          }
        }
      }

      if (docPath && !upstream.doc_path) {
        const doc = await readRaw(liveOwner, liveRepo, ref, docPath, fetchOpts);
        if (doc.ok) {
          upstreamAuthor = takeDoc(upstream, doc.text, docPath);
        } else if (doc.status === 404) {
          if (source.subpath) {
            // Is the directory gone, or does it just lack a SKILL.md?
            const readme = await readRaw(liveOwner, liveRepo, ref, `${source.subpath}/README.md`, fetchOpts);
            if (readme.ok) reasons.push(`no SKILL.md in ${source.subpath} (README.md only)`);
            else {
              dead = true;
              reasons.push(`skill path ${source.subpath} not found at ${liveOwner}/${liveRepo}@${ref ?? 'HEAD'}`);
            }
          } else reasons.push(`SKILL.md at ${docPath} returned 404`);
        } else gaps.push(`SKILL.md could not be read: ${doc.detail}`);
      }
    }

    if (!meta.limited && meta.ok) {
      creditChecked = true;
      await collectCreditEvidence(found, gaps, ctx, {
        meta: meta.body,
        owner: liveOwner,
        repo: liveRepo,
        ref,
        catalogCredit: row.vibeCoder,
        upstreamAuthor,
      });
    }

    // Install commands written into the description must point at this skill.
    for (const cmd of descriptionInstallCommands(row.description_en)) {
      const named = commandRepo(cmd);
      if (named && !sameRepo(named, `${owner}/${repo}`) && !sameRepo(named, `${liveOwner}/${liveRepo}`)) {
        reasons.push(`description install command \`${cmd}\` names ${named}, not ${owner}/${repo}`);
        continue;
      }
      const target = named ? null : parseInstallTarget(cmd);
      if (target?.registry === 'npm' && target.pkg !== 'skills') {
        const r = await fetchWithRetry(`https://registry.npmjs.org/${target.pkg}`, fetchOpts);
        if (!r.ok && r.status === 404) reasons.push(`description install command \`${cmd}\`: npm package ${target.pkg} does not exist`);
      }
    }
  }

  const status = dead ? 'dead' : reasons.length || gaps.length ? 'suspect' : 'ok';
  const credit = creditChecked
    ? { catalog: row.vibeCoder ?? null, found, ...judgeCredit(row.vibeCoder, found, gaps) }
    : { catalog: row.vibeCoder ?? null, found: [], status: 'unknown', note: 'repo metadata unavailable' };
  const result = {
    id: row.id,
    slug: row.slug,
    status,
    reasons,
    gaps,
    systemic,
    github_url: row.githubUrl ?? null,
    install: snippet,
    upstream,
    catalog: { title: row.title ?? null, description_en: row.description_en ?? null },
    credit,
  };
  return { ...result, hash: rowHash(result) };
}

/**
 * Short fingerprint of what the routine judges for a row: real status and
 * reasons, upstream name/description, catalog text and credit evidence.
 * `gaps` and credit notes are left out; rows with gaps never store a hash
 * (planSkillsRun), so a rate-limited night does not look like a change.
 */
export function rowHash(r) {
  const material = {
    // Status as the real findings alone would set it; gaps can only add
    // 'suspect', and a gap is not a change in the row.
    status: r.status === 'dead' ? 'dead' : r.reasons.length ? 'suspect' : 'ok',
    reasons: r.reasons,
    upstream: [r.upstream?.name ?? null, r.upstream?.description ?? null],
    catalog: r.catalog,
    author: r.credit?.catalog ?? null,
    // Includes the owner's profile name, so a renamed owner is re-judged. A
    // refused profile call shows up as a gap, and gap rows never store a hash.
    credit: (r.credit?.found ?? []).map((f) => [f.name, f.handle, f.url, f.source]),
  };
  return createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 16);
}

export async function auditCatalog(rows, opts = {}) {
  const ctx = makeContext(opts);
  const results = [];
  // Sequential on purpose: the shared GitHub budget and repo cache want order,
  // and ~150 rows finish in a couple of minutes.
  for (const row of rows) results.push(await auditRow(row, ctx));
  return results;
}

const CATALOG_TIMEOUT_MS = 30000;

/** /api/skills (Danish view) joined with the English text from the public MCP tool. */
export async function loadCatalog(base, { fetchImpl = fetch, timeoutMs = CATALOG_TIMEOUT_MS } = {}) {
  const listRes = await fetchImpl(`${base}/api/skills`, {
    headers: { 'user-agent': UA },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!listRes.ok) throw new Error(`GET /api/skills returned ${listRes.status}`);
  const rows = await listRes.json();

  const mcpRes = await fetchImpl(`${base}/api/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': UA },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'search_skills', arguments: { lang: 'en' } },
    }),
  });
  // Without the English text every row's hash moves twice (failure night and
  // recovery night) and description findings vanish, so a failed load is fatal
  // for the run, like /api/skills; the routine stops on an empty stdout.
  if (!mcpRes.ok) throw new Error(`POST /api/mcp search_skills returned ${mcpRes.status}`);
  const body = await mcpRes.json();
  const text = body?.result?.isError ? null : body?.result?.content?.[0]?.text;
  if (!text) throw new Error('POST /api/mcp search_skills returned no text');
  const englishRows = JSON.parse(text);
  if (!Array.isArray(englishRows) || englishRows.length === 0) {
    throw new Error('POST /api/mcp search_skills returned zero rows');
  }
  const english = new Map();
  for (const s of englishRows) english.set(s.id, s);

  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    title: english.get(r.id)?.title ?? r.title,
    githubUrl: r.githubUrl ?? null,
    source: r.source ?? null,
    vibeCoder: r.vibeCoder ?? null,
    description_en: english.get(r.id)?.description ?? null,
  }));
}

/**
 * planRun with lookup gaps taken into account. A row with `gaps` is held back
 * (pending, not judged, no hash, not counted against the cap) for ONE run, in
 * case the gap was a passing rate limit. If it was already pending last run,
 * it goes to planRun as a normal candidate instead: judged with its gaps
 * visible (credit `unknown`), counted against the cap, and still no stored
 * hash, so the next complete run re-judges it. A source that always fails is
 * therefore judged every other run at worst, never held forever. Pure; `now`
 * injectable.
 */
export function planSkillsRun(results, prev, { cap, full, now } = {}) {
  const prevHashes = prev?.hashes ?? {};
  const prevPending = new Set(prev?.pending ?? []);
  const held = (r) => r.gaps.length > 0 && !prevPending.has(r.id);
  const plan = planRun(
    results.filter((r) => !held(r)),
    prev,
    { cap, full, now }
  );
  // Held rows skip the plan but still go into `pending`, so they must pass the
  // same id and hash checks planRun enforces (an id parseAuditState would
  // reject poisons the stored state). Validation only; the result is unused.
  planRun(
    results.filter(held),
    null,
    { cap: 0, now }
  );
  const heldIds = new Set();
  const heldRows = new Map();
  for (const r of results) {
    if (!held(r)) continue;
    heldIds.add(r.id);
    heldRows.set(r.id, { ...r, changed: prevHashes[r.id] !== r.hash, judge: false, deferred: true });
  }
  // A row judged despite gaps gets no hash: what it was judged on is incomplete.
  const hashes = { ...plan.state.hashes };
  for (const r of results) if (r.gaps.length > 0) delete hashes[r.id];
  const planned = new Map(plan.rows.map((r) => [r.id, r]));
  const rows = results.map((r) => planned.get(r.id) ?? heldRows.get(r.id));
  const pending = [...plan.state.pending, ...heldIds];
  const status = {};
  for (const r of rows) status[r.status] = (status[r.status] ?? 0) + 1;
  return {
    rows,
    state: { ...plan.state, hashes, pending },
    summary: {
      ...plan.summary,
      rows: rows.length,
      changed: rows.filter((r) => r.changed).length,
      deferred: pending,
      removed: plan.summary.removed.filter((id) => !heldIds.has(id)),
      gaps: results.filter((r) => r.gaps.length > 0).length,
      systemic: rows.filter((r) => r.systemic.length).length,
      status,
    },
  };
}

async function main() {
  const i = process.argv.indexOf('--base');
  const base = (i > -1 && process.argv[i + 1]) || DEFAULT_BASE;
  const args = parseStateArgs(process.argv);
  const prev = args.prev ? parseAuditState(await readFile(args.prev, 'utf8').catch(() => '')) : null;
  const rows = await loadCatalog(base);
  const fetches = {};
  const results = await auditCatalog(rows, { token: process.env.GITHUB_TOKEN || null, stats: fetches });
  const plan = planSkillsRun(results, prev, { cap: args.cap, full: args.full });
  for (const r of plan.rows) console.log(JSON.stringify(r));
  if (args.stateOut) await writeFile(args.stateOut, `${renderAuditState(plan.state)}\n`);
  // `fetches`: requests per host this run (excludes the two catalog loads).
  console.error(JSON.stringify({ lane: 'skills', ...plan.summary, fetches }));
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err) => {
    // Still exit 0: a crash is reported on stderr for the routine to relay.
    console.error(`skills audit crashed: ${err?.stack ?? err}`);
  });
}
