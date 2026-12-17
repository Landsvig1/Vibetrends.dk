#!/usr/bin/env node
/**
 * Read-only audit of /cli and /mcp entries: does the install command we show
 * point at something that exists, and does the source link still hold?
 *
 * Reads the PUBLIC API only (no secrets, runs in a cloud routine). Every
 * request goes through guardedFetch (scripts/audits/net.mjs), so a catalog
 * URL or redirect pointing at a private address is reported, not fetched.
 * Every check is deterministic HTTP; a Haiku routine (.claude/routines/audit-cli-mcp.md)
 * judges the flagged rows against upstream READMEs afterwards.
 *
 * Usage: node scripts/audits/cli-mcp.mjs [--base URL] [--prev issue-body.md]
 *          [--state-out state.txt] [--full] [--cap 25]
 * Prints JSONL to stdout, one object per row:
 *   { id, slug, category, status: ok|dead|suspect, reasons[], installCommand, sourceUrl,
 *     resolved, credit: { catalog, found[], status: ok|missing|mismatch|unknown, gaps? },
 *     hash, changed, judge, deferred }
 * `hash` changes only when something a judge would look at changes (see rowHash).
 * --prev/--state-out/--cap/--full and the delta fields come from the shared
 * state module (scripts/audits/state.mjs, see .claude/routines/README.md).
 * stderr gets one JSON summary line. Always exits 0: findings are data.
 *
 * Env: GITHUB_TOKEN (read-only use, e.g. `GITHUB_TOKEN=$(gh auth token)`).
 * Unauthenticated GitHub allows 60 calls an hour and one run needs ~50, so a
 * second run within the hour reports every repo as "could not verify".
 */
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { apiEquivalent } from '../check-submission-urls.mjs';
import { emitAuditRun } from './state.mjs';
import { guardedFetch } from './net.mjs';

const DEFAULT_BASE = 'https://vibetrends.dk';
const TIMEOUT_MS = 15000;
const RETRIES = 2;
const UA = 'vibetrends-catalog-audit (+https://vibetrends.dk)';

// --- install command parsing -------------------------------------------------

const isFlag = (t) => t.startsWith('-');
const isUrl = (t) => /^https?:\/\//.test(t);

/**
 * Reduce an install command to what can be verified.
 * Returns one of:
 *   { kind: 'npm' | 'pypi' | 'brew' | 'go' | 'crate' | 'docker', pkg }
 *   { kind: 'git', url }        (uv tool install git+https://..., pip install git+...)
 *   { kind: 'remote', url }     (hosted MCP endpoint)
 *   { kind: 'local', detail }   (localhost endpoint or a local checkout, nothing to check)
 *   { kind: 'unparseable', detail }
 */
