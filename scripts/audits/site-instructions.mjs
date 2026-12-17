#!/usr/bin/env node
/**
 * Read-only audit of vibetrends.dk's own instructions: do the agent-facing
 * files, the OpenAPI document and the connect snippets still agree with what
 * production serves?
 *
 * Reads the PUBLIC site only, so it runs in a cloud session with no secrets.
 * Every HTTP call is a GET, except two JSON-RPC reads to the MCP endpoint
 * (`initialize` and `tools/list`). It never calls a write route: a POST-only
 * route is probed with a GET, where 405 proves the route exists and the
 * framework's HTML 404 proves it does not.
 *
 * Emits one JSON object per surface on stdout (README shape, delta fields
 * from scripts/audits/state.mjs planRun):
 *
 *   {id, status: ok|broken|suspect, reasons[], contentHash,
 *    checks: [{claim, check, status, detail}],
 *    hash, changed, judge, deferred}
 *
 * `id` is the surface path, or `/api/mcp:tools` (the tools/list schemas) and
 * `/api/mcp:initialize` (the initialize result, including its
 * `instructions`). A check stated by several surfaces is listed under each.
 * `contentHash` hashes what the routine's model reads there (null for hub
 * pages: not read by the model, and their catalog lists change daily).
 * `hash` (rowHash) covers contentHash plus status and reasons; planRun
 * compares it with the previous run's state to set `judge`. One JSON summary
 * line goes to stderr.
 *
 * broken = a documented path, link, tool or number is wrong; suspect = a
 * human or the routine model should look (blocked 403/429, a path missing
 * from the OpenAPI document, an unexpected status). Prose claims that need
 * reading ("returns X") are the routine's job, not this script's.
 *
 * Exit code is always 0: this is a reporter, not a gate.
 *
 * Usage: node scripts/audits/site-instructions.mjs [--base https://vibetrends.dk] [--repo .]
 *          [--prev <issue body file>] [--state-out <file>] [--cap N] [--full]
 *          [--dump <dir>]   write each model-read surface's text to <dir>/<dumpName(id)>
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { emitAuditRun } from './state.mjs';
import { guardedFetch } from './net.mjs';

const DEFAULT_BASE = 'https://vibetrends.dk';
const TIMEOUT_MS = 15000;
const CONCURRENCY = 6;
const UA = 'vibetrends-site-instructions-audit (+https://vibetrends.dk)';

/** Agent-facing files and pages, by how their text is read. */
export const SURFACES = [
  { path: '/llms.txt', kind: 'text', agentFile: true },
  { path: '/ai.txt', kind: 'text', agentFile: true },
  { path: '/ara.json', kind: 'json', agentFile: true },
  { path: '/capability.json', kind: 'json', agentFile: true },
  { path: '/agent-permissions.json', kind: 'json', agentFile: true },
  { path: '/llm-ld.json', kind: 'json', agentFile: true },
  { path: '/api/openapi.json', kind: 'json', agentFile: true },
  { path: '/agent-guide', kind: 'html', agentFile: true },
  // Hub pages print the site's own API URL and `claude mcp add` recipe. Their
  // text, including user-submitted catalog descriptions, only ever yields
  // GETs to this site's own host: external links on them are never fetched
  // (catalog links belong to the other audit lanes).
  { path: '/', kind: 'html', agentFile: false },
  { path: '/skills', kind: 'html', agentFile: false },
  { path: '/vibes', kind: 'html', agentFile: false },
  { path: '/cli', kind: 'html', agentFile: false },
  { path: '/mcp', kind: 'html', agentFile: false },
];

const TOOL_PREFIXES = ['search', 'submit', 'upvote', 'get', 'list', 'create', 'reply', 'request'];
const TOOL_RE = new RegExp(`\\b(?:${TOOL_PREFIXES.join('|')})_[a-z_]*[a-z]\\b`, 'g');

// ---------------------------------------------------------------------------
// Text extraction

// fromCodePoint throws above U+10FFFF; a hostile page must not crash the run.
const codePoint = (n) => (Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '\ufffd');

