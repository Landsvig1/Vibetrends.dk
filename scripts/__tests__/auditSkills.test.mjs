import { describe, it, expect } from 'vitest';
import {
  auditCatalog,
  parseFrontmatter,
  descriptionInstallCommands,
  renderedInstallSnippet,
  parseLicenseHolder,
  judgeCredit,
  stripEmails,
  rowHash,
  planSkillsRun,
  loadCatalog,
} from '../audits/skills.mjs';

// Routes a URL to a canned response. Unknown URLs 404, which is what GitHub
// answers for anything that does not exist.
function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const route = routes[url];
    if (!route) return response(404, 'Not Found');
    return response(route.status ?? 200, route.body, route.headers);
  };
  return { fetchImpl, calls };
}

// Real Response objects: guardedFetch streams the body and handles 3xx itself.
function response(status, body = '', headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(status >= 300 && status < 400 ? null : text, { status, headers });
}

// Every host resolves to a public address unless a test says otherwise, so no
// test touches real DNS.
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

const SKILL_MD = `---
name: demo-skill
description: Checks a plan for gaps.
---

# Demo skill
`;

const row = (over = {}) => ({
  id: 's_1',
  slug: 'demo-skill',
  title: 'Demo Skill',
  githubUrl: 'https://github.com/acme/skills/tree/main/demo-skill',
  source: null,
  description_en: 'Reviews a plan.',
  vibeCoder: 'acme',
  ...over,
});

const opts = (fetchImpl, lookup = publicLookup) => ({ fetchImpl, lookup, retries: 0, delayMs: 0 });