export function parseInstall(command) {
  if (!command || typeof command !== 'string') return { kind: 'unparseable', detail: 'empty install command' };
  const cmd = command.trim();
  if (/[|;&><]|\$\(|`/.test(cmd)) return { kind: 'unparseable', detail: 'shell operators in command' };

  const tokens = cmd.split(/\s+/);
  if (tokens.length === 1 && isUrl(tokens[0])) return remoteOrLocal(tokens[0]);
  return parseTokens(tokens);
}

function parseTokens(tokens) {
  const [bin, ...rest] = tokens;
  const args = rest.filter((t) => !isFlag(t));
  const unparseable = { kind: 'unparseable', detail: `unrecognised shape: ${tokens.join(' ')}` };

  switch (bin) {
    case 'npx':
    case 'pnpx':
    case 'bunx':
      return pkgOr(args[0], 'npm', unparseable);
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'bun':
      if (!['install', 'i', 'add'].includes(args[0])) return unparseable;
      return pkgOr(args[1], 'npm', unparseable);
    case 'pip':
    case 'pip3':
    case 'pipx':
      if (args[0] !== 'install') return unparseable;
      return pkgOr(args[1], 'pypi', unparseable);
    case 'uvx': {
      const from = valueOf(rest, '--from');
      return pkgOr(from ?? args[0], 'pypi', unparseable);
    }
    case 'uv':
      if (args[0] === 'tool' && args[1] === 'install') return pkgOr(args[2], 'pypi', unparseable);
      if (args[0] === 'pip' && args[1] === 'install') return pkgOr(args[2], 'pypi', unparseable);
      if (rest.includes('--directory') || args[0] === 'run') {
        return { kind: 'local', detail: 'runs from a local checkout' };
      }
      return unparseable;
    case 'brew':
      if (args[0] !== 'install') return unparseable;
      return pkgOr(args[1], 'brew', unparseable);
    case 'go':
      if (args[0] !== 'install') return unparseable;
      return pkgOr(args[1], 'go', unparseable);
    case 'cargo':
      if (args[0] !== 'install') return unparseable;
      return pkgOr(args[1], 'crate', unparseable);
    case 'docker':
      return parseDocker(rest, unparseable);
    case 'claude':
      return parseClaudeMcpAdd(rest, unparseable);
    default:
      return unparseable;
  }
}

/** `claude mcp add [opts] <name> <url>` or `claude mcp add [opts] <name> -- <cmd...>` */
function parseClaudeMcpAdd(rest, unparseable) {
  if (rest[0] !== 'mcp' || rest[1] !== 'add') return unparseable;
  const dashdash = rest.indexOf('--');
  if (dashdash !== -1) {
    const inner = rest.slice(dashdash + 1);
    if (inner.length === 0) return unparseable;
    return parseTokens(inner);
  }
  // Remote transport: the last token is the URL.
  const last = rest[rest.length - 1];
  if (isUrl(last)) return remoteOrLocal(last);
  return unparseable;
}

function parseDocker(rest, unparseable) {
  if (rest[0] !== 'run') return unparseable;
  // Flags that take a value; the image is the first bare token after them.
  const valued = new Set(['-e', '--env', '-v', '--volume', '-p', '--publish', '--name', '--env-file', '--network', '-w', '--workdir', '--entrypoint', '-u', '--user']);
  for (let i = 1; i < rest.length; i++) {
    const t = rest[i];
    if (valued.has(t)) { i++; continue; }
    if (isFlag(t)) continue;
    return { kind: 'docker', pkg: normalisePkg(t, 'docker') };
  }
  return unparseable;
}

function valueOf(tokens, flag) {
  const i = tokens.indexOf(flag);
  return i !== -1 ? tokens[i + 1] : undefined;
}

function pkgOr(spec, kind, fallback) {
  if (!spec || isFlag(spec)) return fallback;
  if (spec.startsWith('git+')) return { kind: 'git', url: spec.slice(4).replace(/\.git$/, '').replace(/@[^/]*$/, '') };
  if (isUrl(spec) || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('~')) {
    return { kind: 'local', detail: `installs from a path or URL: ${spec}` };
  }
  return { kind, pkg: normalisePkg(spec, kind) };
}

/** Strip versions and extras: left-pad@1, @scope/pkg@latest, mcp[cli]>=1.0, module@latest. */
export function normalisePkg(spec, kind) {
  if (kind === 'docker') return spec.split('@')[0].replace(/:[^/]*$/, '');
  if (kind === 'npm' || kind === 'go') {
    const at = spec.lastIndexOf('@');
    return at > 0 ? spec.slice(0, at) : spec;
  }
  if (kind === 'pypi') return spec.replace(/\[.*?\]/, '').split(/[=<>!~@]/)[0];
  if (kind === 'crate') return spec.split('@')[0];
  return spec;
}

function remoteOrLocal(url) {
  try {
    const host = new URL(url).hostname;
    if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '[::1]') {
      return { kind: 'local', detail: `local endpoint ${url}` };
    }
  } catch {
    return { kind: 'unparseable', detail: `invalid URL ${url}` };
  }
  return { kind: 'remote', url };
}

// --- HTTP --------------------------------------------------------------------

/**
 * GET through the shared SSRF guard (scripts/audits/net.mjs): every hop of
 * every request, registries and api.github.com included, must resolve to a
 * public address. Retries on network errors, 408, 429 and 5xx; a 4xx is a
 * verdict. Returns one of:
 *   { status, url, json? }                   an HTTP answer
 *   { status: null, blocked, url }           a hop resolves to a non-public address
 *   { status: null, error, code? }           no answer (network, DNS, bad redirect)
 */
export async function get(url, { json = false, headers = {}, fetchImpl = globalThis.fetch, lookup } = {}) {
  let last = { status: null, error: 'no response' };
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    try {
      const res = await guardedFetch(url, {
        fetchImpl,
        ...(lookup ? { lookup } : {}),
        headers: { 'user-agent': UA, ...headers },
        timeoutMs: TIMEOUT_MS,
      });
      if (!res.ok) {
        if (res.kind === 'blocked') return { status: null, blocked: res.reason, url: res.url };
        return { status: null, error: res.reason, url: res.url }; // loop, too many or bad redirect
      }
      const out = { status: res.status, url: res.url };
      if (json && res.status >= 200 && res.status < 300) {
        try { out.json = JSON.parse(res.body); } catch { out.json = null; }
      }
      if (res.status < 500 && res.status !== 408 && res.status !== 429) return out;
      last = out;
    } catch (err) {
      // DNS errors carry err.code; undici puts socket error codes on err.cause.
      const code = err?.cause?.code ?? err?.code ?? null;
      last = { status: null, code, error: err?.name === 'TimeoutError' ? `timed out after ${TIMEOUT_MS}ms` : String(code ?? err?.message ?? err) };
    }
    if (attempt < RETRIES) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
  }
  return last;
}

// --- GitHub helpers ----------------------------------------------------------

/** owner/repo (lowercased) from any github.com URL or npm-style repository string. */
export function githubSlug(value) {
  if (!value) return null;
  const s = typeof value === 'string' ? value : value.url;
  if (!s) return null;
  if (/^github:/.test(s)) return s.slice(7).replace(/\.git$/, '').toLowerCase();
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) return s.replace(/\.git$/, '').toLowerCase(); // npm shorthand
  const m = s.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?]|$)/i);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

function githubHeaders() {
  const h = { accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) h.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return h;
}

/** Check a github repo: exists, archived, renamed. */
async function githubJson(path, ctx) {
  // Cached per run: the same repo and owner come up from the install and the
  // source checks, and unauthenticated GitHub allows only 60 calls an hour.
  ctx.cache ??= new Map();
  if (!ctx.cache.has(path)) {
    ctx.cache.set(path, get(`https://api.github.com/${path}`, { json: true, headers: githubHeaders(), fetchImpl: ctx.fetch, lookup: ctx.lookup }));
  }
  return ctx.cache.get(path);
}

async function checkGithubRepo(slug, ctx) {
  const res = await githubJson(`repos/${slug}`, ctx);
  if (res.status === 404) return { dead: `GitHub repo ${slug} not found (404)` };
  if (res.status === 403 || res.status === 429) return { unverified: `GitHub API ${res.status} for ${slug} (rate limited? set GITHUB_TOKEN)` };
  if (res.status !== 200 || !res.json) return { unverified: `GitHub API ${res.status ?? res.error} for ${slug}` };
  const out = { fullName: res.json.full_name, archived: !!res.json.archived, owner: res.json.owner?.login ?? null };
  if (res.json.archived) out.suspect = `GitHub repo ${res.json.full_name} is archived`;
  else if (res.json.full_name && res.json.full_name.toLowerCase() !== slug) {
    out.suspect = `GitHub repo ${slug} was renamed or moved to ${res.json.full_name}`;
  }
  return out;
}

// --- per-kind registry checks --------------------------------------------------

async function checkNpm(pkg, ctx) {
  const name = pkg.startsWith('@') ? `@${encodeURIComponent(pkg.slice(1))}` : encodeURIComponent(pkg);
  const res = await get(`https://registry.npmjs.org/${name}`, { json: true, fetchImpl: ctx.fetch, lookup: ctx.lookup });
  if (res.status === 404) return { dead: `npm package ${pkg} does not exist (404)` };
  if (res.status !== 200 || !res.json) return { unverified: `npm registry ${res.status ?? res.error} for ${pkg}` };
  const doc = res.json;
  const latest = doc['dist-tags']?.latest;
  const manifest = latest ? doc.versions?.[latest] : undefined;
  const registryUrl = `https://www.npmjs.com/package/${pkg}`;
  const authors = [];
  const author = parsePerson(manifest?.author ?? doc.author);
  if (author) authors.push({ ...author, url: author.url ?? registryUrl, source: 'npm author' });
  for (const m of doc.maintainers ?? []) {
    const handle = typeof m === 'string' ? parsePerson(m)?.name : m?.name;
    if (handle) authors.push({ name: null, handle, url: `https://www.npmjs.com/~${handle}`, source: 'npm maintainer' });
  }
  const out = { registryUrl, latest, repository: githubSlug(manifest?.repository ?? doc.repository), authors };
  if (manifest?.deprecated) out.suspect = `npm package ${pkg} is deprecated: ${String(manifest.deprecated).slice(0, 200)}`;
  return out;
}

async function checkPypi(pkg, ctx) {
  const res = await get(`https://pypi.org/pypi/${encodeURIComponent(pkg)}/json`, { json: true, fetchImpl: ctx.fetch, lookup: ctx.lookup });
  if (res.status === 404) return { dead: `PyPI package ${pkg} does not exist (404)` };
  if (res.status !== 200 || !res.json) return { unverified: `PyPI ${res.status ?? res.error} for ${pkg}` };
  const info = res.json.info ?? {};
  const urls = [...Object.values(info.project_urls ?? {}), info.home_page].filter(Boolean);
  const repository = urls.map(githubSlug).find(Boolean) ?? null;
  const registryUrl = `https://pypi.org/project/${pkg}/`;
  const authors = [];
  for (const [field, source] of [['author', 'pypi author'], ['maintainer', 'pypi maintainer']]) {
    const person = parsePerson(info[field]);
    if (person) authors.push({ ...person, url: registryUrl, source });
  }
  const out = { registryUrl, latest: info.version, repository, authors };
  if (info.yanked) out.suspect = `PyPI ${pkg} latest release is yanked`;
  return out;
}

async function checkBrew(pkg, ctx) {
  const parts = pkg.split('/');
  if (parts.length === 3) {
    // owner/tap/formula lives in github.com/owner/homebrew-tap
    const r = await checkGithubRepo(`${parts[0]}/homebrew-${parts[1]}`.toLowerCase(), ctx);
    return r.dead ? { dead: `Homebrew tap ${parts[0]}/${parts[1]} not found` } : { tap: `${parts[0]}/homebrew-${parts[1]}`, ...(r.unverified ? { unverified: r.unverified } : {}) };
  }
  for (const type of ['formula', 'cask']) {
    const res = await get(`https://formulae.brew.sh/api/${type}/${encodeURIComponent(pkg)}.json`, { json: true, fetchImpl: ctx.fetch, lookup: ctx.lookup });
    if (res.status === 200) return { registryUrl: `https://formulae.brew.sh/${type}/${pkg}`, repository: githubSlug(res.json?.homepage) };
    if (res.status !== 404) return { unverified: `formulae.brew.sh ${res.status ?? res.error} for ${pkg}` };
  }
  return { dead: `Homebrew formula or cask ${pkg} does not exist (404)` };
}

/** proxy.golang.org escapes capitals as !lowercase. */
export function goEscape(path) {
  return path.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);
}