export function decodeEntities(s) {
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

/** Visible text of an HTML page: scripts, styles and tags dropped. */
export function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]*>/g, ' '),
  ).replace(/[ \t]+/g, ' ');
}

/** Every string value in a JSON document, plus keys that are paths. */
export function jsonStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => jsonStrings(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k.startsWith('/')) out.push(k); // agent-permissions.json keys its policy by path
      jsonStrings(v, out);
    }
  }
  return out;
}

/** Short content hash, for the routine's delta runs. */
export const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

const trimUrl = (u) => u.replace(/[),.;:'"`>\]}*]+$/, '');

/** Absolute http(s) URLs in a text, trailing prose punctuation removed. */
export function extractUrls(text) {
  const out = new Set();
  for (const m of text.matchAll(/https?:\/\/[^\s"'`<>()\]\\]+/g)) {
    const u = trimUrl(m[0]);
    if (u.includes('{') || u.includes('<')) continue; // placeholder like {SUPABASE_URL}
    out.add(u);
  }
  return [...out];
}

/**
 * Site-relative paths an instruction tells an agent to call: `/api/...`,
 * discovery files, and hub `?format=json` feeds. Paths that are part of an
 * absolute URL are left to extractUrls.
 */
export function extractPaths(text) {
  const out = new Set();
  // Shell-style alternation, `/api/{skills,vibes}/{id}/upvote`, names one path each.
  const expanded = text.replace(/(\S*)\{([\w-]+(?:,[\w-]+)+)\}(\S*)/g, (_, pre, alts, post) =>
    alts.split(',').map((a) => pre + a + post).join(' '),
  );
  // A trailing `/*` is a glob (agent-permissions.json disallowed_paths), not a route.
  const re = /(?<![\w.~/:-])\/(?:api\/[\w\-./{}]*[\w}](?![\w}]|\/\*)|[\w-]+\.(?:txt|json|xml)|(?:skills|vibes|cli|mcp|forum|blog)\?format=json)(?:\?[\w=&\-:.,%]+)?/g;
  for (const m of expanded.matchAll(re)) out.add(trimUrl(m[0]));
  return [...out];
}

/** MCP tool names an instruction mentions. */
export function extractToolNames(text) {
  return [...new Set(text.match(TOOL_RE) ?? [])];
}

/** Explicit "N tools" / "N værktøjer" counts. */
export function extractToolCounts(text) {
  return [...text.matchAll(/\b(\d+)\s+(?:MCP[- ])?(?:tools|værktøjer)\b/gi)].map((m) => ({
    claim: m[0],
    n: Number(m[1]),
  }));
}

/** The MCP endpoint URLs a connect snippet points at. */
export function extractMcpSnippets(text) {
  const out = [];
  for (const m of text.matchAll(/claude\s+mcp\s+add\s+--transport\s+(?:http|sse)\s+(\S+)\s+(https?:\/\/\S+)/g)) {
    out.push({ claim: m[0].replace(/\s+/g, ' '), key: m[1], url: trimUrl(m[2]) });
  }
  for (const m of text.matchAll(/"(url|httpUrl)"\s*:\s*"(https?:\/\/[^"]+)"/g)) {
    out.push({ claim: `"${m[1]}": "${m[2]}"`, url: m[2] });
  }
  return out;
}

/** Rate-limit numbers the instructions state. */
export function extractRateClaims(text) {
  const rules = [
    { key: 'agentWritePerIdentity', re: /(\d+)\s+requests?\s+per\s+hour\s+per\s+(?:resolved\s+)?identity/i },
    { key: 'agentWriteGlobal', re: /(\d+)\s+requests?\s+per\s+hour\s+across\s+all/i },
    { key: 'agentauthPerIp', re: /(\d+)\s+(?:issuances|requests)\s+per\s+IP\s+per\s+hour/i },
    { key: 'agentauthPerIp', re: /"agentauth_issuances_per_hour"\s*:\s*(\d+)/ },
  ];
  const out = [];
  for (const { key, re } of rules) {
    const m = text.match(re);
    if (m) out.push({ key, claim: m[0], n: Number(m[1]) });
  }
  return out;
}