describe('auditCatalog', () => {
  it('ok: repo live, SKILL.md at the subdirectory, frontmatter surfaced', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: { full_name: 'acme/skills', archived: false, default_branch: 'main' } },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
    });
    const [r] = await auditCatalog([row()], opts(fetchImpl));
    expect(r.status).toBe('ok');
    expect(r.reasons).toEqual([]);
    expect(r.upstream).toEqual({
      name: 'demo-skill',
      description: 'Checks a plan for gaps.',
      doc_path: 'demo-skill/SKILL.md',
    });
    expect(r.catalog).toEqual({ title: 'Demo Skill', description_en: 'Reviews a plan.' });
  });

  it('dead: repo 404', async () => {
    const { fetchImpl } = mockFetch({});
    const [r] = await auditCatalog([row()], opts(fetchImpl));
    expect(r.status).toBe('dead');
    expect(r.reasons[0]).toMatch(/repo acme\/skills not found \(404\)/);
  });

  it('dead: repo live but the skill directory is gone', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: { full_name: 'acme/skills', archived: false, default_branch: 'main' } },
    });
    const [r] = await auditCatalog([row()], opts(fetchImpl));
    expect(r.status).toBe('dead');
    expect(r.reasons[0]).toMatch(/skill path demo-skill not found/);
  });

  it('suspect: archived repo', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: { full_name: 'acme/skills', archived: true, default_branch: 'main' } },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
    });
    const [r] = await auditCatalog([row()], opts(fetchImpl));
    expect(r.status).toBe('suspect');
    expect(r.reasons).toEqual(['repo acme/skills is archived']);
  });

  it('suspect: repo renamed to another owner, SKILL.md read from the new location', async () => {
    const { fetchImpl, calls } = mockFetch({
      // GitHub 301s the old name to the repo id; guardedFetch follows it.
      'https://api.github.com/repos/acme/skills': {
        status: 301,
        headers: { location: 'https://api.github.com/repositories/123' },
      },
      'https://api.github.com/repositories/123': {
        body: { full_name: 'newco/moved-skills', archived: false, default_branch: 'main' },
      },
      'https://raw.githubusercontent.com/newco/moved-skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
    });
    const [r] = await auditCatalog([row()], opts(fetchImpl));
    expect(r.status).toBe('suspect');
    expect(r.reasons).toEqual(['repo moved: acme/skills now redirects to newco/moved-skills']);
    expect(r.upstream.name).toBe('demo-skill');
    expect(calls).toContain('https://raw.githubusercontent.com/newco/moved-skills/main/demo-skill/SKILL.md');
  });

  it('repo-root URL: finds the SKILL.md in the tree by slug, one repo call per repo', async () => {
    const { fetchImpl, calls } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: { full_name: 'acme/skills', archived: false, default_branch: 'main' } },
      'https://api.github.com/repos/acme/skills/git/trees/main?recursive=1': {
        body: { tree: [{ path: 'skills/demo-skill/SKILL.md' }, { path: 'skills/other/SKILL.md' }] },
      },
      'https://raw.githubusercontent.com/acme/skills/main/skills/demo-skill/SKILL.md': { body: SKILL_MD },
    });
    const rootRow = row({ githubUrl: 'https://github.com/acme/skills' });
    const results = await auditCatalog([rootRow, { ...rootRow, id: 's_2', slug: 'missing', title: 'Missing' }], opts(fetchImpl));
    expect(results[0].status).toBe('ok');
    expect(results[0].upstream.doc_path).toBe('skills/demo-skill/SKILL.md');
    expect(results[1].status).toBe('suspect');
    expect(results[1].reasons).toEqual(['repo root URL; the repo has 2 SKILL.md files, none matching slug missing']);
    expect(calls.filter((u) => u === 'https://api.github.com/repos/acme/skills')).toHaveLength(1);
  });

  it('rate limit: remaining rows are reported as not checked, never as dead', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': { status: 403, body: {}, headers: { 'x-ratelimit-remaining': '0' } },
    });
    const [r] = await auditCatalog([row()], opts(fetchImpl));
    expect(r.status).toBe('suspect');
    expect(r.reasons).toEqual([]);
    expect(r.gaps[0]).toMatch(/rate limit/);
    expect(r.credit.status).toBe('unknown');
  });

  it('flags a description install command that names another repo', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: { full_name: 'acme/skills', archived: false, default_branch: 'main' } },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
    });
    const [r] = await auditCatalog(
      [row({ description_en: 'Install with `npx skills add other/repo`.' })],
      opts(fetchImpl)
    );
    expect(r.status).toBe('suspect');
    expect(r.reasons[0]).toMatch(/names other\/repo, not acme\/skills/);
  });

  it('reports the skills CLI command for a /tree/ URL, with nothing systemic', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: { full_name: 'acme/skills', archived: false, default_branch: 'main' } },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
    });
    const [r] = await auditCatalog([row()], opts(fetchImpl));
    expect(r.status).toBe('ok');
    expect(r.install).toBe('npx skills add https://github.com/acme/skills/tree/main/demo-skill');
    expect(r.systemic).toEqual([]);
  });
});

describe('parseFrontmatter', () => {
  it('reads quoted and folded descriptions', () => {
    expect(parseFrontmatter('---\nname: "a"\ndescription: >\n  one\n  two\n---\nbody')).toEqual({
      name: 'a',
      description: 'one two',
      author: null,
      license: null,
    });
  });
  it('reads author nested under metadata', () => {
    const fm = parseFrontmatter('---\nname: a\ndescription: b\nlicense: MIT\nmetadata:\n  author: Jane Doe\n---\n');
    expect(fm.author).toBe('Jane Doe');
    expect(fm.license).toBe('MIT');
  });
  it('returns nulls without frontmatter', () => {
    expect(parseFrontmatter('# README')).toEqual({ name: null, description: null, author: null, license: null });
  });
});

describe('helpers', () => {
  it('extracts install commands from inline code only', () => {
    expect(descriptionInstallCommands('Run `npx demo-cli install` then `/polish`.')).toEqual(['npx demo-cli install']);
  });
  it('renders no snippet for non-GitHub sources', () => {
    expect(renderedInstallSnippet('https://skills.example.com/x')).toBeNull();
  });
});

const repoMeta = (over = {}) => ({
  full_name: 'acme/skills',
  archived: false,
  default_branch: 'main',
  owner: { login: 'acme', html_url: 'https://github.com/acme' },
  ...over,
});