async function checkGo(pkg, ctx) {
  // `go install` takes a package path; the module may be a prefix of it.
  const segs = pkg.split('/');
  for (let n = segs.length; n >= Math.min(3, segs.length); n--) {
    const mod = segs.slice(0, n).join('/');
    const res = await get(`https://proxy.golang.org/${goEscape(mod)}/@latest`, { json: true, fetchImpl: ctx.fetch, lookup: ctx.lookup });
    if (res.status === 200) return { registryUrl: `https://pkg.go.dev/${mod}`, module: mod, latest: res.json?.Version, repository: githubSlug(mod) };
    if (res.status !== 404 && res.status !== 410) return { unverified: `proxy.golang.org ${res.status ?? res.error} for ${mod}` };
  }
  return { dead: `Go module for ${pkg} not found on proxy.golang.org` };
}

async function checkCrate(pkg, ctx) {
  const res = await get(`https://crates.io/api/v1/crates/${encodeURIComponent(pkg)}`, { json: true, fetchImpl: ctx.fetch, lookup: ctx.lookup });
  if (res.status === 404) return { dead: `crate ${pkg} does not exist (404)` };
  if (res.status !== 200 || !res.json) return { unverified: `crates.io ${res.status ?? res.error} for ${pkg}` };
  const owners = await get(`https://crates.io/api/v1/crates/${encodeURIComponent(pkg)}/owner_user`, { json: true, fetchImpl: ctx.fetch, lookup: ctx.lookup });
  const authors = (owners.json?.users ?? []).map((u) => ({ name: u.name ?? null, handle: u.login, url: u.url ?? `https://crates.io/users/${u.login}`, source: 'crates.io owner' }));
  return { registryUrl: `https://crates.io/crates/${pkg}`, latest: res.json.crate?.max_version, repository: githubSlug(res.json.crate?.repository ?? res.json.crate?.homepage), authors };
}