/** Rate-limit constants from the repo source, when the repo is checked out. */
export async function readRateConstants(repoDir) {
  const num = (src, name) => {
    const m = src.match(new RegExp(`const\\s+${name}\\s*=\\s*(\\d+)\\s*;`));
    return m ? Number(m[1]) : undefined;
  };
  try {
    const rl = await readFile(path.join(repoDir, 'src/lib/rate-limit.ts'), 'utf8');
    const aa = await readFile(path.join(repoDir, 'src/app/api/agentauth/route.ts'), 'utf8');
    return {
      agentWritePerIdentity: num(rl, 'AGENT_WRITE_LIMIT'),
      agentWriteGlobal: num(rl, 'GLOBAL_AGENT_WRITE_LIMIT'),
      agentauthPerIp: num(aa, 'RATE_LIMIT'),
    };
  } catch {
    return null;
  }
}

/**
 * The creator credit the agent-facing files carry (PR #253). Every surface
 * that credits the creator must name the same person and URL.
 */
export const CREATOR = { name: 'Kasper Landsvig', url: 'https://landsvig.com' };

const MAINTAINED_BY_RE = /created and maintained by\s+([^(\n]+?)\s*\((https?:\/\/[^\s,)]+)/i;

/** Surfaces that must credit the creator, and how to read the credit there. */
export const CREDIT_SURFACES = {
  '/llms.txt': (s) => creditFromText(s.text, MAINTAINED_BY_RE),
  '/api/mcp:initialize': (s) => creditFromText(s.text, MAINTAINED_BY_RE),
  // "skabt og vedligeholdes af Kasper Landsvig (<a href=...>landsvig.com</a>":
  // the name is visible text, the URL only exists as the link's href.
  '/agent-guide': (s) => {
    const m = s.text.match(/(?:skabt og vedligeholdes af|created and maintained by)\s+([^(]+?)\s*\(/i);
    if (!m) return null;
    const name = m[1].trim();
    const href = s.raw.slice(Math.max(0, s.raw.indexOf(name))).match(/href="(https?:\/\/[^"]+)"/);
    return { name, url: href?.[1] };
  },
  '/ai.txt': (s) => creditFromText(s.text, /Creator:\s*([^(\n]+?)\s*\((https?:\/\/[^\s,)]+)/),
  '/llm-ld.json': (s) => {
    const graph = s.json?.['@graph'] ?? [];
    const node = graph.find((n) => typeof n?.['@id'] === 'string' && n['@id'].endsWith('#creator'));
    const site = graph.find((n) => n?.['@type'] === 'WebSite');
    if (!node) return null;
    return { name: node.name, url: node.url, linked: site?.creator?.['@id'] === node['@id'] };
  },
  '/api/openapi.json': (s) => {
    const c = s.json?.info?.contact;
    return c ? { name: c.name, url: c.url } : null;
  },
};

function creditFromText(text, re) {
  const m = text.match(re);
  return m ? { name: m[1].trim(), url: trimUrl(m[2]) } : null;
}

/** Compare one surface's credit with CREATOR. */
export function checkCredit(credit) {
  if (!credit) return { status: 'broken', detail: `no creator credit found; expected ${CREATOR.name} (${CREATOR.url})` };
  const problems = [];
  if (credit.name !== CREATOR.name) problems.push(`name is "${credit.name}"`);
  if ((credit.url ?? '').replace(/\/$/, '') !== CREATOR.url) problems.push(`url is ${credit.url}`);
  if (credit.linked === false) problems.push('WebSite.creator does not reference the creator node');
  return problems.length
    ? { status: 'broken', detail: `${problems.join('; ')}; expected ${CREATOR.name} (${CREATOR.url})` }
    : { status: 'ok', detail: `${CREATOR.name} (${CREATOR.url})` };
}

// ---------------------------------------------------------------------------
// OpenAPI helpers

/** `/api/forum/{id}/replies` -> regex that matches `/api/forum/abc/replies`. */
function templateRe(p) {
  return new RegExp(`^${p.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[^/]+')}$`);
}

export function openapiHas(spec, p) {
  const bare = p.split('?')[0].replace(/\{[^}]+\}/g, 'x');
  return Object.keys(spec?.paths ?? {}).some((k) => templateRe(k).test(bare));
}

// ---------------------------------------------------------------------------
// HTTP

async function request(url, { fetchImpl, method = 'GET', body, headers = {}, redirect = 'follow' } = {}) {
  try {
    const res = await fetchImpl(url, {
      method,
      body,
      redirect,
      headers: { 'user-agent': UA, ...headers },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const contentType = res.headers.get('content-type') ?? '';
    const text = await res.text().catch(() => '');
    return { status: res.status, contentType, text };
  } catch (err) {
    return { status: 0, contentType: '', text: '', error: err?.cause?.code ?? err?.message ?? String(err) };
  }
}

/**
 * Classify a GET probe of a site path. 405 means the route exists but is not a
 * GET route; the HTML 404 is Next's "no such route", while a JSON 404 is the
 * app saying "no such row" for a placeholder id.
 */
export function classifyProbe(r, { templated = false } = {}) {
  if (r.status === 0) return { status: 'broken', detail: `unreachable: ${r.error}` };
  if (r.status >= 500) return { status: 'broken', detail: `HTTP ${r.status}` };
  if (r.status >= 200 && r.status < 300) return { status: 'ok', detail: `HTTP ${r.status}` };
  if (r.status === 405) return { status: 'ok', detail: 'HTTP 405: route exists (not a GET route)' };
  if (r.status === 404) {
    if (/json/.test(r.contentType) && templated) return { status: 'ok', detail: 'HTTP 404 JSON for placeholder id: route exists' };
    return { status: 'broken', detail: `HTTP 404 (${r.contentType.split(';')[0] || 'no content-type'}): route does not exist` };
  }
  if (r.status === 401 || r.status === 403) return { status: 'suspect', detail: `HTTP ${r.status}: a documented read needs auth` };
  return { status: 'suspect', detail: `HTTP ${r.status}` };
}

/** GET an external link through guardedFetch and classify it: {status, detail}. */
export async function probeExternal(url, { fetchImpl = fetch, lookup } = {}) {
  let r;
  try {
    r = await guardedFetch(url, { fetchImpl, lookup, headers: { 'user-agent': UA }, timeoutMs: TIMEOUT_MS });
  } catch (err) {
    return { status: 'broken', detail: `unreachable: ${err?.code ?? err?.cause?.code ?? err?.message ?? err}` };
  }
  if (r.ok) return classifyExternal({ status: r.status });
  if (r.kind === 'blocked') return { status: 'suspect', detail: `resolves to a non-public address (${r.reason})` };
  return { status: 'suspect', detail: r.reason };
}

/** External links: only a dead or missing target is broken; bot walls are suspect. */
export function classifyExternal(r) {
  if (r.status === 0) return { status: 'broken', detail: `unreachable: ${r.error}` };
  if (r.status === 404 || r.status === 410) return { status: 'broken', detail: `HTTP ${r.status}` };
  if (r.status >= 200 && r.status < 400) return { status: 'ok', detail: `HTTP ${r.status}` };
  return { status: 'suspect', detail: `HTTP ${r.status}` };
}

async function pool(items, fn, n = CONCURRENCY) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    }),
  );
  return out;
}