describe('credit', () => {
  it('ok: catalog credit matches the repo owner handle, no profile call spent', async () => {
    const { fetchImpl, calls } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: repoMeta() },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
    });
    const [r] = await auditCatalog([row()], opts(fetchImpl));
    expect(r.credit.status).toBe('ok');
    expect(r.credit.found[0]).toEqual({ name: null, handle: 'acme', url: 'https://github.com/acme', source: 'github-owner' });
    expect(calls).not.toContain('https://api.github.com/users/acme');
  });

  it('missing: placeholder catalog credit, evidence cites its URLs and carries no email', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: repoMeta() },
      'https://api.github.com/users/acme': { body: { name: 'Acme Labs', blog: 'https://acme.example.com' } },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': {
        body: '---\nname: demo-skill\ndescription: x\nauthor: Jane Doe <jane@example.com>\n---\n',
      },
      'https://raw.githubusercontent.com/acme/skills/main/LICENSE': {
        body: 'MIT License\n\nCopyright (c) 2025 Jane Doe <jane@example.com>\n',
      },
    });
    const [r] = await auditCatalog([row({ vibeCoder: 'Vibetrends Bot' })], opts(fetchImpl));
    expect(r.credit.status).toBe('missing');
    expect(r.credit.found).toEqual([
      { name: 'Acme Labs', handle: 'acme', url: 'https://github.com/acme', source: 'github-owner', blog: 'https://acme.example.com' },
      { name: 'Jane Doe', handle: null, url: 'https://github.com/acme/skills/blob/main/demo-skill/SKILL.md', source: 'skill-frontmatter' },
      { name: 'Jane Doe', handle: null, url: 'https://github.com/acme/skills/blob/main/LICENSE', source: 'license' },
    ]);
    expect(JSON.stringify(r.credit)).not.toMatch(/@/);
  });

  it('mismatch: catalog credits the owner of a fork, not the upstream author', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': {
        body: repoMeta({
          fork: true,
          parent: { full_name: 'orig/skills', html_url: 'https://github.com/orig/skills', owner: { login: 'orig' } },
        }),
      },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
    });
    const [r] = await auditCatalog([row()], opts(fetchImpl));
    expect(r.credit.status).toBe('mismatch');
    expect(r.credit.note).toMatch(/fork owner; upstream is orig \(https:\/\/github.com\/orig\/skills\)/);
    expect(r.credit.found.map((f) => f.source)).toEqual(['github-owner', 'github-fork-parent']);
  });

  it('mismatch: catalog names someone no public source names', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: repoMeta() },
      'https://api.github.com/users/acme': { body: { name: 'Acme Labs' } },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
    });
    const [r] = await auditCatalog([row({ vibeCoder: 'someone-else' })], opts(fetchImpl));
    expect(r.credit.status).toBe('mismatch');
  });

  it('ok: catalog credit matches the profile name rather than the handle', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: repoMeta() },
      'https://api.github.com/users/acme': { body: { name: 'Acme Labs' } },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
    });
    const [r] = await auditCatalog([row({ vibeCoder: 'Acme Labs' })], opts(fetchImpl));
    expect(r.credit.status).toBe('ok');
  });

  it('unknown: repo gone, so no evidence and no guess', async () => {
    const { fetchImpl } = mockFetch({});
    const [r] = await auditCatalog([row()], opts(fetchImpl));
    expect(r.credit).toMatchObject({ catalog: 'acme', found: [], status: 'unknown' });
  });

  it('judgeCredit never invents: empty evidence is unknown even for a placeholder', () => {
    expect(judgeCredit('Vibetrends Bot', []).status).toBe('unknown');
  });

  it('parseLicenseHolder handles year ranges and rejects template placeholders', () => {
    expect(parseLicenseHolder('Copyright (c) 2023-2025 Example Corp, Inc.\n')).toBe('Example Corp, Inc');
    expect(parseLicenseHolder('Copyright © 2024 Sample Labs, PBC. All rights reserved.')).toBe('Sample Labs, PBC');
    expect(parseLicenseHolder('Copyright [yyyy] [name of copyright owner]')).toBeNull();
    expect(parseLicenseHolder('Apache License 2.0 with no copyright line')).toBeNull();
    expect(parseLicenseHolder('      copyright notice that is included in or attached to the work\n')).toBeNull();
  });

  it('stripEmails removes bare and bracketed addresses', () => {
    expect(stripEmails('Jane Doe (jane@example.com)')).toBe('Jane Doe');
    expect(stripEmails('jane@example.com')).toBeNull();
  });
});

