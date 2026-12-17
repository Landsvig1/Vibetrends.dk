import { describe, it, expect } from 'vitest';
import {
  parseInstall, normalisePkg, githubSlug, goEscape, parsePerson, creditMatches, rowHash,
  auditRow as realAuditRow, fetchRows as realFetchRows,
} from '../audits/cli-mcp.mjs';

// Every request goes through net.mjs guardedFetch, which resolves each host.
// Tests never touch real DNS: hosts resolve to a public documentation-free
// address unless a test passes its own `lookup`.
const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];
const auditRow = (r, ctx = {}) => realAuditRow(r, { lookup: PUBLIC, ...ctx });
const fetchRows = (base, ctx = {}) => realFetchRows(base, { lookup: PUBLIC, ...ctx });

/**
 * A fetch that answers from a URL -> { status, body, headers } map; unknown
 * URLs 404. Returns real Responses: guardedFetch reads the body stream and the
 * Location header itself (redirect: 'manual').
 */
function mockFetch(routes) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const hit = routes[url];
    const status = hit?.status ?? (hit ? 200 : 404);
    const body = status >= 300 && status < 400 ? null : JSON.stringify(hit?.body ?? {});
    return new Response(body, { status, headers: hit?.headers ?? {} });
  };
  fn.calls = calls;
  return fn;
}

const repo = (fullName, extra = {}) => ({ body: { full_name: fullName, archived: false, ...extra } });
// Defaults the credit to the GitHub owner of sourceUrl, so install tests are not
// also credit tests; the credit block overrides `developer` explicitly.
const row = (installCommand, sourceUrl, extra = {}) => ({
  id: 'a_1', slug: 'x', category: 'MCP Server', installCommand, sourceUrl,
  developer: githubSlug(sourceUrl)?.split('/')[0] ?? 'Someone',
  ...extra,
});

describe('parseInstall', () => {
  it.each([
    ['npx -y @statsorg/dst', { kind: 'npm', pkg: '@statsorg/dst' }],
    ['npx mcp-weather-demo@latest', { kind: 'npm', pkg: 'mcp-weather-demo' }],
    ['npm install -g demo-cli', { kind: 'npm', pkg: 'demo-cli' }],
    ['npm i -g @scope/tool@1.2.3', { kind: 'npm', pkg: '@scope/tool' }],
    ['pip install mcp[cli]==1.0', { kind: 'pypi', pkg: 'mcp' }],
    ['pipx install demo-pytool', { kind: 'pypi', pkg: 'demo-pytool' }],
    ['uvx demo-py-mcp@latest', { kind: 'pypi', pkg: 'demo-py-mcp' }],
    ['uvx --from some-pkg some-cmd', { kind: 'pypi', pkg: 'some-pkg' }],
    ['uv tool install demo-tool', { kind: 'pypi', pkg: 'demo-tool' }],
    ['brew install gh', { kind: 'brew', pkg: 'gh' }],
    ['go install github.com/gpoe/go-meter@latest', { kind: 'go', pkg: 'github.com/gpoe/go-meter' }],
    ['cargo install demo-crate', { kind: 'crate', pkg: 'demo-crate' }],
    ['docker run -i --rm -e TOKEN ghcr.io/org/server:1.0', { kind: 'docker', pkg: 'ghcr.io/org/server' }],
    ['uv tool install git+https://github.com/Acme/skilltool.git', { kind: 'git', url: 'https://github.com/Acme/skilltool' }],
    ['https://mcp.example.org/mcp', { kind: 'remote', url: 'https://mcp.example.org/mcp' }],
    ['claude mcp add --transport http hosted https://mcp.example.com/v2', { kind: 'remote', url: 'https://mcp.example.com/v2' }],
    ['claude mcp add dst -- npx -y @statsorg/dst', { kind: 'npm', pkg: '@statsorg/dst' }],
  ])('%s', (cmd, expected) => {
    expect(parseInstall(cmd)).toEqual(expected);
  });

  it('treats localhost endpoints and local checkouts as local, not dead', () => {
    expect(parseInstall('claude mcp add --transport http school http://127.0.0.1:7878/mcp').kind).toBe('local');
    expect(parseInstall('claude mcp add shop -- uv --directory ~/code/shop-mcp run shop-mcp').kind).toBe('local');
  });

  it('flags prose and shell pipelines as unparseable', () => {
    expect(parseInstall('HACS → Integrations → SchoolApp (github.com/cpoe/school-app)').kind).toBe('unparseable');
    expect(parseInstall('curl -fsSL https://example.com/install.sh | sh').kind).toBe('unparseable');
    expect(parseInstall('').kind).toBe('unparseable');
  });
});