async function checkDocker(image, ctx) {
  if (image.startsWith('ghcr.io/')) {
    // Best effort: anonymous token, then the manifest list for :latest.
    const repo = image.slice('ghcr.io/'.length);
    const tok = await get(`https://ghcr.io/token?scope=repository:${repo}:pull`, { json: true, fetchImpl: ctx.fetch, lookup: ctx.lookup });
    if (tok.status !== 200 || !tok.json?.token) return { unverified: `ghcr.io token ${tok.status ?? tok.error} for ${repo}` };
    const res = await get(`https://ghcr.io/v2/${repo}/tags/list`, { headers: { authorization: `Bearer ${tok.json.token}` }, fetchImpl: ctx.fetch, lookup: ctx.lookup });
    if (res.status === 404) return { dead: `ghcr.io image ${repo} not found` };
    return res.status === 200 ? { registryUrl: `https://${image}` } : { unverified: `ghcr.io ${res.status ?? res.error} for ${repo}` };
  }
  if (image.includes('.') && image.split('/')[0].includes('.')) return { unverified: `registry ${image.split('/')[0]} not checked` };
  const repo = image.includes('/') ? image : `library/${image}`;
  const res = await get(`https://hub.docker.com/v2/repositories/${repo}/`, { json: true, fetchImpl: ctx.fetch, lookup: ctx.lookup });
  if (res.status === 404) return { dead: `Docker Hub image ${repo} not found (404)` };
  if (res.status !== 200) return { unverified: `Docker Hub ${res.status ?? res.error} for ${repo}` };
  return { registryUrl: `https://hub.docker.com/r/${repo}` };
}