describe('rowHash', () => {
  it('is stable for the same row and moves when a judged field changes', async () => {
    const routes = {
      'https://api.github.com/repos/acme/skills': { body: repoMeta() },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
    };
    const [a] = await auditCatalog([row()], opts(mockFetch(routes).fetchImpl));
    const [b] = await auditCatalog([row()], opts(mockFetch(routes).fetchImpl));
    const [c] = await auditCatalog([row({ description_en: 'Something else.' })], opts(mockFetch(routes).fetchImpl));
    expect(a.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(a.hash).toBe(b.hash);
    expect(c.hash).not.toBe(a.hash);
    expect(rowHash(a)).toBe(a.hash);
  });
});

const LIMITED = { status: 403, body: {}, headers: { 'x-ratelimit-remaining': '0' } };

describe('rate limit and failed lookups', () => {
  it('refused profile call: credit is unknown with a gap, never mismatch', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/jdoe/demo-skill': {
        body: repoMeta({ full_name: 'jdoe/demo-skill', owner: { login: 'jdoe', html_url: 'https://github.com/jdoe' } }),
      },
      'https://api.github.com/users/jdoe': LIMITED,
      'https://raw.githubusercontent.com/jdoe/demo-skill/main/skill/SKILL.md': { body: SKILL_MD },
    });
    const [r] = await auditCatalog(
      [row({ githubUrl: 'https://github.com/jdoe/demo-skill/tree/main/skill', vibeCoder: 'Jane Doe' })],
      opts(fetchImpl)
    );
    expect(r.credit.status).toBe('unknown');
    expect(r.credit.note).toMatch(/not checked: owner profile jdoe/);
    expect(r.gaps).toEqual(['owner profile jdoe not checked: GitHub API rate limit reached (set GITHUB_TOKEN)']);
    expect(r.reasons).toEqual([]);
  });

  it('skips the profile call when the LICENSE already names the credited person', async () => {
    const { fetchImpl, calls } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: repoMeta() },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
      'https://raw.githubusercontent.com/acme/skills/main/LICENSE': { body: 'Copyright (c) 2025 Jane Doe\n' },
    });
    const [r] = await auditCatalog([row({ vibeCoder: 'Jane Doe' })], opts(fetchImpl));
    expect(r.credit.status).toBe('ok');
    expect(calls.some((u) => u.includes('/users/'))).toBe(false);
  });

  it('one profile call per owner across a run', async () => {
    const { fetchImpl, calls } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: repoMeta() },
      'https://api.github.com/users/acme': { body: { name: 'Acme Labs' } },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
      'https://raw.githubusercontent.com/acme/skills/main/other/SKILL.md': { body: SKILL_MD },
    });
    await auditCatalog(
      [
        row({ vibeCoder: 'x' }),
        row({ id: 's_2', slug: 'other', githubUrl: 'https://github.com/acme/skills/tree/main/other', vibeCoder: 'x' }),
      ],
      opts(fetchImpl)
    );
    expect(calls.filter((u) => u === 'https://api.github.com/users/acme')).toHaveLength(1);
    expect(calls.filter((u) => u === 'https://api.github.com/repos/acme/skills')).toHaveLength(1);
  });

  it('refused tree call after a good repo call: gap, not dead, no false SKILL.md finding', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: repoMeta() },
      'https://api.github.com/repos/acme/skills/git/trees/main?recursive=1': LIMITED,
    });
    const [r] = await auditCatalog([row({ githubUrl: 'https://github.com/acme/skills' })], opts(fetchImpl));
    expect(r.status).toBe('suspect');
    expect(r.reasons).toEqual([]);
    expect(r.gaps).toEqual(['SKILL.md not located: GitHub API rate limit reached (set GITHUB_TOKEN)']);
    expect(r.credit.status).toBe('ok');
  });

  it('once the budget is spent, later repos are not checked rather than judged', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: repoMeta(), headers: { 'x-ratelimit-remaining': '0' } },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
    });
    const results = await auditCatalog(
      [row(), row({ id: 's_2', slug: 'x', githubUrl: 'https://github.com/other/repo', vibeCoder: 'other' })],
      opts(fetchImpl)
    );
    expect(results[0].status).toBe('ok');
    expect(results[1]).toMatchObject({ status: 'suspect', reasons: [] });
    expect(results[1].gaps[0]).toMatch(/not checked/);
    expect(results[1].credit.status).toBe('unknown');
  });

  it('rowHash ignores gaps and credit notes, but not the owner profile name', async () => {
    const routes = {
      'https://api.github.com/repos/acme/skills': { body: repoMeta() },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
      'https://api.github.com/users/acme': { body: { name: 'Acme Labs' } },
    };
    const [r] = await auditCatalog([row({ vibeCoder: 'Acme Labs' })], opts(mockFetch(routes).fetchImpl));
    const withGap = { ...r, status: 'suspect', gaps: ['owner profile acme not checked'], credit: { ...r.credit, note: 'x' } };
    expect(rowHash(withGap)).toBe(r.hash);
    const renamed = {
      ...r,
      credit: { ...r.credit, found: r.credit.found.map((f) => (f.source === 'github-owner' ? { ...f, name: 'Acme Inc' } : f)) },
    };
    expect(rowHash(renamed)).not.toBe(r.hash);
  });
});