describe('helpers', () => {
  it('normalises package specs', () => {
    expect(normalisePkg('@a/b@latest', 'npm')).toBe('@a/b');
    expect(normalisePkg('foo==1.0', 'pypi')).toBe('foo');
    expect(normalisePkg('nginx:alpine', 'docker')).toBe('nginx');
  });
  it('extracts github slugs from npm repository shapes', () => {
    expect(githubSlug({ url: 'git+https://github.com/Foo/Bar.git' })).toBe('foo/bar');
    expect(githubSlug('github:foo/bar')).toBe('foo/bar');
    expect(githubSlug('https://github.com/foo/bar/tree/main/x')).toBe('foo/bar');
    expect(githubSlug('https://example.com')).toBeNull();
  });
  it('escapes capitals for the Go proxy', () => {
    expect(goEscape('github.com/AcmeCorp/tool')).toBe('github.com/!acme!corp/tool');
  });
});

describe('auditRow', () => {
  const GH = 'https://api.github.com/repos/';

  it('npm: ok when package exists and repository matches', async () => {
    const fetch = mockFetch({
      'https://registry.npmjs.org/prices-mcp': { body: { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { repository: { url: 'git+https://github.com/kpoe/prices-mcp.git' } } } } },
      [`${GH}kpoe/prices-mcp`]: repo('kpoe/prices-mcp'),
    });
    const r = await auditRow(row('npx -y prices-mcp', 'https://github.com/kpoe/prices-mcp'), { fetch });
    expect(r.status).toBe('ok');
    expect(r.reasons).toEqual([]);
  });

  it('npm: scoped package name is URL-encoded for the registry', async () => {
    const fetch = mockFetch({
      'https://registry.npmjs.org/@statsorg%2Fdst': { body: { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } } },
      [`${GH}stats-org/statsrepo`]: repo('Stats-Org/statsrepo'),
    });
    const r = await auditRow(row('claude mcp add dst -- npx -y @statsorg/dst', 'https://github.com/Stats-Org/statsrepo'), { fetch });
    expect(r.status).toBe('ok');
  });

  it('npm: dead when the package is not published', async () => {
    const fetch = mockFetch({ [`${GH}a/b`]: repo('a/b') });
    const r = await auditRow(row('npx -y ghost-mcp', 'https://github.com/a/b'), { fetch });
    expect(r.status).toBe('dead');
    expect(r.reasons[0]).toMatch(/ghost-mcp does not exist/);
  });

  it('npm: suspect when the latest version is deprecated', async () => {
    const fetch = mockFetch({
      'https://registry.npmjs.org/old-mcp': { body: { 'dist-tags': { latest: '2.0.0' }, versions: { '2.0.0': { deprecated: 'use new-mcp' } } } },
      [`${GH}a/old-mcp`]: repo('a/old-mcp'),
    });
    const r = await auditRow(row('npx old-mcp', 'https://github.com/a/old-mcp'), { fetch });
    expect(r.status).toBe('suspect');
    expect(r.reasons.join()).toMatch(/npm package old-mcp is deprecated: use new-mcp/);

    // A new release of a still-deprecated package is not a catalog change.
    const next = await auditRow(row('npx old-mcp', 'https://github.com/a/old-mcp'), {
      fetch: mockFetch({
        'https://registry.npmjs.org/old-mcp': { body: { 'dist-tags': { latest: '2.0.1' }, versions: { '2.0.1': { deprecated: 'use new-mcp' } } } },
        [`${GH}a/old-mcp`]: repo('a/old-mcp'),
      }),
    });
    expect(next.hash).toBe(r.hash);
  });

  it('suspect when the package repository disagrees with sourceUrl', async () => {
    const fetch = mockFetch({
      'https://registry.npmjs.org/pkg': { body: { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { repository: 'github:someone-else/fork' } } } },
      [`${GH}a/pkg`]: repo('a/pkg'),
    });
    const r = await auditRow(row('npx pkg', 'https://github.com/a/pkg'), { fetch });
    expect(r.status).toBe('suspect');
    expect(r.reasons.join()).toMatch(/someone-else\/fork disagrees with sourceUrl a\/pkg/);
  });

  it('source: suspect when the GitHub repo is archived or renamed, dead when gone', async () => {
    const pypi = { 'https://pypi.org/pypi/demo-tool/json': { body: { info: { version: '1' } } } };
    const archived = await auditRow(row('uv tool install demo-tool', 'https://github.com/a/demo-tool'), { fetch: mockFetch({ ...pypi, [`${GH}a/demo-tool`]: repo('a/demo-tool', { archived: true }) }) });
    expect(archived.status).toBe('suspect');
    expect(archived.reasons.join()).toMatch(/archived/);

    const renamed = await auditRow(row('uv tool install demo-tool', 'https://github.com/a/demo-tool'), { fetch: mockFetch({ ...pypi, [`${GH}a/demo-tool`]: repo('neworg/demo-tool') }) });
    expect(renamed.reasons.join()).toMatch(/moved to neworg\/demo-tool/);

    const gone = await auditRow(row('uv tool install demo-tool', 'https://github.com/a/demo-tool'), { fetch: mockFetch(pypi) });
    expect(gone.status).toBe('dead');
  });

  it('pypi: dead on 404, repository read from project_urls', async () => {
    const dead = await auditRow(row('uvx nope', 'https://github.com/a/nope'), { fetch: mockFetch({ [`${GH}a/nope`]: repo('a/nope') }) });
    expect(dead.status).toBe('dead');

    const ok = await auditRow(row('uvx demo-py-mcp@latest', 'https://github.com/MPoe/demo-py-mcp'), {
      fetch: mockFetch({
        'https://pypi.org/pypi/demo-py-mcp/json': { body: { info: { version: '1', project_urls: { Source: 'https://github.com/MPoe/demo-py-mcp' } } } },
        [`${GH}mpoe/demo-py-mcp`]: repo('MPoe/demo-py-mcp'),
      }),
    });
    expect(ok.status).toBe('ok');
  });

  it('brew: falls back from formula to cask, dead if neither', async () => {
    const src = { [`${GH}a/b`]: repo('a/b') };
    const cask = await auditRow(row('brew install thing', 'https://github.com/a/b'), { fetch: mockFetch({ ...src, 'https://formulae.brew.sh/api/cask/thing.json': { body: {} } }) });
    expect(cask.status).toBe('ok');
    const dead = await auditRow(row('brew install thing', 'https://github.com/a/b'), { fetch: mockFetch(src) });
    expect(dead.status).toBe('dead');
  });

  it('go: resolves the module from a sub-package path', async () => {
    const fetch = mockFetch({
      'https://proxy.golang.org/github.com/a/tool/@latest': { body: { Version: 'v1.0.0' } },
      [`${GH}a/tool`]: repo('a/tool'),
    });
    const r = await auditRow(row('go install github.com/a/tool/cmd/tool@latest', 'https://github.com/a/tool'), { fetch });
    expect(r.status).toBe('ok');
    expect(r.resolved.install.module).toBe('github.com/a/tool');
  });

  it('cargo: dead when the crate does not exist', async () => {
    const r = await auditRow(row('cargo install nope', 'https://github.com/a/b'), { fetch: mockFetch({ [`${GH}a/b`]: repo('a/b') }) });
    expect(r.status).toBe('dead');
    expect(r.reasons[0]).toMatch(/crate nope/);
  });

  it('docker: checks Docker Hub for a bare image', async () => {
    const fetch = mockFetch({ 'https://hub.docker.com/v2/repositories/mcp/server/': { body: {} }, [`${GH}a/b`]: repo('a/b') });
    const r = await auditRow(row('docker run -i --rm mcp/server', 'https://github.com/a/b'), { fetch });
    expect(r.status).toBe('ok');
  });

  it('remote MCP endpoint: 401/405 is alive, 404 is dead', async () => {
    const alive = await auditRow(row('https://mcp.example.net', 'https://mcp.example.net'), { fetch: mockFetch({ 'https://mcp.example.net': { status: 401 } }) });
    expect(alive.status).toBe('ok');
    const dead = await auditRow(row('https://mcp.example.net', 'https://example.com/docs'), { fetch: mockFetch({ 'https://example.com/docs': {} }) });
    expect(dead.status).toBe('dead');
  });

  it('git+ install checks the GitHub repo it points at', async () => {
    const fetch = mockFetch({ [`${GH}acme/skilltool`]: repo('Acme/SkillTool') });
    const r = await auditRow(row('uv tool install git+https://github.com/Acme/skilltool.git', 'https://github.com/Acme/SkillTool'), { fetch });
    expect(r.status).toBe('ok');
  });

  it('unparseable install is suspect, not dead', async () => {
    const r = await auditRow(row('HACS → Integrations → SchoolApp', 'https://github.com/cpoe/school-app'), { fetch: mockFetch({ [`${GH}cpoe/school-app`]: repo('cpoe/school-app') }) });
    expect(r.status).toBe('suspect');
    expect(r.reasons[0]).toMatch(/unparseable/);
  });

  it('registry outage is suspect (could not verify), never dead', async () => {
    const fetch = mockFetch({ 'https://registry.npmjs.org/pkg': { status: 503 }, [`${GH}a/pkg`]: repo('a/pkg') });
    const r = await auditRow(row('npx pkg', 'https://github.com/a/pkg'), { fetch });
    expect(r.status).toBe('suspect');
    expect(r.reasons[0]).toMatch(/could not verify/);
  }, 20000);
});