/**
 * GET a catalog URL once per run: a hosted MCP row often uses the same URL as
 * installCommand and sourceUrl.
 */
function catalogGet(url, ctx) {
  ctx.cache ??= new Map();
  const key = `get ${url}`;
  if (!ctx.cache.has(key)) ctx.cache.set(key, get(url, { fetchImpl: ctx.fetch, lookup: ctx.lookup }));
  return ctx.cache.get(key);
}

async function checkGit(url, ctx) {
  const slug = githubSlug(url);
  if (slug) {
    const r = await checkGithubRepo(slug, ctx);
    return { repository: slug, ...r };
  }
  const res = await catalogGet(url, ctx);
  if (res.status === 404 || res.status === 410) return { dead: `git source ${url} returned ${res.status}` };
  if (res.status === null) return noResponse(`git source ${url}`, res);
  return res.status < 400 ? {} : { unverified: `git source ${url}: ${res.status}` };
}

/**
 * No HTTP answer after retries. Only a host that does not resolve is dead; a
 * timeout or reset is a network blip and must not turn into an unlist.
 */
export function noResponse(what, res) {
  // A catalog URL that points at a private or local address: report, never fetch, never dead.
  if (res.blocked) return { suspect: `${what} resolves to a non-public address (${res.blocked})` };
  if (res.code === 'ENOTFOUND') return { dead: `${what} does not resolve (DNS ENOTFOUND)` };
  return { unverified: `${what} gave no response (${res.error})` };
}