describe('planSkillsRun (shared state.mjs with gap rows held back)', () => {
  const H = (c) => c.repeat(16);
  const r = (id, hash, gaps = []) => ({ id, status: gaps.length ? 'suspect' : 'ok', reasons: [], gaps, systemic: [], hash });
  const dec = new Date('2026-12-15T03:07:00Z');
  const dec2 = new Date('2026-12-22T03:07:00Z');

  it('a gap two runs in a row: held once, then judged with the gap, never a stored hash', () => {
    const run1 = planSkillsRun([r('a', H('a')), r('b', H('b'), ['403'])], null, { now: dec });
    expect(run1.rows[1]).toMatchObject({ judge: false, deferred: true });
    expect(run1.state.pending).toEqual(['b']);

    const run2 = planSkillsRun([r('a', H('a')), r('b', H('b'), ['403'])], run1.state, { now: dec2 });
    expect(run2.rows[1]).toMatchObject({ judge: true, deferred: false });
    expect(run2.summary).toMatchObject({ judge: 1, gaps: 1, deferred: [] });
    expect(run2.state.hashes).toEqual({ a: H('a') });
    expect(run2.state.pending).toEqual([]);
  });

  it('rejects an id the state format cannot store, also on a held gap row', () => {
    expect(() => planSkillsRun([r('bad id <x>', H('a'), ['403'])], null, { now: dec })).toThrow(/does not match/);
    expect(() => planSkillsRun([r('bad id <x>', H('a'))], null, { now: dec })).toThrow(/does not match/);
  });

  it('removed: a deleted pending row is reported, a held gap row is not', () => {
    const prev = { v: 1, lastFull: '2026-12', hashes: { a: H('a'), g: H('c') }, pending: ['gone'] };
    const { summary, state } = planSkillsRun([r('a', H('a')), r('g', H('c'), ['403'])], prev, { now: dec2 });
    expect(summary.removed).toEqual(['gone']);
    expect(state.pending).toEqual(['g']);
  });

  it('a night whose only news is a held gap row does not meet the stop condition', () => {
    const prev = { v: 1, lastFull: '2026-12', hashes: { a: H('a'), b: H('b') }, pending: [] };
    const { summary, state } = planSkillsRun([r('a', H('a')), r('b', H('b'), ['403'])], prev, { now: dec2 });
    expect(summary).toMatchObject({ judge: 0, removed: [], deferred: ['b'] });
    const stop = summary.judge === 0 && summary.removed.length === 0 && summary.deferred.length === 0;
    expect(stop).toBe(false);
    // The state the routine must store carries b in pending, so the next run judges it.
    expect(state.pending).toEqual(['b']);
    expect(state.hashes).toEqual({ a: H('a') });
  });

  it('a pending gap row counts against the cap', () => {
    const prev = { v: 1, lastFull: '2026-12', hashes: {}, pending: ['g'] };
    const { rows, summary } = planSkillsRun([r('g', H('c'), ['403']), r('a', H('a'))], prev, { now: dec2, cap: 1 });
    expect(rows.map((x) => x.judge)).toEqual([true, false]);
    expect(summary.deferred).toEqual(['a']);
  });

  it('a row with gaps is not judged, gets no hash, and is pending; it is judged next run once complete', () => {
    const run1 = planSkillsRun([r('a', H('a')), r('b', H('b'), ['rate limit'])], null, { now: dec });
    expect(run1.rows.map((x) => [x.id, x.judge, x.deferred])).toEqual([
      ['a', true, false],
      ['b', false, true],
    ]);
    expect(run1.state.hashes).toEqual({ a: H('a') });
    expect(run1.state.pending).toEqual(['b']);
    expect(run1.summary).toMatchObject({ mode: 'full', judge: 1, gaps: 1, deferred: ['b'], removed: [] });

    const run2 = planSkillsRun([r('a', H('a')), r('b', H('b'))], run1.state, { now: dec2 });
    expect(run2.summary).toMatchObject({ mode: 'delta', judge: 1, deferred: [] });
    expect(run2.rows.find((x) => x.id === 'b').judge).toBe(true);
    expect(run2.state.hashes).toEqual({ a: H('a'), b: H('b') });
  });

  it('a gap on a previously judged row drops its stored hash and makes it pending, not removed', () => {
    const run1 = planSkillsRun([r('a', H('a'))], null, { now: dec });
    const run2 = planSkillsRun([r('a', H('a'), ['rate limit'])], run1.state, { now: dec2 });
    expect(run2.rows[0]).toMatchObject({ judge: false, deferred: true, changed: false });
    expect(run2.state).toMatchObject({ hashes: {}, pending: ['a'] });
    expect(run2.summary.removed).toEqual([]);
  });

  it('gap rows do not use up the cap', () => {
    const rows = [r('g', H('c'), ['x']), r('a', H('a')), r('b', H('b'))];
    const { summary } = planSkillsRun(rows, null, { now: dec, cap: 2 });
    expect(summary.judge).toBe(2);
    expect(summary.deferred).toEqual(['g']);
  });

  it('unchanged rows in a delta run are neither judged nor deferred', () => {
    const run1 = planSkillsRun([r('a', H('a')), r('b', H('b'))], null, { now: dec });
    const run2 = planSkillsRun([r('a', H('a')), r('b', H('d'))], run1.state, { now: dec2 });
    expect(run2.rows.map((x) => x.judge)).toEqual([false, true]);
    expect(run2.summary.judge).toBe(1);
  });
});