describe('fetchRows', () => {
  it('reads both public endpoints and skips Host rows', async () => {
    const fetch = mockFetch({
      'https://t/api/cli': { body: [{ id: '1', category: 'CLI' }] },
      'https://t/api/mcp-servers': { body: [{ id: '2', category: 'MCP Server' }, { id: '3', category: 'Host' }, { id: '1', category: 'CLI' }] },
    });
    const rows = await fetchRows('https://t', { fetch });
    expect(rows.map((r) => r.id)).toEqual(['1', '2']);
  });
});

describe('credit', () => {
  const GH = 'https://api.github.com/';
  const npmDoc = (author, maintainers, repository) => ({
    body: { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { author, repository } }, maintainers },
  });

  it('parsePerson drops emails and keeps the public URL', () => {
    expect(parsePerson('Jane Doe <jane@example.com> (https://jane.example.com)')).toEqual({ name: 'Jane Doe', handle: null, url: 'https://jane.example.com' });
    expect(parsePerson({ name: 'Jane', email: 'jane@example.com' })).toEqual({ name: 'Jane', handle: null, url: null });
    expect(parsePerson('jane@example.com')).toBeNull();
    expect(parsePerson(null)).toBeNull();
  });

  it('creditMatches is case, diacritic and punctuation insensitive, no short substring matches', () => {
    expect(creditMatches('Bær Poe', { name: 'Baer Poe' })).toBe(true);
    expect(creditMatches('acme', { name: 'ACME Corporation' })).toBe(true);
    expect(creditMatches('Stats-Org', { handle: 'stats-org' })).toBe(true);
    expect(creditMatches('ab', { handle: 'abc' })).toBe(false);
    expect(creditMatches('ProductCo', { handle: 'tpoe' })).toBe(false);
  });

  it('ok when the catalog developer matches the GitHub owner; found entries cite URLs, never emails', async () => {
    const fetch = mockFetch({
      'https://registry.npmjs.org/prices-mcp': npmDoc({ name: 'prices.example', email: 'x@example.com' }, [{ name: 'kpoe', email: 'kpoe@kpoe.example' }], 'github:kpoe/prices-mcp'),
      [`${GH}repos/kpoe/prices-mcp`]: { body: { full_name: 'kpoe/prices-mcp', owner: { login: 'kpoe' } } },
      [`${GH}users/kpoe`]: { body: { login: 'kpoe', name: 'kpoe', html_url: 'https://github.com/kpoe', type: 'User', blog: 'www.kpoe.example' } },
    });
    const r = await auditRow(row('npx -y prices-mcp', 'https://github.com/kpoe/prices-mcp', { developer: 'kpoe' }), { fetch });
    expect(r.credit.status).toBe('ok');
    expect(r.credit.found.every((f) => /^https:\/\//.test(f.url))).toBe(true);
    expect(JSON.stringify(r.credit)).not.toMatch(/@kpoe\.example|x@example\.com/);
    expect(r.credit.found.find((f) => f.source === 'github user').blog).toBe('https://www.kpoe.example');
    expect(r.status).toBe('ok');
  });

  it('missing when the catalog has a bot placeholder but public attribution exists', async () => {
    const fetch = mockFetch({
      [`${GH}repos/apoe/cli`]: { body: { full_name: 'apoe/cli', owner: { login: 'apoe' } } },
      [`${GH}users/apoe`]: { body: { login: 'apoe', name: 'Alex Poe', html_url: 'https://github.com/apoe', type: 'User' } },
    });
    const r = await auditRow(row('uv tool install git+https://github.com/apoe/cli', 'https://github.com/apoe/cli', { developer: 'agent_1a2b3c4d' }), { fetch });
    expect(r.credit.status).toBe('missing');
    expect(r.credit.found).toEqual([{ name: 'Alex Poe', handle: 'apoe', url: 'https://github.com/apoe', source: 'github user', isOrg: false }]);
    expect(r.status).toBe('suspect');
  });

  it('mismatch, and a wrapper credited to the product it wraps is called out', async () => {
    const fetch = mockFetch({
      'https://registry.npmjs.org/ledger-mcp': npmDoc('Sam Moe', [{ name: 'smoe' }], 'github:smoe/ledger-mcp'),
      [`${GH}repos/smoe/ledger-mcp`]: { body: { full_name: 'smoe/ledger-mcp', owner: { login: 'smoe' } } },
      [`${GH}users/smoe`]: { body: { login: 'smoe', name: 'Sam Moe', html_url: 'https://github.com/smoe', type: 'User' } },
    });
    const r = await auditRow(row('npx -y ledger-mcp', 'https://github.com/smoe/ledger-mcp', { developer: 'Ledger' }), { fetch });
    expect(r.credit.status).toBe('mismatch');
    expect(r.reasons.join()).toMatch(/wrapped product \(Ledger\)/);
  });

  it('unknown when nothing public names an author', async () => {
    const r = await auditRow(row('https://mcp.example.net', 'https://mcp.example.net', { developer: 'Example' }), { fetch: mockFetch({ 'https://mcp.example.net': { status: 401 } }) });
    expect(r.credit).toEqual({ catalog: 'Example', found: [], status: 'unknown' });
    expect(r.status).toBe('ok');
  });

  it('PyPI author and crates.io owners are credit sources', async () => {
    const py = await auditRow(row('uvx tool', 'https://example.org', { developer: 'Jane Doe' }), {
      fetch: mockFetch({ 'https://pypi.org/pypi/tool/json': { body: { info: { version: '1', author: 'Jane Doe', author_email: 'jane@example.com' } } }, 'https://example.org': {} }),
    });
    expect(py.credit.status).toBe('ok');
    expect(py.credit.found[0]).toEqual({ name: 'Jane Doe', handle: null, url: 'https://pypi.org/project/tool/', source: 'pypi author' });

    const crate = await auditRow(row('cargo install rg', 'https://example.org', { developer: 'rroe' }), {
      fetch: mockFetch({
        'https://crates.io/api/v1/crates/rg': { body: { crate: { max_version: '1' } } },
        'https://crates.io/api/v1/crates/rg/owner_user': { body: { users: [{ login: 'rroe', name: 'Robin Roe', url: 'https://github.com/rroe' }] } },
        'https://example.org': {},
      }),
    });
    expect(crate.credit.status).toBe('ok');
  });

  it('caches GitHub lookups within a run', async () => {
    const fetch = mockFetch({
      [`${GH}repos/a/b`]: { body: { full_name: 'a/b', owner: { login: 'a' } } },
      [`${GH}users/a`]: { body: { login: 'a', type: 'User', html_url: 'https://github.com/a' } },
    });
    await auditRow(row('uv tool install git+https://github.com/a/b', 'https://github.com/a/b', { developer: 'a' }), { fetch });
    expect(fetch.calls.filter((u) => u === `${GH}repos/a/b`)).toHaveLength(1);
  });
});

describe('rowHash', () => {
  const base = {
    installCommand: 'npx -y a', sourceUrl: 'https://github.com/a/a', status: 'ok', reasons: [],
    resolved: { target: { kind: 'npm', pkg: 'a' }, install: { repository: 'a/a', latest: '1.0.0' }, source: { fullName: 'a/a' } },
    credit: { catalog: 'a', status: 'ok', found: [{ source: 'github user', handle: 'a' }] },
  };

  it('ignores a new upstream version or endpoint status', () => {
    const bumped = { ...base, resolved: { ...base.resolved, install: { repository: 'a/a', latest: '2.0.0', endpointStatus: 405 } } };
    expect(rowHash(bumped)).toBe(rowHash(base));
  });

  it('changes when the catalog command, credit or verdict changes', () => {
    expect(rowHash({ ...base, installCommand: 'npx -y b' })).not.toBe(rowHash(base));
    expect(rowHash({ ...base, credit: { ...base.credit, catalog: 'someone' } })).not.toBe(rowHash(base));
    expect(rowHash({ ...base, status: 'suspect', reasons: ['x'] })).not.toBe(rowHash(base));
  });

  it('is emitted on every audited row', async () => {
    const r = await auditRow({ id: '1', slug: 's', category: 'CLI', installCommand: 'HACS', sourceUrl: 'https://x.example.com', developer: 'x' }, { fetch: async () => new Response('{}', { status: 200 }) });
    expect(r.hash).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe('network failures', () => {
  // fetch that throws like undici does: TypeError('fetch failed') with a cause.
  const throwing = (code) => async () => {
    const err = new TypeError('fetch failed');
    err.cause = Object.assign(new Error(code), { code });
    throw err;
  };

  it('a hosted endpoint that times out or resets is suspect, not dead', async () => {
    const r = await auditRow(row('https://mcp.example.net', 'https://github.com/a/b'), { fetch: throwing('ECONNRESET') });
    expect(r.status).toBe('suspect');
    expect(r.reasons.join()).toMatch(/could not verify: MCP endpoint https:\/\/mcp.example.net gave no response \(ECONNRESET\)/);
    expect(r.reasons.join()).not.toMatch(/does not resolve/);
  }, 20000);

  it('a non-GitHub sourceUrl with no response is suspect, not dead', async () => {
    const r = await auditRow(row('claude mcp add x http://localhost:1/mcp', 'https://example.com/docs'), { fetch: throwing('ETIMEDOUT') });
    expect(r.status).toBe('suspect');
  }, 20000);

  it('a host that does not resolve is dead', async () => {
    // net.mjs resolves the host first; a failed lookup throws with err.code.
    const lookup = async (host) => {
      if (host === 'gone.example.com') throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
      return PUBLIC();
    };
    const r = await auditRow(row('https://gone.example.com/mcp', 'https://gone.example.com/docs'), { lookup, fetch: mockFetch({}) });
    expect(r.status).toBe('dead');
    expect(r.reasons.join()).toMatch(/does not resolve \(DNS ENOTFOUND\)/);
  }, 20000);
});

describe('delta state wiring', () => {
  it('row hashes satisfy the shared planRun contract and a second run is a delta', async () => {
    const { planRun, parseAuditState, renderAuditState } = await import('../audits/state.mjs');
    const now = new Date('2026-12-16T03:07:00Z');
    const results = Array.from({ length: 31 }, (_, n) => {
      const r = { id: `a_${n}`, slug: `s${n}`, status: 'ok', reasons: [], installCommand: `npx p${n}`, sourceUrl: null, resolved: {}, credit: null };
      return { ...r, hash: rowHash(r) };
    });

    const first = planRun(results, null, { hash: rowHash, now });
    expect(first.summary.mode).toBe('full');
    expect(first.summary.judge).toBe(25);
    expect(first.state.pending).toHaveLength(6);
    expect(first.state.lastFull).toBe('2026-12');

    const prev = parseAuditState(`body\n${renderAuditState(first.state)}`);
    const second = planRun(results, prev, { hash: rowHash, now });
    expect(second.summary.mode).toBe('delta');
    expect(second.summary.judge).toBe(6);
    expect(second.state.pending).toEqual([]);

    const third = planRun(results, parseAuditState(renderAuditState(second.state)), { hash: rowHash, now });
    expect(third.summary.judge).toBe(0);
  });
});

describe('GitHub 403 does not change the hash or invent a mismatch', () => {
  const GH = 'https://api.github.com/';
  const npm = { 'https://registry.npmjs.org/demo-mcp': { body: { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { repository: 'github:jdoe/demo-mcp' } }, maintainers: [{ name: 'jdoe' }] } } };
  // Catalog credits the real name, which only the GitHub profile carries.
  const theRow = row('npx -y demo-mcp', 'https://github.com/jdoe/demo-mcp', { developer: 'Jane Doe' });

  it('same row: GitHub 200 vs 403', async () => {
    const ok = await auditRow(theRow, {
      fetch: mockFetch({
        ...npm,
        [`${GH}repos/jdoe/demo-mcp`]: { body: { full_name: 'jdoe/demo-mcp', owner: { login: 'jdoe' } } },
        [`${GH}users/jdoe`]: { body: { login: 'jdoe', name: 'Jane Doe', html_url: 'https://github.com/jdoe', type: 'User' } },
      }),
    });
    const blocked = await auditRow(theRow, {
      fetch: mockFetch({ ...npm, [`${GH}repos/jdoe/demo-mcp`]: { status: 403 }, [`${GH}users/jdoe`]: { status: 403 } }),
    });

    expect(ok.status).toBe('ok');
    expect(ok.credit.status).toBe('ok');
    expect(blocked.credit.status).toBe('unknown');
    expect(blocked.credit.gaps).toEqual(['GitHub profile jdoe: 403']);
    expect(blocked.reasons.join()).not.toMatch(/mismatch/);
    expect(blocked.reasons.every((x) => x.startsWith('could not verify:'))).toBe(true);
    expect(blocked.hash).toBe(ok.hash);
  });
});

describe('SSRF guard (net.mjs) on every request', () => {
  const GH = 'https://api.github.com/';

  it('a catalog host that resolves to 127.0.0.1 is suspect, never fetched, never dead or ok', async () => {
    const lookup = async (host) => (host === 'internal.example.com' ? [{ address: '127.0.0.1', family: 4 }] : PUBLIC());
    const fetch = mockFetch({ [`${GH}repos/a/b`]: repo('a/b') });
    const r = await auditRow(row('https://internal.example.com/mcp', 'https://internal.example.com/docs'), { lookup, fetch });
    expect(r.status).toBe('suspect');
    expect(r.reasons.join()).toMatch(/MCP endpoint https:\/\/internal.example.com\/mcp resolves to a non-public address \(non-public address \(127.0.0.1\)\)/);
    expect(r.reasons.join()).toMatch(/sourceUrl https:\/\/internal.example.com\/docs resolves to a non-public address/);
    expect(fetch.calls.some((u) => u.includes('internal.example.com'))).toBe(false);
  });

  it('an IPv4-mapped IPv6 literal [::ffff:7f00:1] is blocked (the reviewer repro)', async () => {
    const fetch = mockFetch({ 'http://[::ffff:7f00:1]:8080/r': { status: 302, headers: { location: '/internal' } }, 'http://[::ffff:7f00:1]:8080/internal': {} });
    const r = await auditRow(row('http://[::ffff:7f00:1]:8080/r', 'http://[::ffff:7f00:1]:8080/r', { developer: 'x' }), { fetch });
    expect(parseInstall('http://[::ffff:7f00:1]:8080/r').kind).toBe('remote');
    expect(r.status).toBe('suspect');
    expect(r.reasons.join()).toMatch(/resolves to a non-public address/);
    expect(fetch.calls).toEqual([]);
  });

  it('a public first hop that redirects to 169.254.169.254 is blocked before the second hop', async () => {
    const meta = 'http://169.254.169.254/latest/meta-data/';
    const fetch = mockFetch({
      'https://mcp.example.net/mcp': { status: 302, headers: { location: meta } },
      [meta]: { body: { secret: 'x' } },
      [`${GH}repos/a/b`]: repo('a/b'),
    });
    const r = await auditRow(row('https://mcp.example.net/mcp', 'https://github.com/a/b'), { fetch });
    expect(r.status).toBe('suspect');
    expect(r.reasons.join()).toMatch(/MCP endpoint https:\/\/mcp.example.net\/mcp resolves to a non-public address \(non-public address \(169.254.169.254\)\)/);
    expect(fetch.calls).toContain('https://mcp.example.net/mcp');
    expect(fetch.calls).not.toContain(meta);
    expect(JSON.stringify(r)).not.toMatch(/secret/);
  });

  it('registries and api.github.com go through the guard too', async () => {
    const lookup = async () => [{ address: '10.0.0.5', family: 4 }];
    const fetch = mockFetch({ 'https://registry.npmjs.org/pkg': { body: { 'dist-tags': { latest: '1' }, versions: { 1: {} } } }, [`${GH}repos/a/pkg`]: repo('a/pkg') });
    const r = await auditRow(row('npx pkg', 'https://github.com/a/pkg'), { lookup, fetch });
    expect(fetch.calls).toEqual([]);
    expect(r.status).toBe('suspect');
    expect(r.status).not.toBe('dead');
  }, 20000);
});

describe('per-run request cache', () => {
  it('fetches a URL used as both installCommand and sourceUrl once', async () => {
    const fetch = mockFetch({ 'https://mcp.example.net/mcp': { status: 401 } });
    const r = await auditRow(row('https://mcp.example.net/mcp', 'https://mcp.example.net/mcp', { developer: 'x' }), { fetch });
    expect(r.status).toBe('ok');
    expect(fetch.calls.filter((u) => u === 'https://mcp.example.net/mcp')).toHaveLength(1);
  });
});
