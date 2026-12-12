#!/usr/bin/env node
/**
 * Read-only audit of /vibes: does each listed site still exist and still look
 * like what the catalog says it is?
 *
 * Reads the PUBLIC catalog (GET /api/vibes), never the database, so it runs in
 * a cloud session with no secrets. Emits one JSON object per row on stdout:
 *
 *   {id, slug, status: ok|dead|suspect, reasons[], urls,
 *    live: {title, description, h1}, catalog: {title, description_da, description_en},
 *    credit: {catalog, found: [{name, handle, url, source}], status: ok|missing|mismatch|unknown, gaps[]}}
 *
 * The status is mechanical: dead = the demo site or repo does not resolve (DNS,
 * refused, 404/410, redirect loop, persistent 5xx); suspect = something a human
 * or the routine model should look at (blocked 403/429, timeout, placeholder
 * image). Whether the live page still matches the description is a judgement
 * the routine makes from `live` vs `catalog`, not this script.
 *
 * Credit evidence is collected, never guessed: <meta name="author">, schema.org
 * author/creator JSON-LD, footer "made by"/copyright text, /humans.txt, and the
 * GitHub repo owner (unauthenticated API). Every item carries the public URL
 * it came from. Names, handles and profile links only: email addresses are
 * dropped wherever they appear.
 *
 * Delta runs (scripts/audits/state.mjs): each row also gets `hash`,
 * `changed`, `judge` and `deferred`. Pass the lane issue's current body with
 * --prev; its hidden `<!-- audit-state: {...} -->` comment holds last run's
 * per-row hashes and `pending` ids. Only rows whose hash moved, plus last
 * run's pending rows, are marked `judge`, except on the first run of a UTC
 * month (or --full), which re-judges every row. At most --cap rows (default
 * 25) are judged, pending rows first. A row that was not judged gets NO hash
 * in the new state, only a place in `pending`, so the next run judges it.
 * --state-out writes the new comment for the issue. A one-line JSON summary
 * goes to stderr.
 *
 * Exit code is always 0: this is a reporter, not a gate.
 *
 * Usage: node scripts/audits/vibes.mjs [--base URL] [--prev issue-body.md]
 *          [--state-out state.txt] [--full] [--cap 25]
 */
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { apiEquivalent } from '../check-submission-urls.mjs';
import { guardedFetch } from './net.mjs';
import { emitAuditRun } from './state.mjs';

const DEFAULT_BASE = 'https://vibetrends.dk';
const TIMEOUT_MS = 15000;
const RETRIES = 2;
const UA = 'vibetrends-catalog-audit (+https://vibetrends.dk)';

/**
 * Images that ship with the site and were reused as a stand-in thumbnail.
 * One dead entry carried `/images/autonewsletter.jpg`, another entry's picture.
 * Any site-relative `/images/` path counts, as does any URL shared by rows.
 */
export function placeholderImageReason(imageUrl, sharedCount = 1) {
  if (!imageUrl) return 'no image';
  if (imageUrl.startsWith('/images/')) return `placeholder image ${imageUrl}`;
  if (sharedCount > 1) return `image shared by ${sharedCount} rows`;
  return null;
}

// fromCodePoint throws above U+10FFFF; a hostile page must not crash the row.
const codePoint = (n) => (Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '\ufffd');

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => codePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => codePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function clean(s) {
  if (s == null) return null;
  const out = decodeEntities(s.replace(/<[^>]*>/g, ' '))
    .replace(/<!--|-->|[<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return out ? out.slice(0, 300) : null;
}

function metaContent(html, attr, name) {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = new RegExp(`\\b${attr}\\s*=\\s*["']${name}["']`, 'i');
    if (!key.test(tag)) continue;
    const m = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    if (m) return m[1] ?? m[2];
  }
  return null;
}

/** <title>, meta/og description and first <h1>, regex-only (no DOM dependency). */
export function extractPageMeta(html) {
  if (!html) return { title: null, description: null, h1: null };
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? null;
  const description =
    metaContent(html, 'name', 'description') ?? metaContent(html, 'property', 'og:description');
  const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1] ?? null;
  return { title: clean(title), description: clean(description), h1: clean(h1) };
}