describe('loadCatalog', () => {
  const BASE = 'https://site.example.com';
  const list = [{ id: 's_1', slug: 'demo-skill', title: 'Demo Skill', githubUrl: 'https://github.com/acme/skills', vibeCoder: 'acme' }];
  const mcp = (body, status = 200) => ({ status, body });
  const load = (mcpRoute) =>
    loadCatalog(BASE, {
      fetchImpl: mockFetch({ [`${BASE}/api/skills`]: { body: list }, [`${BASE}/api/mcp`]: mcpRoute }).fetchImpl,
    });
  const text = (rows) => ({ result: { content: [{ type: 'text', text: JSON.stringify(rows) }] } });

  it('joins the English text by id', async () => {
    const rows = await load(mcp(text([{ id: 's_1', title: 'Demo Skill', description: 'Reviews a plan.' }])));
    expect(rows[0]).toMatchObject({ id: 's_1', description_en: 'Reviews a plan.', vibeCoder: 'acme' });
  });

  it.each([
    ['a non-2xx MCP response', mcp({}, 500), /returned 500/],
    ['no text', mcp({ result: { content: [] } }), /no text/],
    ['a tool error', mcp({ result: { isError: true, content: [{ type: 'text', text: 'boom' }] } }), /no text/],
    ['zero rows', mcp(text([])), /zero rows/],
  ])('throws on %s instead of emitting rows with no English text', async (_name, route, msg) => {
    await expect(load(route)).rejects.toThrow(msg);
  });

  // A fetch that only ends when its signal aborts, like a stalled connection.
  const hangs = (init) =>
    new Promise((_resolve, reject) => {
      if (!init?.signal) return; // no signal: never settles, the test times out
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });

  it.each([
    ['GET /api/skills', () => (_url, init) => hangs(init)],
    [
      'POST /api/mcp',
      () => (url, init) =>
        url.endsWith('/api/skills') ? Promise.resolve({ ok: true, status: 200, json: async () => list }) : hangs(init),
    ],
  ])('rejects when %s stalls', async (_name, make) => {
    await expect(loadCatalog(BASE, { fetchImpl: make(), timeoutMs: 50 })).rejects.toThrow();
  }, 2000);
});

