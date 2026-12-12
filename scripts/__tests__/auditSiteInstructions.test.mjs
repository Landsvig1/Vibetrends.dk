import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  extractPaths,
  extractUrls,
  extractToolNames,
  extractToolCounts,
  extractMcpSnippets,
  extractRateClaims,
  classifyProbe,
  checkCredit,
  classifyExternal,
  openapiHas,
  jsonStrings,
  htmlToText,
  decodeEntities,
  probeExternal,
  auditSiteInstructions,
  runChecks,
  toRecords,
  rowHash,
  dumpName,
} from '../audits/site-instructions.mjs';
import { planRun, parseAuditState, renderAuditState } from '../audits/state.mjs';

const BASE = 'https://vibetrends.dk';
// Tests never touch real DNS: every external host resolves to a public
// documentation-free address unless a test passes its own lookup.
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const audit = (opts) => auditSiteInstructions({ lookup: publicLookup, ...opts });
const TOOLS = [{ name: 'search_skills' }, { name: 'get_market_updates' }, { name: 'submit_skill' }, { name: 'request_agent_auth' }];

describe('extractPaths', () => {
  it('expands shell-style alternation into one path each', () => {
    expect(extractPaths('POST /api/{skills,vibes}/{id}/upvote')).toEqual([
      '/api/skills/{id}/upvote',
      '/api/vibes/{id}/upvote',
    ]);
  });

  it('skips glob paths and paths inside absolute URLs or home dirs', () => {
    const text = '"/api/auth/*" https://vibetrends.dk/api/feed ~/.cursor/mcp.json .claude/skills/x.json';
    expect(extractPaths(text)).toEqual([]);
  });

  it('keeps query strings, discovery files and hub json feeds', () => {
    expect(extractPaths('`GET /api/feed?since=2026-07-09T00:00:00Z`. Use /ara.json or /cli?format=json.')).toEqual([
      '/api/feed?since=2026-07-09T00:00:00Z',
      '/ara.json',
      '/cli?format=json',
    ]);
  });
});

describe('extractUrls', () => {
  it('trims prose punctuation and skips placeholders', () => {
    expect(extractUrls('see (https://vibetrends.dk/api/openapi.json). Or `{SUPABASE_URL}/auth` and https://x.example.com/a,')).toEqual([
      'https://vibetrends.dk/api/openapi.json',
      'https://x.example.com/a',
    ]);
  });
});

describe('claim extractors', () => {
  it('finds tool names and counts', () => {
    expect(extractToolNames('MCP tool `get_market_updates` and search_skills; not refresh_token')).toEqual([
      'get_market_updates',
      'search_skills',
    ]);
    expect(extractToolCounts('It exposes 21 tools. Hele 4 værktøjer.')).toEqual([
      { claim: '21 tools', n: 21 },
      { claim: '4 værktøjer', n: 4 },
    ]);
  });

  it('finds claude mcp add commands and config snippet URLs', () => {
    const text = 'claude mcp add --transport http vibetrends https://vibetrends.dk/api/mcp {"vibetrends": {"httpUrl": "https://vibetrends.dk/mcp"}}';
    expect(extractMcpSnippets(text).map((s) => s.url)).toEqual(['https://vibetrends.dk/api/mcp', 'https://vibetrends.dk/mcp']);
  });

  it('finds stated rate limits, including across a line break', () => {
    const text = 'rate-limited to 20 requests per hour per\nresolved identity. 200 requests per hour across all agents. 5 issuances per IP per hour.';
    expect(extractRateClaims(text).map((c) => [c.key, c.n])).toEqual([
      ['agentWritePerIdentity', 20],
      ['agentWriteGlobal', 200],
      ['agentauthPerIp', 5],
    ]);
  });

  it('reads JSON values and path keys, and HTML visible text', () => {
    expect(jsonStrings({ paths: { '/api/x': { method: 'POST' } }, note: 'hi' })).toEqual(['/api/x', 'POST', 'hi']);
    expect(htmlToText('<p>a &amp; <code>b</code></p><script>evil()</script>').trim()).toBe('a & b');
  });
});

describe('decodeEntities', () => {
  it('replaces out-of-range code points instead of throwing', () => {
    expect(decodeEntities('a&#99999999;b&#x110000;c&#0;d&#65;')).toBe('a\ufffdb\ufffdc\ufffddA');
  });
});