/**
 * GET through guardedFetch (scripts/audits/net.mjs): manual redirects with a
 * public-address check on every hop, so a catalog URL that is or redirects to
 * loopback/private space is never read. Retries on network errors, timeouts,
 * 408/429 and 5xx.
 * Returns {verdict: ok|dead|blocked|timeout|private, detail, finalUrl, html, body, type}.
 */
export async function fetchPage(url, { fetchImpl = fetch, lookup, retries = RETRIES, delayMs = 1000, headers = {} } = {}) {
  let last = { verdict: 'dead', detail: 'no response', finalUrl: url, html: null };
  for (let attempt = 0; attempt <= retries; attempt++) {
    last = await fetchOnce(url, { fetchImpl, lookup, headers });
    if (last.verdict === 'ok' || !last.retry) break;
    if (attempt < retries) await new Promise((r) => setTimeout(r, delayMs * (attempt + 1)));
  }
  delete last.retry;
  return last;
}

async function fetchOnce(url, { fetchImpl, lookup, headers }) {
  let res;
  try {
    res = await guardedFetch(url, {
      fetchImpl,
      ...(lookup ? { lookup } : {}),
      timeoutMs: TIMEOUT_MS,
      headers: { 'user-agent': UA, accept: 'text/html,application/json;q=0.9,*/*;q=0.8', ...headers },
    });
  } catch (err) {
    if (err?.name === 'TimeoutError') {
      return { verdict: 'timeout', detail: `timed out after ${TIMEOUT_MS}ms`, finalUrl: url, html: null, retry: true };
    }
    const msg = String(err?.code ?? err?.cause?.code ?? err?.cause?.message ?? err?.message ?? err);
    return { verdict: 'dead', detail: msg, finalUrl: url, html: null, retry: true };
  }
  if (!res.ok) {
    if (res.kind === 'blocked') {
      const detail = res.hop > 0 ? 'redirects to a non-public address' : `not a public http(s) address (${res.reason})`;
      return { verdict: 'private', detail, finalUrl: res.url, html: null };
    }
    return { verdict: 'dead', detail: res.reason, finalUrl: res.url, html: null };
  }
  if (res.status >= 200 && res.status < 300) {
    const type = res.headers.get('content-type') ?? '';
    const html = type.includes('html') ? res.body : null;
    return { verdict: 'ok', detail: `HTTP ${res.status}`, finalUrl: res.url, html, body: res.body, type };
  }
  const detail = `HTTP ${res.status}`;
  const finalUrl = res.url;
  if (res.status === 403 || res.status === 401) return { verdict: 'blocked', detail, finalUrl, html: null };
  if (res.status === 429 || res.status === 408) return { verdict: 'blocked', detail, finalUrl, html: null, retry: true };
  if (res.status >= 500) return { verdict: 'dead', detail, finalUrl, html: null, retry: true };
  return { verdict: 'dead', detail, finalUrl, html: null };
}

// ---------------------------------------------------------------- credit ---