describe('LICENSE read failures', () => {
  it('a 5xx on LICENSE is a gap, not "no LICENSE", so credit is not judged a mismatch', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: repoMeta() },
      'https://api.github.com/users/acme': { body: { name: 'Acme Labs' } },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
      'https://raw.githubusercontent.com/acme/skills/main/LICENSE': { status: 503, body: 'unavailable' },
    });
    const [r] = await auditCatalog([row({ vibeCoder: 'Jane Doe' })], opts(fetchImpl));
    expect(r.gaps).toContain('LICENSE could not be read: LICENSE: HTTP 503');
    expect(r.credit.status).toBe('unknown');
    expect(r.reasons).toEqual([]);
  });

  it('404 on every LICENSE name is simply no LICENSE, no gap', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: repoMeta() },
      'https://raw.githubusercontent.com/acme/skills/main/demo-skill/SKILL.md': { body: SKILL_MD },
    });
    const [r] = await auditCatalog([row()], opts(fetchImpl));
    expect(r.gaps).toEqual([]);
    expect(r.credit.status).toBe('ok');
  });
});

describe('outbound requests go through the SSRF guard', () => {
  const sourceRow = (url) => row({ githubUrl: url, source: null });

  it('a catalog source resolving to 127.0.0.1 is never fetched: suspect with a fixed reason, not dead', async () => {
    const { fetchImpl, calls } = mockFetch({ 'https://skills.example.com/x': { body: 'secret' } });
    const loopback = async () => [{ address: '127.0.0.1', family: 4 }];
    const [r] = await auditCatalog([sourceRow('https://skills.example.com/x')], opts(fetchImpl, loopback));
    expect(calls).toEqual([]);
    expect(r).toMatchObject({ status: 'suspect', reasons: ['source URL resolves to a non-public address'] });
  });

  it('a public first hop redirecting to 169.254.169.254 stops before the metadata hop', async () => {
    const { fetchImpl, calls } = mockFetch({
      'https://skills.example.com/x': { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } },
      'http://169.254.169.254/latest/meta-data/': { body: 'credentials' },
    });
    const [r] = await auditCatalog([sourceRow('https://skills.example.com/x')], opts(fetchImpl));
    expect(calls).toEqual(['https://skills.example.com/x']);
    expect(r.status).toBe('suspect');
    expect(r.reasons).toEqual(['source URL resolves to a non-public address']);
  });

  it('a GitHub API redirect to a private address is a gap, never followed', async () => {
    const { fetchImpl, calls } = mockFetch({
      'https://api.github.com/repos/acme/skills': { status: 301, headers: { location: 'http://10.0.0.5/repo' } },
      'http://10.0.0.5/repo': { body: repoMeta() },
    });
    const [r] = await auditCatalog([row()], opts(fetchImpl));
    expect(calls).not.toContain('http://10.0.0.5/repo');
    expect(r.status).toBe('suspect');
    expect(r.gaps[0]).toMatch(/could not be checked: non-public address \(10\.0\.0\.5\)/);
  });

  it('the GitHub token is not sent to another origin on a redirect', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push([url, init.headers.authorization ?? null]);
      if (url === 'https://api.github.com/repos/acme/skills') {
        return response(302, '', { location: 'https://elsewhere.example.com/repo' });
      }
      return response(200, repoMeta());
    };
    await auditCatalog([row()], { ...opts(fetchImpl), token: 't0ken' });
    expect(seen[0]).toEqual(['https://api.github.com/repos/acme/skills', 'Bearer t0ken']);
    expect(seen[1]).toEqual(['https://elsewhere.example.com/repo', null]);
  });
});