// ---------------------------------------------------------------------------
// The audit

// `:` not `#`: state.mjs only accepts [\w.:/@-] in ids, and one bad id
// invalidates the whole stored state (every run would become a full pass).
export const MCP_TOOLS_ID = '/api/mcp:tools';
export const MCP_INIT_ID = '/api/mcp:initialize';

const RANK = { ok: 0, suspect: 1, broken: 2 };
const byCheck = (a, b) =>
  a.check.localeCompare(b.check) || a.claim.localeCompare(b.claim) || a.status.localeCompare(b.status) || a.detail.localeCompare(b.detail);

/**
 * Group flat checks into one record per surface. Surfaces with no checks
 * (unreachable before any check ran) still get a record if they have an id.
 */
export function toRecords(checks, hashes = {}) {
  const ids = [...SURFACES.map((s) => s.path), MCP_TOOLS_ID, MCP_INIT_ID];
  for (const c of checks) for (const id of c.surfaces) if (!ids.includes(id)) ids.push(id);
  return ids
    .map((id) => {
      // Sorted, because checks arrive in pool() completion order: an unsorted
      // reasons list would move rowHash on every run and re-judge unchanged
      // surfaces.
      const own = checks
        .filter((c) => c.surfaces.includes(id))
        .map(({ claim, check, status, detail }) => ({ claim, check, status, detail }))
        .sort(byCheck);
      if (!own.length) return null;
      const status = own.reduce((worst, c) => (RANK[c.status] > RANK[worst] ? c.status : worst), 'ok');
      return {
        id,
        status,
        reasons: own.filter((c) => c.status !== 'ok').map((c) => `${c.check}: ${c.claim}: ${c.detail}`),
        contentHash: hashes[id] ?? null,
        checks: own,
      };
    })
    .filter(Boolean);
}