/** A hosted MCP endpoint answers GET with 401/405/406 all the time; only a 404/410 or no answer counts. */
async function checkRemote(url, ctx) {
  const res = await catalogGet(url, ctx);
  if (res.status === 404 || res.status === 410) return { dead: `MCP endpoint ${url} returned ${res.status}` };
  if (res.status === null) return noResponse(`MCP endpoint ${url}`, res);
  if (res.status >= 500) return { suspect: `MCP endpoint ${url} returned ${res.status}` };
  return { endpointStatus: res.status };
}

const CHECKS = { npm: checkNpm, pypi: checkPypi, brew: checkBrew, go: checkGo, crate: checkCrate, docker: checkDocker };

// --- source URL --------------------------------------------------------------

async function checkSource(sourceUrl, ctx) {
  if (!sourceUrl) return { suspect: 'no sourceUrl' };
  const slug = githubSlug(sourceUrl);
  if (slug && /^https?:\/\/(www\.)?github\.com\//i.test(sourceUrl)) {
    return { github: slug, ...(await checkGithubRepo(slug, ctx)) };
  }
  const api = apiEquivalent(sourceUrl);
  const res = await catalogGet(api ?? sourceUrl, ctx);
  if (res.status === 404 || res.status === 410) return { dead: `sourceUrl ${sourceUrl} returned ${res.status}` };
  if (res.status === null) return noResponse(`sourceUrl ${sourceUrl}`, res);
  if (res.status >= 500) return { suspect: `sourceUrl ${sourceUrl} returned ${res.status}` };
  // 401/403/405 etc: blocked or not a GET endpoint (a hosted MCP URL), not proven dead.
  if (res.status >= 400) return { note: `sourceUrl ${sourceUrl} answered ${res.status} (not proven dead)` };
  return {};
}

// --- credit ------------------------------------------------------------------

const EMAIL = /[^\s<>()]+@[^\s<>()]+\.[a-z]{2,}/gi;

/**
 * npm/PyPI person: an object {name, email, url} or "Name <email> (url)".
 * Emails are dropped on purpose: public name, handle and profile link only.
 */
export function parsePerson(value) {
  if (!value) return null;
  let name;
  let url = null;
  if (typeof value === 'string') {
    const m = value.match(/\(([^)]+)\)/);
    if (m && /^https?:\/\//.test(m[1].trim())) url = m[1].trim();
    name = value.replace(/<[^>]*>/g, '').replace(/\([^)]*\)/g, '');
  } else {
    name = value.name;
    url = typeof value.url === 'string' && /^https?:\/\//.test(value.url) ? value.url : null;
  }
  name = String(name ?? '').replace(EMAIL, '').replace(/\s+/g, ' ').trim();
  if (!name || name.toLowerCase() === 'unknown') return null;
  return { name, handle: null, url };
}