/** Catalog authors that mean "nobody credited yet". */
const PLACEHOLDER_AUTHORS = /^(vibetrends bot|anonym|anonymous|unknown|)$/i;
const MAP_ATTRIBUTION = /openstreetmap|contributors|bidragydere|mapbox|leaflet|carto|maptiler/i;
const EMAIL = /[^\s@<>()"']+@[^\s@<>()"']+\.[a-z]{2,}/i;

function creditName(raw) {
  if (raw == null) return null;
  const name = clean(String(raw))
    ?.replace(EMAIL, '')
    .replace(/^(by|af)\s+/i, '')
    .replace(/[\s,.|·\u2013-]+$/, '')
    .trim();
  if (!name || name.length < 2 || name.length > 80 || EMAIL.test(name)) return null;
  return name;
}

/** Absolute http(s) URL normalised through the URL parser, or null. */
function safeUrl(raw) {
  if (!raw || EMAIL.test(String(raw))) return null;
  try {
    const u = new URL(String(raw));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** Handles are [\w.-] only; anything else (spaces, markup, comments) is dropped. */
function safeHandle(raw) {
  if (raw == null) return null;
  const h = String(raw).trim().replace(/^@/, '');
  return /^[\w.-]{1,100}$/.test(h) ? h : null;
}

function pushCredit(found, item) {
  const name = creditName(item.name);
  const handle = safeHandle(item.handle);
  if (!name && !handle) return;
  const url = safeUrl(item.url);
  const key = `${(name ?? '').toLowerCase()}|${(handle ?? '').toLowerCase()}|${item.source}`;
  if (found.some((f) => `${(f.name ?? '').toLowerCase()}|${(f.handle ?? '').toLowerCase()}|${f.source}` === key)) return;
  found.push({ name: name ?? null, handle, url, source: item.source });
}

function jsonLdPeople(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) return node.forEach((n) => jsonLdPeople(n, out));
  for (const key of ['author', 'creator']) {
    const v = node[key];
    for (const p of Array.isArray(v) ? v : v ? [v] : []) {
      if (typeof p === 'string') out.push({ name: p });
      else if (p && typeof p === 'object') out.push({ name: p.name, url: p.url ?? (Array.isArray(p.sameAs) ? p.sameAs[0] : p.sameAs) });
    }
  }
  if (node['@graph']) jsonLdPeople(node['@graph'], out);
}

/**
 * Attribution the page itself states. `pageUrl` is cited as the source URL;
 * a link inside a "made by" phrase is kept as the person's profile URL.
 */
export function extractPageCredits(html, pageUrl) {
  const found = [];
  if (!html) return found;

  const author = metaContent(html, 'name', 'author');
  if (author) pushCredit(found, { name: author, url: pageUrl, source: `meta-author ${pageUrl}` });

  for (const m of html.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const people = [];
      jsonLdPeople(JSON.parse(m[1]), people);
      for (const p of people) pushCredit(found, { name: p.name, url: p.url ?? pageUrl, source: `json-ld ${pageUrl}` });
    } catch {
      /* malformed JSON-LD: no evidence */
    }
  }

  // Footer if the page has one, else the tail of the body.
  const footer = /<footer\b[\s\S]*?<\/footer>/i.exec(html)?.[0] ?? html.slice(-4000);
  const byPhrase = /\b(?:made|built|created|designed|developed|crafted|lavet|udviklet|bygget|skabt)\s+(?:with\s+\S+\s+)?(?:by|af)\s*(?:<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>|([^<|·\n]{2,60}))/gi;
  for (const m of footer.matchAll(byPhrase)) {
    let href = null;
    try {
      href = m[1] ? new URL(m[1], pageUrl).href : null;
    } catch {
      /* malformed link: keep the name, cite the page */
    }
    pushCredit(found, { name: m[2] ?? m[3], url: href ?? pageUrl, source: `footer-made-by ${pageUrl}` });
  }
  const text = decodeEntities(footer.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ');
  for (const m of text.matchAll(/(?:©|\(c\)|copyright)\s*(?:\d{4}(?:\s*[-\u2013]\s*\d{4})?\s*)?([^.|·©]{2,60}?)(?=\s*(?:[.|·]|all rights|alle rettigheder|$))/gi)) {
    const holder = m[1].trim();
    // Map tile attributions and run-on footer text are not a creator.
    if (MAP_ATTRIBUTION.test(holder) || holder.split(/\s+/).length > 5) continue;
    pushCredit(found, { name: holder, url: pageUrl, source: `footer-copyright ${pageUrl}` });
  }
  return found;
}

/** humans.txt: `Name: X`, `Developer: X`, `Twitter: @x`, `GitHub: url`. */
export function extractHumansTxt(body, url) {
  const found = [];
  if (!body || /<html/i.test(body)) return found; // SPA fallback page, not a humans.txt
  for (const line of body.split('\n')) {
    const m = /^\s*(name|developer|designer|author|creator|founder|github|twitter|x)\s*:\s*(.+)$/i.exec(line);
    if (!m || EMAIL.test(m[2])) continue;
    const [, key, value] = m;
    const v = value.trim();
    if (/^(github|twitter|x)$/i.test(key)) {
      pushCredit(found, /^https?:/.test(v) ? { handle: v.split('/').filter(Boolean).pop(), url: v, source: `humans.txt ${url}` } : { handle: v, url, source: `humans.txt ${url}` });
    } else {
      pushCredit(found, { name: v, url, source: `humans.txt ${url}` });
    }
  }
  return found;
}

/** github.com/<owner>/<repo>[/...] -> {owner, repo} */
export function parseGithubRepo(url) {
  try {
    const u = new URL(url);
    if (!/^(www\.)?github\.com$/.test(u.hostname)) return null;
    const [owner, repo] = u.pathname.split('/').filter(Boolean);
    return owner && repo ? { owner, repo: repo.replace(/\.git$/, '') } : null;
  } catch {
    return null;
  }
}

/**
 * Repo owner via the GitHub API: login, profile name, blog. Unauthenticated by
 * default (60 req/h per IP); set GITHUB_TOKEN (e.g. `$(gh auth token)`) to
 * lift that. Returns {found, gap}: gap names why nothing could be read, so a
 * rate limit is reported instead of passing as "no evidence".
 */
export async function githubOwnerCredit(githubUrl, opts = {}, token = process.env.GITHUB_TOKEN) {
  const parsed = parseGithubRepo(githubUrl);
  if (!parsed) return { found: [], gap: null };
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const repoApi = `https://api.github.com/repos/${parsed.owner}/${parsed.repo}`;
  const repo = await fetchPage(repoApi, { ...opts, headers });
  if (repo.verdict !== 'ok') return { found: [], gap: `github api ${repoApi}: ${repo.detail}` };
  let owner;
  try {
    owner = JSON.parse(repo.body).owner;
  } catch {
    return { found: [], gap: `github api ${repoApi}: unreadable response` };
  }
  if (!owner?.login) return { found: [], gap: null };
  const userApi = `https://api.github.com/users/${owner.login}`;
  const user = await fetchPage(userApi, { ...opts, headers });
  let profile = {};
  try {
    if (user.verdict === 'ok') profile = JSON.parse(user.body);
  } catch {
    /* login alone is still evidence */
  }
  const found = [];
  pushCredit(found, { name: profile.name, handle: owner.login, url: owner.html_url ?? `https://github.com/${owner.login}`, source: `github-owner ${userApi}` });
  if (profile.blog && /^https?:\/\//.test(profile.blog)) {
    pushCredit(found, { handle: owner.login, url: profile.blog, source: `github-blog ${userApi}` });
  }
  return { found, gap: null };
}

const norm = (s) => (s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9æøå]/g, '');

/**
 * ok = evidence names the catalog author; mismatch = evidence names someone
 * else; missing = catalog has no real author but evidence names one;
 * unknown = no public evidence either way.
 */
export function creditStatus(catalogAuthor, found) {
  const catalog = (catalogAuthor ?? '').replace(/^contributor:\s*/i, '').trim();
  if (found.length === 0) return 'unknown';
  if (PLACEHOLDER_AUTHORS.test(catalog)) return 'missing';
  const c = norm(catalog);
  // A 1-2 character author would substring-match almost anything.
  if (c.length < 3) return 'unknown';
  const matches = found.some((f) =>
    [f.name, f.handle].some((v) => {
      const n = norm(v);
      return n.length >= 3 && (n.includes(c) || c.includes(n));
    }),
  );
  return matches ? 'ok' : 'mismatch';
}

async function gatherCredit(row, demo, opts) {
  const found = [];
  if (demo?.verdict === 'ok') {
    for (const f of extractPageCredits(demo.html, demo.finalUrl)) pushCredit(found, f);
    const humansUrl = new URL('/humans.txt', demo.finalUrl).href;
    const humans = await fetchPage(humansUrl, { ...opts, retries: 0 });
    if (humans.verdict === 'ok' && !(humans.type ?? '').includes('html')) {
      for (const f of extractHumansTxt(humans.body, humansUrl)) pushCredit(found, f);
    }
  }
  const gaps = [];
  if (row.githubUrl) {
    const gh = await githubOwnerCredit(row.githubUrl, opts);
    for (const f of gh.found) pushCredit(found, f);
    if (gh.gap) gaps.push(gh.gap);
  }
  // "© 2026 Example Atlas" names the product, not who made it, unless the
  // catalog credits that same name (Example Labs builds and names Example Labs).
  const product = norm(row.title);
  const author = norm(row.author);
  const kept = found.filter((f) => f.handle || !product || norm(f.name) !== product || norm(f.name) === author);
  return { catalog: row.author ?? null, found: kept, status: creditStatus(row.author, kept), gaps };
}

// www.x.dk -> x.dk: an apex/www hop is housekeeping, not a moved site.
const bareHost = (u) => {
  try {
    return new URL(u).host.replace(/^www\./, '');
  } catch {
    return null;
  }
};

/** Audit one catalog row (the shape GET /api/vibes returns). */
export async function auditRow(row, { fetchImpl = fetch, lookup, sharedImageCount = 1, retries, delayMs } = {}) {
  const reasons = [];
  let status = 'ok';
  const bump = (s) => {
    if (s === 'dead' || (s === 'suspect' && status === 'ok')) status = s;
  };
  let live = { title: null, description: null, h1: null };
  let demo = null;

  const targets = [
    ['demo', row.demoUrl],
    ['github', row.githubUrl],
  ];
  for (const [label, url] of targets) {
    if (!url) continue;
    // npm/pypi pages sit behind a bot wall; ask their API instead.
    const res = await fetchPage(apiEquivalent(url) ?? url, { fetchImpl, lookup, retries, delayMs });
    if (res.verdict === 'dead') {
      bump('dead');
      reasons.push(`${label} ${url}: ${res.detail}`);
    } else if (res.verdict === 'private') {
      // Never read: no title, description or credit from a non-public address.
      bump('suspect');
      reasons.push(`${label} ${url}: ${res.detail}`);
    } else if (res.verdict !== 'ok') {
      bump('suspect');
      reasons.push(`${label} ${url}: ${res.detail} (${res.verdict}, not proven dead)`);
    } else {
      if (label === 'demo') {
        demo = res;
        live = extractPageMeta(res.html);
      }
      if (bareHost(res.finalUrl) !== bareHost(url)) {
        bump('suspect');
        reasons.push(`${label} ${url}: redirects to another host ${res.finalUrl}`);
      }
    }
  }
  if (!row.demoUrl && !row.githubUrl) {
    bump('suspect');
    reasons.push('no demo or github URL');
  }

  const img = placeholderImageReason(row.imageUrl, sharedImageCount);
  if (img) {
    bump('suspect');
    reasons.push(img);
  }

  const credit = await gatherCredit(row, demo, { fetchImpl, lookup, retries, delayMs });

  return {
    id: row.id,
    slug: row.slug,
    status,
    reasons,
    urls: { demo: row.demoUrl ?? null, github: row.githubUrl ?? null, image: row.imageUrl ?? null },
    live,
    // The public API serves one description: Danish, falling back to English
    // when description_da is null. description_en is not exposed publicly.
    catalog: { title: row.title ?? null, description_da: row.description ?? null, description_en: null },
    credit,
  };
}

export async function auditCatalog(rows, opts = {}) {
  const imageCounts = new Map();
  for (const r of rows) if (r.imageUrl) imageCounts.set(r.imageUrl, (imageCounts.get(r.imageUrl) ?? 0) + 1);
  const out = [];
  for (const row of rows) {
    try {
      out.push(await auditRow(row, { ...opts, sharedImageCount: imageCounts.get(row.imageUrl) ?? 1 }));
    } catch (err) {
      out.push({
        id: row.id,
        slug: row.slug,
        status: 'suspect',
        reasons: [`audit error: ${err?.message ?? err}`],
        urls: { demo: row.demoUrl ?? null, github: row.githubUrl ?? null, image: row.imageUrl ?? null },
        live: { title: null, description: null, h1: null },
        catalog: { title: row.title ?? null, description_da: row.description ?? null, description_en: null },
        credit: { catalog: row.author ?? null, found: [], status: 'unknown', gaps: [] },
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- hashing ---

/**
 * Hash of what a model judges: status, reasons, URLs, live metadata, catalog
 * text and page-stated credit. GitHub-owner credit and `gaps` are left out:
 * a rate limit that drops or restores those entries is not a change in the row.
 */
export function rowHash(r) {
  const material = {
    status: r.status,
    reasons: r.reasons,
    urls: r.urls,
    live: r.live,
    credit: (r.credit?.found ?? []).filter((f) => !/^github-/.test(f.source)).map((f) => [f.name, f.handle, f.url, f.source]),
    catalog: r.catalog,
    author: r.credit?.catalog ?? null,
  };
  return createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 16);
}

async function main() {
  const i = process.argv.indexOf('--base');
  const base = i > -1 ? process.argv[i + 1] : DEFAULT_BASE;
  let rows;
  try {
    const res = await fetch(`${base}/api/vibes`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    rows = await res.json();
  } catch (err) {
    console.error(`audit-vibes: could not read ${base}/api/vibes: ${err?.message ?? err}`);
    return;
  }
  await emitAuditRun('vibes', await auditCatalog(rows), { hash: rowHash });
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err) => console.error(`audit-vibes crashed: ${err?.stack ?? err}`)).finally(() => process.exit(0));
}