describe('fetch efficiency', () => {
  it('no URL is fetched twice in a run; counts per host land in opts.stats', async () => {
    // Three rows in one repo-root monorepo, two sharing a LICENSE-less repo and
    // an npm package in the description, plus one row on a non-GitHub source
    // shared with another row.
    const { fetchImpl, calls } = mockFetch({
      'https://api.github.com/repos/acme/skills': { body: repoMeta() },
      'https://api.github.com/repos/acme/skills/git/trees/main?recursive=1': {
        body: { tree: [{ path: 'skills/demo-skill/SKILL.md' }, { path: 'skills/other/SKILL.md' }] },
      },
      'https://raw.githubusercontent.com/acme/skills/main/skills/demo-skill/SKILL.md': { body: SKILL_MD },
      'https://raw.githubusercontent.com/acme/skills/main/skills/other/SKILL.md': { body: SKILL_MD },
      'https://registry.npmjs.org/demo-cli': { body: {} },
      'https://skills.example.com/shared': { body: 'ok' },
    });
    const desc = 'Run `npx demo-cli install`.';
    const rootUrl = 'https://github.com/acme/skills';
    const stats = {};
    await auditCatalog(
      [
        row({ githubUrl: rootUrl, description_en: desc }),
        row({ id: 's_2', slug: 'other', title: 'Other', githubUrl: rootUrl, description_en: desc }),
        row({ id: 's_3', slug: 'demo-skill', githubUrl: rootUrl }),
        row({ id: 's_4', slug: 'x', githubUrl: 'https://skills.example.com/shared' }),
        row({ id: 's_5', slug: 'y', githubUrl: 'https://skills.example.com/shared' }),
      ],
      { ...opts(fetchImpl), stats }
    );
    const dupes = calls.filter((u, i) => calls.indexOf(u) !== i);
    expect(dupes).toEqual([]);
    // root SKILL.md probe, 3 LICENSE names, 2 skill docs: 6 raw reads for 3 rows.
    expect(stats).toEqual({
      'api.github.com': 2,
      'raw.githubusercontent.com': 6,
      'registry.npmjs.org': 1,
      'skills.example.com': 1,
    });
  });

  it('a retried transient failure is the only repeat, and it is counted', async () => {
    let n = 0;
    const fetchImpl = async (url) => {
      if (url === 'https://skills.example.com/flaky') return ++n === 1 ? response(503) : response(200, 'ok');
      return response(404);
    };
    const stats = {};
    const [r] = await auditCatalog([row({ githubUrl: 'https://skills.example.com/flaky' })], {
      fetchImpl,
      lookup: publicLookup,
      retries: 1,
      delayMs: 0,
      stats,
    });
    expect(r.reasons).toEqual(['source is not a GitHub repo, SKILL.md not verifiable']);
    expect(stats).toEqual({ 'skills.example.com': 2 });
  });
});

describe('repo-root URL with no matching SKILL.md', () => {
  it('a repo with no SKILL.md anywhere keeps the plain message', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.github.com/repos/acme/tools': { body: repoMeta({ full_name: 'acme/tools' }) },
      'https://api.github.com/repos/acme/tools/git/trees/main?recursive=1': {
        body: { tree: [{ path: 'README.md' }, { path: 'src/index.ts' }] },
      },
    });
    const [r] = await auditCatalog([row({ githubUrl: 'https://github.com/acme/tools' })], opts(fetchImpl));
    expect(r.status).toBe('suspect');
    expect(r.reasons).toEqual(['no SKILL.md for this skill in acme/tools (URL names the repo root)']);
  });
});