/** Compact form for comparison: lowercase, no diacritics, letters and digits only. */
export function compact(s) {
  // Danish letters do not decompose under NFKD; transliterate them first.
  return String(s ?? '').replace(/æ/gi, 'ae').replace(/ø/gi, 'o').replace(/å/gi, 'a').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Bot account placeholders (agent_<hex>) are not a credit. */
const isPlaceholder = (dev) => !dev || !dev.trim() || /^agent_[0-9a-f]+$/i.test(dev.trim());

export function creditMatches(catalog, person) {
  const c = compact(catalog);
  if (!c) return false;
  return [person.name, person.handle].some((v) => {
    const f = compact(v);
    if (!f) return false;
    if (f === c) return true;
    // "acme" vs "ACME Corporation"; never on very short strings.
    return Math.min(f.length, c.length) >= 4 && (f.includes(c) || c.includes(f));
  });
}

/** GitHub owner of a repo as a credit candidate, with profile name, blog and org flag. */
async function githubOwner(login, ctx) {
  const res = await githubJson(`users/${login}`, ctx);
  const u = res.json;
  // A failed lookup is a gap, not evidence: the handle comes from the URL,
  // but without the profile name a real-name credit cannot be compared.
  if (res.status !== 200 || !u) {
    return { gap: `GitHub profile ${login}: ${res.status ?? res.error}`, person: { name: null, handle: login, url: `https://github.com/${login}`, source: 'github owner' } };
  }
  return { person: {
    name: u.name ?? null,
    handle: u.login,
    url: u.html_url ?? `https://github.com/${u.login}`,
    source: u.type === 'Organization' ? 'github org' : 'github user',
    ...(u.blog ? { blog: `https://${u.blog.trim().replace(/^https?:\/*/i, '')}` } : {}),
    isOrg: u.type === 'Organization',
  } };
}

/**
 * Compare the catalog's developer with public attribution. Never guesses:
 * every entry in `found` carries the public URL it was read from.
 */
export async function checkCredit(row, resolved, ctx) {
  const catalog = row.developer ?? null;
  const found = [...(resolved.install?.authors ?? [])];
  const logins = new Set();
  const sourceOwner = resolved.source?.fullName?.split('/')[0] ?? resolved.source?.github?.split('/')[0];
  if (sourceOwner) logins.add(sourceOwner.toLowerCase());
  for (const slug of [resolved.install?.repository, resolved.install?.fullName?.toLowerCase()]) {
    if (slug) logins.add(slug.split('/')[0]);
  }
  const gaps = [];
  for (const login of logins) {
    const { person, gap } = await githubOwner(login, ctx);
    found.push(person);
    if (gap) gaps.push(gap);
  }

  const reasons = [];
  let status;
  if (isPlaceholder(catalog)) {
    status = found.length ? 'missing' : 'unknown';
    if (found.length) reasons.push(`credit missing (catalog has ${catalog ? `placeholder ${catalog}` : 'none'}); public attribution: ${[...new Set(found.map((f) => f.handle ?? f.name))].join(', ')}`);
  } else if (!found.length) {
    status = 'unknown';
  } else if (found.some((f) => creditMatches(catalog, f))) {
    status = 'ok';
  } else if (gaps.length) {
    // No match, but part of the evidence is missing: never call that a mismatch.
    status = 'unknown';
    reasons.push(`could not verify: credit (${gaps.join('; ')})`);
  } else {
    status = 'mismatch';
    reasons.push(`credit mismatch: catalog says ${catalog}, public attribution is ${found.map((f) => `${f.handle ?? f.name} (${f.source})`).join(', ')}`);
    // A wrapper credited to the product it wraps: the catalog name appears in
    // the package or slug, but nobody by that name published it.
    const pkg = compact(resolved.target?.pkg ?? '') + compact(row.slug);
    if (compact(catalog).length >= 3 && pkg.includes(compact(catalog))) {
      reasons.push(`credit may name the wrapped product (${catalog}) instead of the wrapper's author`);
    }
  }
  return { credit: { catalog, found, status, ...(gaps.length ? { gaps } : {}) }, reasons };
}

/**
 * Short stable hash of the parts of a result worth re-judging. Deliberately
 * leaves out values that move without anything being wrong (latest version,
 * the HTTP status a hosted MCP endpoint gives a GET), so a weekly delta run
 * only re-judges rows whose catalog data or verdict actually changed.
 */
const isTransient = (reason) => reason.startsWith('could not verify:') || reason.includes('(not proven dead)');

export function rowHash(r) {
  // Transient reasons (a 403, a rate limit, a timeout) and the GitHub data they
  // gate stay out, so a flaky API never looks like a catalog change. A real
  // archive or rename still moves the hash through its own reason.
  const reasons = r.reasons.filter((x) => !isTransient(x)).sort();
  const stable = {
    installCommand: r.installCommand ?? null,
    sourceUrl: r.sourceUrl ?? null,
    status: r.status === 'dead' || reasons.length ? r.status : 'ok',
    reasons,
    target: r.resolved?.target ?? null,
    pkgRepo: r.resolved?.install?.repository ?? null,
    credit: r.credit
      ? {
          catalog: r.credit.catalog,
          found: r.credit.found.filter((f) => !f.source.startsWith('github')).map((f) => `${f.source}:${f.handle ?? f.name}`).sort(),
        }
      : null,
  };
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 12);
}