/**
 * The delta hash planRun keys on: what the model reads on the surface
 * (contentHash, null for hub pages) plus the mechanical verdicts Sonnet
 * confirms. A row is re-judged when either moves.
 */
export function rowHash(record) {
  return hash(JSON.stringify({ content: record.contentHash, status: record.status, reasons: record.reasons }));
}

/**
 * Run every check against `base`. Returns one record per surface (see the
 * header); never throws for an HTTP failure (that is a finding).
 */
export async function auditSiteInstructions(opts = {}) {
  const { checks, hashes, texts } = await runChecks(opts);
  if (opts.dumpDir) await dumpTexts(opts.dumpDir, texts);
  return toRecords(checks, hashes);
}

/** File name a surface's text is dumped under: `/api/mcp:tools` -> `api_mcp_tools.txt`. */
export function dumpName(id) {
  return `${id.replace(/^\//, '').replace(/[^\w.-]+/g, '_') || 'root'}.txt`;
}

/**
 * Write each model-read surface's text to `dir`, so the routine's subagents
 * read files (no network, no shell) and Sonnet can check quotes verbatim.
 */
export async function dumpTexts(dir, texts) {
  await mkdir(dir, { recursive: true });
  for (const [id, text] of Object.entries(texts)) await writeFile(path.join(dir, dumpName(id)), text);
}