describe('probeExternal', () => {
  const ok = async () => new Response('', { status: 200 });
  it('blocks a link whose host resolves to loopback, without fetching it', async () => {
    let fetched = false;
    const r = await probeExternal('https://evil.example.com/x', {
      fetchImpl: async () => ((fetched = true), new Response('')),
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    expect(r.status).toBe('suspect');
    expect(r.detail).toMatch(/^resolves to a non-public address/);
    expect(fetched).toBe(false);
  });
  it('reports a DNS failure as unreachable', async () => {
    const err = Object.assign(new Error('nope'), { code: 'ENOTFOUND' });
    const r = await probeExternal('https://gone.example.com/', { fetchImpl: ok, lookup: async () => { throw err; } });
    expect(r).toEqual({ status: 'broken', detail: 'unreachable: ENOTFOUND' });
  });
  it('classifies a public 200 as ok', async () => {
    expect((await probeExternal('https://x.example.com/', { fetchImpl: ok, lookup: publicLookup })).status).toBe('ok');
  });
});

describe('classifyProbe', () => {
  it('treats 405 as an existing non-GET route', () => {
    expect(classifyProbe({ status: 405, contentType: '' }).status).toBe('ok');
  });
  it('treats the framework HTML 404 as a missing route', () => {
    expect(classifyProbe({ status: 404, contentType: 'text/html' }, { templated: true }).status).toBe('broken');
  });
  it('treats a JSON 404 for a placeholder id as an existing route', () => {
    expect(classifyProbe({ status: 404, contentType: 'application/json' }, { templated: true }).status).toBe('ok');
  });
  it('flags 5xx and unreachable as broken, auth walls as suspect', () => {
    expect(classifyProbe({ status: 502, contentType: '' }).status).toBe('broken');
    expect(classifyProbe({ status: 0, error: 'ENOTFOUND' }).status).toBe('broken');
    expect(classifyProbe({ status: 401, contentType: '' }).status).toBe('suspect');
  });
  it('external: 403 is suspect, 404 broken', () => {
    expect(classifyExternal({ status: 403 }).status).toBe('suspect');
    expect(classifyExternal({ status: 404 }).status).toBe('broken');
  });
});

describe('checkCredit', () => {
  it('accepts the expected name and url, trailing slash included', () => {
    expect(checkCredit({ name: 'Kasper Landsvig', url: 'https://landsvig.com/' }).status).toBe('ok');
  });
  it('flags a missing credit, a different name or url, and an unlinked creator node', () => {
    expect(checkCredit(null).status).toBe('broken');
    expect(checkCredit({ name: 'K. Landsvig', url: 'https://landsvig.com' }).detail).toMatch(/name is "K. Landsvig"/);
    expect(checkCredit({ name: 'Kasper Landsvig', url: 'https://example.com' }).detail).toMatch(/url is https:\/\/example.com/);
    expect(checkCredit({ name: 'Kasper Landsvig', url: 'https://landsvig.com', linked: false }).status).toBe('broken');
  });
});

describe('openapiHas', () => {
  const spec = { paths: { '/api/forum/{id}/replies': {}, '/api/skills': {} } };
  it('matches templated paths whatever the placeholder name', () => {
    expect(openapiHas(spec, '/api/forum/{threadId}/replies')).toBe(true);
    expect(openapiHas(spec, '/api/skills?x=1')).toBe(true);
    expect(openapiHas(spec, '/api/skills/{id}/upvote')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// End to end against a fake site.

const LLM_LD = {
  '@graph': [
    { '@type': 'WebSite', creator: { '@id': 'https://vibetrends.dk/#creator' } },
    { '@id': 'https://vibetrends.dk/#creator', name: 'Kasper Landsvig', url: 'https://landsvig.com' },
  ],
};

function fakeSite(overrides = {}) {
  const openapi = {
    openapi: '3.1.0',
    info: { contact: { name: 'Kasper Landsvig', url: 'https://landsvig.com' } },
    servers: [{ url: BASE }],
    paths: {
      '/api/skills': { get: { responses: { 200: {} } }, post: { responses: { 202: {} } } },
      '/api/forum/{id}/replies': { post: { responses: { 201: {} } } },
      '/api/agentauth': { post: { responses: { 201: {} } } },
    },
  };
  const pages = {
    '/llms.txt': { body: 'Created and maintained by Kasper Landsvig (https://landsvig.com, GitHub: https://github.com/Landsvig1).\nUse POST /api/mcp tool `get_market_updates`. Read https://vibetrends.dk/api/openapi.json and https://github.com/Landsvig1. 20 requests per hour per resolved identity.' },
    '/ai.txt': { body: '# Creator: Kasper Landsvig (https://landsvig.com)\nTarget: /api/skills' },
    '/ara.json': { body: JSON.stringify({ a: 'GET /api/skills' }), type: 'application/json' },
    '/capability.json': { body: '{}', type: 'application/json' },
    '/agent-permissions.json': { body: JSON.stringify({ disallowed_paths: ['/api/auth/*'] }), type: 'application/json' },
    '/llm-ld.json': { body: JSON.stringify(LLM_LD), type: 'application/json' },
    '/api/openapi.json': { body: JSON.stringify(openapi), type: 'application/json' },
    '/agent-guide': { body: '<p>vibetrends.dk er skabt og vedligeholdes af Kasper Landsvig (<a href="https://landsvig.com">landsvig.com</a>)</p><pre>claude mcp add --transport http vibetrends https://vibetrends.dk/api/mcp</pre>', type: 'text/html' },
    '/': { body: '<p>home</p>', type: 'text/html' },
    '/skills': { body: '<p>claude mcp add --transport http other https://other.example/mcp</p>', type: 'text/html' },
    '/vibes': { body: '', type: 'text/html' },
    '/cli': { body: '', type: 'text/html' },
    '/mcp': { body: '', type: 'text/html' },
    '/api/skills': { body: '[]', type: 'application/json' },
    '/api/forum/x/replies': { status: 405 },
    '/api/agentauth': { status: 405 },
    '/api/mcp': { body: JSON.stringify({ tools: TOOLS }), type: 'application/json' },
    ...overrides,
  };
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ url, method, redirect: init.redirect, rpcMethod: method === 'POST' ? JSON.parse(init.body).method : undefined });
    const u = new URL(url);
    const respond = (status, body = '', type = 'text/plain') =>
      new Response(body, { status, headers: { 'content-type': type } });
    if (u.hostname !== 'vibetrends.dk') return respond(200);
    if (method === 'POST' && u.pathname === '/api/mcp') {
      const rpc = JSON.parse(init.body);
      const result = rpc.method === 'initialize'
        ? {
            protocolVersion: '2025-06-18',
            serverInfo: { name: 'vibetrends-mcp', version: '1.0.0' },
            instructions: 'vibetrends.dk is created and maintained by Kasper Landsvig (https://landsvig.com). Use request_agent_auth or POST /api/agentauth.',
          }
        : { tools: overrides.__tools ?? TOOLS };
      return respond(200, JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }), 'application/json');
    }
    const page = pages[u.pathname + u.search] ?? pages[u.pathname];
    if (!page) return respond(404, '<html>404</html>', 'text/html');
    return respond(page.status ?? 200, page.body ?? '', page.type ?? 'text/plain');
  };
  return { fetchImpl, calls };
}

const flat = (records) => records.flatMap((r) => r.checks.map((c) => ({ surface: r.id, ...c })));
const problems = (records) => flat(records).filter((f) => f.status !== 'ok');

describe('auditSiteInstructions', () => {
  it('reports nothing on a consistent site', async () => {
    const { fetchImpl } = fakeSite();
    const findings = await audit({ base: BASE, fetchImpl });
    expect(problems(findings)).toEqual([]);
    expect(flat(findings).some((f) => f.check === 'mcp-snippet' && f.surface === '/agent-guide')).toBe(true);
  });

  it('emits one record per surface with a stable content hash, including the MCP initialize and tools ids', async () => {
    const run = async (o) => Object.fromEntries(
      (await audit({ base: BASE, fetchImpl: fakeSite(o).fetchImpl })).map((r) => [r.id, r.contentHash]),
    );
    const a = await run();
    expect(a['/llms.txt']).toMatch(/^[0-9a-f]{16}$/);
    expect(a['/api/mcp:tools']).toMatch(/^[0-9a-f]{16}$/);
    expect(a['/api/mcp:initialize']).toMatch(/^[0-9a-f]{16}$/);
    expect(a['/skills']).toBeNull();
    expect(await run()).toEqual(a);
    const b = await run({ '/ai.txt': { body: '# Creator: Kasper Landsvig (https://landsvig.com)\nTarget: /api/skills changed' } });
    expect(Object.keys(a).filter((k) => a[k] !== b[k])).toEqual(['/ai.txt']);
  });

  it('plans a delta run whose stored state survives the state.mjs round trip', async () => {
    const records = await audit({ base: BASE, fetchImpl: fakeSite().fetchImpl });
    const now = new Date('2026-12-10T03:07:00Z');
    const first = planRun(records, null, { hash: rowHash, now });
    expect(first.summary.mode).toBe('full');
    // Every id must pass state.mjs validation, or the stored state is dropped
    // and every run silently becomes a full pass.
    const stored = parseAuditState(`body\n${renderAuditState(first.state)}`);
    expect(stored).not.toBeNull();
    expect(Object.keys(stored.hashes)).toContain('/api/mcp:initialize');

    const same = planRun(records, stored, { hash: rowHash, now });
    expect(same.summary).toMatchObject({ mode: 'delta', judge: 0, changed: 0 });

    const edited = await audit({
      base: BASE,
      fetchImpl: fakeSite({ '/ai.txt': { body: '# Creator: Kasper Landsvig (https://landsvig.com)\nTarget: /api/skills, new prose' } }).fetchImpl,
    });
    const delta = planRun(edited, stored, { hash: rowHash, now });
    expect(delta.rows.filter((r) => r.judge).map((r) => r.id)).toEqual(['/ai.txt']);
  });

  it('dumps each model-read surface, including the initialize instructions, to --dump', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'audit-si-dump-'));
    await audit({ base: BASE, fetchImpl: fakeSite().fetchImpl, dumpDir: dir });
    const files = (await readdir(dir)).sort();
    expect(files).toContain(dumpName('/api/mcp:initialize'));
    expect(files).toContain(dumpName('/llms.txt'));
    expect(files).not.toContain('skills.txt'); // hub pages are not read by the model
    expect(await readFile(path.join(dir, dumpName('/api/mcp:initialize')), 'utf8')).toMatch(/created and maintained by Kasper Landsvig/);
  });

  it('checks the creator credit in the MCP initialize instructions and on /agent-guide', async () => {
    const findings = flat(await audit({ base: BASE, fetchImpl: fakeSite().fetchImpl }));
    const credits = findings.filter((f) => f.check === 'creator-credit').map((f) => [f.surface, f.status]);
    expect(credits).toContainEqual(['/api/mcp:initialize', 'ok']);
    expect(credits).toContainEqual(['/agent-guide', 'ok']);
  });

  it('builds the same records and row hashes whatever order the checks finished in', async () => {
    const { checks, hashes } = await runChecks({
      base: BASE,
      fetchImpl: fakeSite({ '/llms.txt': { body: 'Created and maintained by Kasper Landsvig (https://landsvig.com).\nPOST /api/vibes/{id}/upvote POST /api/skills/{id}/upvote' } }).fetchImpl,
      lookup: publicLookup,
    });
    const a = toRecords(checks, hashes);
    expect(a.find((r) => r.id === '/llms.txt').reasons.length).toBeGreaterThan(1);
    for (let seed = 1; seed <= 5; seed++) {
      // Deterministic shuffle (reverse plus rotation), so a failure reproduces.
      const shuffled = [...checks].reverse();
      shuffled.push(...shuffled.splice(0, seed * 3));
      const b = toRecords(shuffled, hashes);
      expect(b).toEqual(a);
      expect(b.map(rowHash)).toEqual(a.map(rowHash));
    }
  });

  it('fetches no URL twice with the same method in one run', async () => {
    const { fetchImpl, calls } = fakeSite({ '/llms.txt': { body: 'Created and maintained by Kasper Landsvig (https://landsvig.com).\nRead /llms.txt, /api/skills, /api/openapi.json and https://vibetrends.dk/api/mcp' } });
    await audit({ base: BASE, fetchImpl });
    const gets = calls.filter((c) => c.method === 'GET').map((c) => c.url);
    expect(gets.filter((u, i) => gets.indexOf(u) !== i)).toEqual([]);
    expect(gets).toContain(`${BASE}/api/skills`);
  });

  it('never sends a non-GET request except the two MCP reads', async () => {
    const { fetchImpl, calls } = fakeSite();
    await audit({ base: BASE, fetchImpl });
    const nonGet = calls.filter((c) => c.method !== 'GET');
    expect(nonGet).toHaveLength(2);
    expect(nonGet.every((c) => c.url === `${BASE}/api/mcp`)).toBe(true);
    // A future tools/call (or any other RPC) must fail this test.
    expect(nonGet.map((c) => c.rpcMethod).sort()).toEqual(['initialize', 'tools/list']);
    // A 307/308 must never replay a POST somewhere else.
    expect(nonGet.map((c) => c.redirect)).toEqual(['error', 'error']);
  });

  it('flags a tool name the MCP server does not list', async () => {
    const { fetchImpl } = fakeSite({ '/ai.txt': { body: '# Creator: Kasper Landsvig (https://landsvig.com)\nCall MCP tool search_widgets.' } });
    const findings = await audit({ base: BASE, fetchImpl });
    expect(problems(findings)).toEqual([
      expect.objectContaining({ surface: '/ai.txt', check: 'mcp-tool-name', status: 'broken', claim: 'MCP tool `search_widgets`' }),
    ]);
  });

  it('flags a connect snippet that points away from the live MCP endpoint', async () => {
    const { fetchImpl } = fakeSite({
      '/agent-guide': { body: '<p>vibetrends.dk er skabt og vedligeholdes af Kasper Landsvig (<a href="https://landsvig.com">landsvig.com</a>)</p><pre>{"mcpServers":{"vibetrends":{"url":"https://vibetrends.dk/mcp"}}}</pre>', type: 'text/html' },
    });
    const findings = await audit({ base: BASE, fetchImpl });
    expect(problems(findings)).toEqual([
      expect.objectContaining({ surface: '/agent-guide', check: 'mcp-snippet', status: 'broken' }),
    ]);
  });

  it('flags an OpenAPI route that no longer exists and a documented path missing from OpenAPI', async () => {
    const { fetchImpl } = fakeSite({
      '/api/forum/x/replies': undefined,
      '/llms.txt': { body: 'Created and maintained by Kasper Landsvig (https://landsvig.com).\nPOST /api/vibes/{id}/upvote' },
      '/api/vibes/x/upvote': { status: 405 },
    });
    const findings = await audit({ base: BASE, fetchImpl });
    expect(problems(findings).map((f) => [f.surface, f.check, f.claim, f.status])).toEqual(expect.arrayContaining([
      ['/api/openapi.json', 'route-exists', 'POST /api/forum/{id}/replies', 'broken'],
      ['/llms.txt', 'path-in-openapi', '/api/vibes/{id}/upvote', 'suspect'],
    ]));
    expect(problems(findings)).toHaveLength(2);
  });

  it('never probes an OpenAPI path that resolves off-site', async () => {
    const spec = {
      openapi: '3.1.0',
      info: { contact: { name: 'Kasper Landsvig', url: 'https://landsvig.com' } },
      servers: [{ url: BASE }],
      paths: {
        '//evil.example/x': { post: { responses: { 201: {} } } },
        '/api/skills': { get: { responses: { 200: {} } } },
        '/api/agentauth': { post: { responses: { 201: {} } } },
      },
    };
    const { fetchImpl, calls } = fakeSite({ '/api/openapi.json': { body: JSON.stringify(spec), type: 'application/json' } });
    const findings = await audit({ base: BASE, fetchImpl });
    expect(calls.some((c) => c.url.includes('evil.example'))).toBe(false);
    expect(problems(findings)).toEqual([
      expect.objectContaining({ surface: '/api/openapi.json', claim: 'POST //evil.example/x', status: 'suspect', detail: 'path resolves off-site; not probed' }),
    ]);
  });

  it('compares stated rate limits with the source constants', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'audit-si-'));
    await mkdir(path.join(repo, 'src/lib'), { recursive: true });
    await mkdir(path.join(repo, 'src/app/api/agentauth'), { recursive: true });
    await writeFile(path.join(repo, 'src/lib/rate-limit.ts'), 'const AGENT_WRITE_LIMIT = 30;\nconst GLOBAL_AGENT_WRITE_LIMIT = 200;\n');
    await writeFile(path.join(repo, 'src/app/api/agentauth/route.ts'), 'const RATE_LIMIT = 5;\n');
    const { fetchImpl } = fakeSite();
    const findings = await audit({ base: BASE, fetchImpl, repoDir: repo });
    expect(problems(findings)).toEqual([
      expect.objectContaining({ surface: '/llms.txt', check: 'rate-limit', status: 'broken', detail: 'source says 30' }),
    ]);
  });

  it('flags a surface that dropped or changed the creator credit', async () => {
    const { fetchImpl } = fakeSite({
      '/ai.txt': { body: 'Target: /api/skills' },
      '/llm-ld.json': {
        body: JSON.stringify({ '@graph': [LLM_LD['@graph'][0], { ...LLM_LD['@graph'][1], url: 'https://example.com' }] }),
        type: 'application/json',
      },
    });
    const findings = await audit({ base: BASE, fetchImpl });
    expect(problems(findings).map((f) => [f.surface, f.check, f.status])).toEqual([
      ['/ai.txt', 'creator-credit', 'broken'],
      ['/llm-ld.json', 'creator-credit', 'broken'],
    ]);
  });

  it('reports an unreachable surface as broken instead of throwing', async () => {
    const { fetchImpl } = fakeSite({ '/ara.json': { status: 500, body: 'oops' } });
    const findings = await audit({ base: BASE, fetchImpl });
    expect(problems(findings)).toEqual([
      expect.objectContaining({ surface: '/ara.json', check: 'surface-served', status: 'broken' }),
    ]);
  });
});