// --- row audit ---------------------------------------------------------------

export async function auditRow(row, ctx = { fetch: globalThis.fetch }) {
  const reasons = [];
  let dead = false;
  let suspect = false;
  const target = parseInstall(row.installCommand);
  const resolved = { target };

  const take = (r) => {
    if (r.dead) { dead = true; reasons.push(r.dead); }
    if (r.suspect) { suspect = true; reasons.push(r.suspect); }
    if (r.unverified) { suspect = true; reasons.push(`could not verify: ${r.unverified}`); }
  };

  if (target.kind === 'unparseable') {
    suspect = true;
    reasons.push(`unparseable install command (${target.detail})`);
  } else if (target.kind === 'local') {
    resolved.install = { note: target.detail };
  } else if (target.kind === 'remote') {
    const r = await checkRemote(target.url, ctx);
    resolved.install = r;
    take(r);
  } else if (target.kind === 'git') {
    const r = await checkGit(target.url, ctx);
    resolved.install = r;
    take(r);
  } else {
    const r = await CHECKS[target.kind](target.pkg, ctx);
    resolved.install = r;
    take(r);
  }

  const src = await checkSource(row.sourceUrl, ctx);
  resolved.source = src;
  take(src);
  if (src.note) reasons.push(src.note);

  const { credit, reasons: creditReasons } = await checkCredit(row, resolved, ctx);
  if (creditReasons.length) { suspect = true; reasons.push(...creditReasons); }

  // The package's own repository link vs the repo we credit.
  const pkgRepo = resolved.install?.repository;
  const ourRepo = src.github ?? githubSlug(row.sourceUrl);
  const ourRepoNow = src.fullName?.toLowerCase();
  // Without src.fullName (GitHub 403) a rename cannot be ruled out: skip, don't flap.
  if (pkgRepo && ourRepo && ourRepoNow && pkgRepo !== ourRepo && pkgRepo !== ourRepoNow && target.kind !== 'git') {
    suspect = true;
    reasons.push(`package repository ${pkgRepo} disagrees with sourceUrl ${ourRepo}`);
  }

  const result = {
    id: row.id,
    slug: row.slug,
    category: row.category,
    status: dead ? 'dead' : suspect ? 'suspect' : 'ok',
    reasons,
    installCommand: row.installCommand,
    sourceUrl: row.sourceUrl,
    resolved,
    credit,
  };
  result.hash = rowHash(result);
  return result;
}

export async function fetchRows(base, ctx = { fetch: globalThis.fetch }) {
  const rows = [];
  for (const path of ['/api/cli', '/api/mcp-servers']) {
    const res = await get(`${base}${path}`, { json: true, fetchImpl: ctx.fetch, lookup: ctx.lookup });
    if (res.status !== 200 || !Array.isArray(res.json)) throw new Error(`${path} returned ${res.status ?? res.error}`);
    rows.push(...res.json);
  }
  const seen = new Set();
  return rows.filter((r) => r.category !== 'Host' && !seen.has(r.id) && seen.add(r.id));
}

export async function runAudit(base = DEFAULT_BASE, ctx = { fetch: globalThis.fetch }) {
  const rows = await fetchRows(base, ctx);
  const out = [];
  // Small batches: polite to registries and the GitHub rate limit.
  for (let i = 0; i < rows.length; i += 4) {
    out.push(...(await Promise.all(rows.slice(i, i + 4).map((r) => auditRow(r, ctx)))));
  }
  return out;
}

async function main() {
  const i = process.argv.indexOf('--base');
  const base = i !== -1 ? process.argv[i + 1] : DEFAULT_BASE;
  try {
    // Rows already carry `hash` (rowHash); planRun keys them by `id`.
    await emitAuditRun('cli-mcp', await runAudit(base), { hash: rowHash });
  } catch (err) {
    // Exit 0 regardless; empty stdout tells the routine the run failed.
    console.error(JSON.stringify({ lane: 'cli-mcp', error: String(err?.message ?? err) }));
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main();