/** The flat checks behind auditSiteInstructions, plus the per-surface hashes. */
export async function runChecks({ base = DEFAULT_BASE, fetchImpl = fetch, lookup, repoDir = null } = {}) {
  const findings = [];
  const hashes = {};
  const texts = {}; // id -> exactly the text its contentHash covers
  const add = (surface, claim, check, status, detail) =>
    findings.push({
      surfaces: Array.isArray(surface) ? surface : [surface],
      claim: claim.replace(/\s+/g, ' '),
      check,
      status,
      detail,
    });
  const baseUrl = new URL(base);
  /** Absolute URL for a documented path, or null if it would leave this site (`//host/x`). */
  const ownUrl = (p) => {
    try {
      const u = new URL(p.replace(/\{[^}]+\}/g, 'x'), baseUrl);
      return u.origin === baseUrl.origin ? u.href : null;
    } catch {
      return null;
    }
  };
  // One GET per absolute URL per run: the surfaces, the OpenAPI probes, the
  // documented-path probes and GET /api/mcp share it (promises, so concurrent
  // probes of the same URL wait for one request).
  const getCache = new Map();
  const get = (url) => {
    if (!getCache.has(url)) getCache.set(url, request(url, { fetchImpl }));
    return getCache.get(url);
  };
  const isOwn = (u) => {
    try {
      const h = new URL(u).hostname.replace(/^www\./, '');
      return h === baseUrl.hostname.replace(/^www\./, '');
    } catch {
      return false;
    }
  };

  // 1. Each surface is served.
  const loaded = await pool(SURFACES, async (s) => {
    const r = await get(ownUrl(s.path));
    const ok = r.status === 200;
    add(s.path, `${s.path} is served`, 'surface-served', ok ? 'ok' : 'broken', `HTTP ${r.status}${r.error ? ` ${r.error}` : ''}`);
    if (!ok) return null;
    let text = r.text;
    let json = null;
    if (s.kind === 'json') {
      try {
        json = JSON.parse(r.text);
        text = jsonStrings(json).join('\n');
      } catch {
        add(s.path, `${s.path} is valid JSON`, 'surface-json', 'broken', 'does not parse as JSON');
        return null;
      }
    } else if (s.kind === 'html') {
      text = htmlToText(r.text);
    }
    return { ...s, text, raw: r.text, json };
  });
  const surfaces = loaded.filter(Boolean);
  // Hashes of what the routine's Haiku readers read (visible text for HTML,
  // so build ids in scripts do not count as a change). Hub pages are not read
  // by the model and their catalog lists change daily, so they are not hashed.
  for (const sf of surfaces) {
    if (!sf.agentFile) continue;
    texts[sf.path] = sf.kind === 'html' ? sf.text : sf.raw;
    hashes[sf.path] = hash(texts[sf.path]);
  }
  const spec = surfaces.find((s) => s.path === '/api/openapi.json')?.json ?? null;

  // 2. The OpenAPI document: server URL, and every documented route answers.
  if (spec) {
    const server = spec.servers?.[0]?.url;
    add('/api/openapi.json', `servers[0].url = ${server}`, 'openapi-server', server === baseUrl.origin ? 'ok' : 'broken',
      server === baseUrl.origin ? 'matches the production origin' : `production origin is ${baseUrl.origin}`);
    const ops = [];
    for (const [p, item] of Object.entries(spec.paths ?? {})) {
      for (const [method, op] of Object.entries(item)) {
        if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
        ops.push({ p, method, op });
      }
    }
    await pool(ops, async ({ p, method, op }) => {
      const templated = p.includes('{');
      const url = ownUrl(p);
      const claim = `${method.toUpperCase()} ${p}`;
      if (!url) {
        add('/api/openapi.json', claim, 'route-exists', 'suspect', 'path resolves off-site; not probed');
        return;
      }
      const r = await get(url);
      if (method === 'get' && !templated) {
        const declared = Object.keys(op.responses ?? {});
        if (r.status === 0 || r.status >= 500 && !declared.includes(String(r.status))) {
          add('/api/openapi.json', claim, 'openapi-get', 'broken', r.status ? `HTTP ${r.status}` : `unreachable: ${r.error}`);
        } else if (declared.includes(String(r.status))) {
          add('/api/openapi.json', claim, 'openapi-get', r.status >= 500 ? 'suspect' : 'ok', `HTTP ${r.status} (declared)`);
        } else {
          add('/api/openapi.json', claim, 'openapi-get', r.status === 404 ? 'broken' : 'suspect',
            `HTTP ${r.status}, declared ${declared.join('/') || 'none'}`);
        }
      } else {
        // Never send the documented method: a GET only proves the route exists.
        const c = classifyProbe(r, { templated });
        add('/api/openapi.json', claim, 'route-exists', c.status, `GET probe: ${c.detail}`);
      }
    });
  } else {
    add('/api/openapi.json', 'OpenAPI document available', 'openapi-server', 'broken', 'could not load /api/openapi.json');
  }

  // 3. The MCP endpoint: GET discovery, initialize, tools/list.
  const mcpUrl = `${base}/api/mcp`;
  let toolNames = null;
  const rpc = async (method, id) => {
    const r = await request(mcpUrl, {
      fetchImpl,
      method: 'POST',
      // A 307/308 would replay this POST; never let it leave the endpoint.
      redirect: 'error',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: method === 'initialize'
          ? { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vibetrends-site-audit', version: '1' } }
          : {},
      }),
    });
    try {
      return { r, body: JSON.parse(r.text) };
    } catch {
      return { r, body: null };
    }
  };
  const init = await rpc('initialize', 1);
  const initResult = init.body?.result;
  if (initResult?.serverInfo?.name) {
    add(MCP_INIT_ID, 'POST initialize', 'mcp-initialize', 'ok',
      `${initResult.serverInfo.name} ${initResult.serverInfo.version ?? ''}, protocol ${initResult.protocolVersion}`.trim());
    // Dumps are pretty-printed for the subagents to read; the hash is over
    // compact JSON, so formatting never counts as a change.
    texts[MCP_INIT_ID] = JSON.stringify(initResult, null, 2);
    hashes[MCP_INIT_ID] = hash(JSON.stringify(initResult));
    // The server's `instructions` are agent-facing text like llms.txt: scan
    // them for paths, links, tool names and the creator credit below.
    const instructions = typeof initResult.instructions === 'string' ? initResult.instructions : '';
    surfaces.push({ path: MCP_INIT_ID, kind: 'text', agentFile: true, text: instructions, raw: instructions, json: null });
  } else {
    add(MCP_INIT_ID, 'POST initialize', 'mcp-initialize', 'broken', `HTTP ${init.r.status}: ${init.body?.error?.message ?? 'no serverInfo'}`);
  }
  const list = await rpc('tools/list', 2);
  const listed = list.body?.result?.tools;
  if (Array.isArray(listed) && listed.length) {
    toolNames = new Set(listed.map((t) => t.name));
    add(MCP_TOOLS_ID, 'POST tools/list', 'mcp-tools-list', 'ok', `${listed.length} tools: ${[...toolNames].join(', ')}`);
    texts[MCP_TOOLS_ID] = JSON.stringify(listed, null, 2);
    hashes[MCP_TOOLS_ID] = hash(JSON.stringify(listed));
  } else {
    add(MCP_TOOLS_ID, 'POST tools/list', 'mcp-tools-list', 'broken', `HTTP ${list.r.status}: ${list.body?.error?.message ?? 'no tools'}`);
  }
  const mcpGet = await get(ownUrl('/api/mcp'));
  try {
    const getTools = JSON.parse(mcpGet.text).tools?.map((t) => t.name) ?? [];
    if (toolNames) {
      const same = getTools.length === toolNames.size && getTools.every((n) => toolNames.has(n));
      add(MCP_TOOLS_ID, 'GET /api/mcp lists the same tools as tools/list', 'mcp-get-matches', same ? 'ok' : 'broken',
        same ? `${getTools.length} tools` : `GET lists ${getTools.join(', ')}`);
    }
  } catch {
    add(MCP_TOOLS_ID, 'GET /api/mcp returns its tool list', 'mcp-get-matches', 'broken', `HTTP ${mcpGet.status}, not JSON`);
  }

  // 4. Claims inside each surface.
  const ownPaths = new Map(); // path -> Set of surfaces that state it
  const externalUrls = new Map();
  const note = (map, key, surface) => map.set(key, (map.get(key) ?? new Set()).add(surface));
  let rateClaims = [];

  for (const s of surfaces) {
    const text = s.text;
    for (const u of extractUrls(text)) {
      if (isOwn(u)) {
        const url = new URL(u);
        note(ownPaths, url.pathname + url.search, s.path);
      } else if (s.agentFile && s.path !== '/api/openapi.json') {
        note(externalUrls, u, s.path);
      }
    }
    // The OpenAPI document's own paths are probed in step 2.
    if (s.path !== '/api/openapi.json') for (const p of extractPaths(text)) note(ownPaths, p, s.path);

    for (const sn of extractMcpSnippets(text)) {
      // Hub pages also print catalog entries' own snippets; only ours are claims.
      if (sn.key !== 'vibetrends' && !isOwn(sn.url)) continue;
      const ok = sn.url === mcpUrl;
      add(s.path, sn.claim, 'mcp-snippet', ok ? 'ok' : 'broken', ok ? 'points at the live MCP endpoint' : `live endpoint is ${mcpUrl}`);
    }

    if (toolNames && s.agentFile) {
      for (const name of extractToolNames(text)) {
        // ara.json and friends use snake_case capability labels in values too;
        // only names that look like a tool and are absent are reported.
        add(s.path, `MCP tool \`${name}\``, 'mcp-tool-name', toolNames.has(name) ? 'ok' : 'broken',
          toolNames.has(name) ? 'listed by tools/list' : 'not in tools/list');
      }
      for (const c of extractToolCounts(text)) {
        add(s.path, c.claim, 'mcp-tool-count', c.n === toolNames.size ? 'ok' : 'broken', `tools/list returns ${toolNames.size}`);
      }
    }
    if (s.agentFile) rateClaims = rateClaims.concat(extractRateClaims(s.kind === 'json' ? s.raw : text).map((c) => ({ ...c, surface: s.path })));
  }

  // Creator credit present and identical on every surface that carries it.
  for (const s of surfaces) {
    const read = CREDIT_SURFACES[s.path];
    if (!read) continue;
    const c = checkCredit(read(s));
    add(s.path, `credits ${CREATOR.name} as creator`, 'creator-credit', c.status, c.detail);
  }

  // Own paths: probe once each, and flag API routes the OpenAPI doc omits.
  const OPENAPI_EXEMPT = new Set(['/api/mcp', '/api/openapi.json']);
  await pool([...ownPaths.entries()], async ([p, from]) => {
    const templated = p.includes('{');
    const url = ownUrl(p);
    if (!url) {
      add([...from], p, 'path-resolves', 'suspect', 'path resolves off-site; not probed');
      return;
    }
    const r = await get(url);
    const c = classifyProbe(r, { templated });
    add([...from], p, 'path-resolves', c.status, `GET probe: ${c.detail}`);
    const bare = p.split('?')[0];
    if (spec && bare.startsWith('/api/') && !OPENAPI_EXEMPT.has(bare) && !openapiHas(spec, bare)) {
      add([...from], p, 'path-in-openapi', 'suspect', 'documented here but absent from /api/openapi.json');
    }
  });

  // External links in agent-facing files: the only requests that leave the
  // site, so they go through guardedFetch (every redirect hop must resolve to
  // a public address). The other requests stay on plain fetch: GETs to `base`
  // built with ownUrl (same origin by construction) and the two MCP POSTs to
  // `base` with redirect 'error' (guardedFetch sends no body).
  await pool([...externalUrls.entries()], async ([u, from]) => {
    add([...from], u, 'external-link', ...Object.values(await probeExternal(u, { fetchImpl, lookup })));
  });

  // Rate-limit numbers vs the source constants, when the repo is present.
  const constants = repoDir ? await readRateConstants(repoDir) : null;
  for (const c of constants ? rateClaims : []) {
    const actual = constants[c.key];
    if (actual === undefined) {
      add(c.surface, c.claim, 'rate-limit', 'suspect', 'source constant not found (renamed?); compare by hand');
    } else {
      add(c.surface, c.claim, 'rate-limit', c.n === actual ? 'ok' : 'broken', `source says ${actual}`);
    }
  }

  return { checks: findings, hashes, texts };
}

async function main() {
  const arg = (name, dflt) => {
    const i = process.argv.indexOf(name);
    return i > -1 ? process.argv[i + 1] : dflt;
  };
  const base = arg('--base', DEFAULT_BASE).replace(/\/$/, '');
  const repoDir = arg('--repo', process.cwd());
  const records = await auditSiteInstructions({ base, repoDir, dumpDir: arg('--dump') });
  await emitAuditRun('site-instructions', records, { hash: rowHash });
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err) => console.error(`audit-site-instructions crashed: ${err?.stack ?? err}`)).finally(() => process.exit(0));
}
