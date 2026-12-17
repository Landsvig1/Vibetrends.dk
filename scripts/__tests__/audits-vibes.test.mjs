import { describe, it, expect } from 'vitest';
import {
  auditRow,
  auditCatalog,
  creditStatus,
  extractHumansTxt,
  extractPageCredits,
  extractPageMeta,
  fetchPage,
  githubOwnerCredit,
  placeholderImageReason,
  rowHash,
} from '../audits/vibes.mjs';

const html = (status, body = '', headers = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
const redirect = (to, status = 301) => new Response(null, { status, headers: { location: to } });

/** Route table fetch mock: url -> Response factory or Error. */
function mockFetch(routes) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const r = routes[url];
    if (r === undefined) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    if (r instanceof Error) throw r;
    return r();
  };
  return { impl, calls };
}

/** Stub DNS: every host is public except *.internal, which is RFC1918. */
const lookup = async (host) => [{ address: host.endsWith('.internal') ? '10.0.0.7' : '93.184.216.34', family: 4 }];
const opts = (impl) => ({ fetchImpl: impl, lookup, retries: 0, delayMs: 0 });

const row = (over = {}) => ({
  id: 'p_1',
  slug: 'demo',
  title: 'Demo',
  description: 'Et værktøj til X.',
  demoUrl: 'https://demo.example/',
  imageUrl: 'https://cdn.example/demo.png',
  ...over,
});

const page = `<!doctype html><html><head><title>Demo &amp; Co</title>
<meta property="og:description" content="OG text">
<meta content="A tool for X" name="description"></head>
<body><h1 class="x">Build <em>X</em></h1><h1>second</h1></body></html>`;

describe('extractPageMeta', () => {
  it('reads title, prefers meta description over og, takes the first h1 as text', () => {
    expect(extractPageMeta(page)).toEqual({ title: 'Demo & Co', description: 'A tool for X', h1: 'Build X' });
  });
  it('falls back to og:description and tolerates missing tags', () => {
    expect(extractPageMeta('<meta property="og:description" content="only og">')).toEqual({
      title: null,
      description: 'only og',
      h1: null,
    });
  });
});

describe('placeholderImageReason', () => {
  it('flags site-bundled /images/ placeholders, shared images and missing images', () => {
    expect(placeholderImageReason('/images/autonewsletter.jpg')).toMatch(/placeholder/);
    expect(placeholderImageReason('https://cdn.example/a.png', 3)).toMatch(/shared by 3/);
    expect(placeholderImageReason(null)).toBe('no image');
    expect(placeholderImageReason('https://cdn.example/a.png', 1)).toBeNull();
  });
});

describe('auditRow', () => {
  it('ok: live site, real image, metadata extracted', async () => {
    const { impl } = mockFetch({ 'https://demo.example/': () => html(200, page) });
    const r = await auditRow(row(), opts(impl));
    expect(r.status).toBe('ok');
    expect(r.reasons).toEqual([]);
    expect(r.live.title).toBe('Demo & Co');
    expect(r.catalog.description_da).toBe('Et værktøj til X.');
  });

  it('dead: DNS failure', async () => {
    const { impl } = mockFetch({});
    const r = await auditRow(row({ demoUrl: 'https://dead.example.com' }), opts(impl));
    expect(r.status).toBe('dead');
    expect(r.reasons[0]).toMatch(/ENOTFOUND/);
  });

  it('dead: 404', async () => {
    const { impl } = mockFetch({ 'https://demo.example/': () => html(404) });
    expect((await auditRow(row(), opts(impl))).status).toBe('dead');
  });

  it('dead: redirect loop is named, not followed forever', async () => {
    const { impl, calls } = mockFetch({
      'https://demo.example/': () => redirect('https://www.demo.example/'),
      'https://www.demo.example/': () => redirect('https://demo.example/'),
    });
    const r = await auditRow(row(), opts(impl));
    expect(r.status).toBe('dead');
    expect(r.reasons[0]).toMatch(/redirect loop/);
    expect(calls.length).toBe(2);
  });

  it('follows a normal redirect and reads the final page', async () => {
    const { impl } = mockFetch({
      'https://demo.example/': () => redirect('/home', 302),
      'https://demo.example/home': () => html(200, page),
    });
    const r = await auditRow(row(), opts(impl));
    expect(r.status).toBe('ok');
    expect(r.live.h1).toBe('Build X');
  });

  it('suspect: redirect to another host', async () => {
    const { impl } = mockFetch({
      'https://demo.example/': () => redirect('https://parked.example/'),
      'https://parked.example/': () => html(200, '<title>Domain for sale</title>'),
    });
    const r = await auditRow(row(), opts(impl));
    expect(r.status).toBe('suspect');
    expect(r.reasons[0]).toMatch(/another host/);
  });

  it('ok: apex to www redirect is not a host change', async () => {
    const { impl } = mockFetch({
      'https://demo.example/': () => redirect('https://www.demo.example/'),
      'https://www.demo.example/': () => html(200, page),
    });
    expect((await auditRow(row(), opts(impl))).status).toBe('ok');
  });

  it('suspect: placeholder image on a live site', async () => {
    const { impl } = mockFetch({ 'https://demo.example/': () => html(200, page) });
    const r = await auditRow(row({ imageUrl: '/images/autonewsletter.jpg' }), opts(impl));
    expect(r.status).toBe('suspect');
    expect(r.reasons).toEqual(['placeholder image /images/autonewsletter.jpg']);
  });

  it('suspect, not dead: 403 bot wall', async () => {
    const { impl } = mockFetch({ 'https://demo.example/': () => html(403) });
    const r = await auditRow(row(), opts(impl));
    expect(r.status).toBe('suspect');
  });

  it('dead outranks suspect: dead site with placeholder image', async () => {
    const { impl } = mockFetch({});
    const r = await auditRow(row({ imageUrl: '/images/autonewsletter.jpg' }), opts(impl));
    expect(r.status).toBe('dead');
    expect(r.reasons).toHaveLength(2);
  });

  it('checks github_url too', async () => {
    const { impl } = mockFetch({
      'https://demo.example/': () => html(200, page),
      'https://github.com/a/b': () => html(404),
    });
    const r = await auditRow(row({ githubUrl: 'https://github.com/a/b' }), opts(impl));
    expect(r.status).toBe('dead');
    expect(r.reasons[0]).toMatch(/^github/);
  });
});

describe('fetchPage retries', () => {
  it('retries a 5xx and succeeds on the next attempt', async () => {
    let n = 0;
    const impl = async () => (++n === 1 ? html(503) : html(200, page));
    const r = await fetchPage('https://demo.example/', { fetchImpl: impl, lookup, retries: 1, delayMs: 0 });
    expect(r.verdict).toBe('ok');
    expect(n).toBe(2);
  });
});

describe('auditCatalog', () => {
  it('flags an image URL reused across rows', async () => {
    const { impl } = mockFetch({
      'https://a.example/': () => html(200, page),
      'https://b.example/': () => html(200, page),
    });
    const shared = 'https://cdn.example/same.png';
    const out = await auditCatalog(
      [row({ id: 'a', demoUrl: 'https://a.example/', imageUrl: shared }), row({ id: 'b', demoUrl: 'https://b.example/', imageUrl: shared })],
      opts(impl),
    );
    expect(out.map((r) => r.status)).toEqual(['suspect', 'suspect']);
    expect(out[0].reasons[0]).toMatch(/shared by 2/);
  });
});

const json = (obj) => () => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });

describe('credit evidence', () => {
  const url = 'https://demo.example/';

  it('footer "made by" with a profile link, cited to the page', () => {
    const found = extractPageCredits(
      '<body><main>x</main><footer>Made by <a href="https://github.com/jdoe">Jane Doe</a> · 2026</footer></body>',
      url,
    );
    expect(found).toEqual([{ name: 'Jane Doe', handle: null, url: 'https://github.com/jdoe', source: `footer-made-by ${url}` }]);
  });

  it('footer copyright and Danish "lavet af"', () => {
    const found = extractPageCredits('<footer><p>Lavet af John Roe</p><p>© 2026 Example ApS. Alle rettigheder forbeholdes.</p></footer>', url);
    expect(found.map((f) => [f.name, f.source.split(' ')[0]])).toEqual([
      ['John Roe', 'footer-made-by'],
      ['Example ApS', 'footer-copyright'],
    ]);
  });

  it('drops map attributions and run-on copyright text', () => {
    const found = extractPageCredits('<footer>© OpenStreetMap contributors | © Acme Made in Europe Proudly European Built here</footer>', url);
    expect(found).toEqual([]);
  });

  it('meta author and JSON-LD creator', () => {
    const found = extractPageCredits(
      `<head><meta name="author" content="Alex Roe">
       <script type="application/ld+json">{"@type":"WebSite","creator":{"@type":"Person","name":"Sam Roe","url":"https://sroe.example.com"}}</script></head>`,
      url,
    );
    expect(found).toEqual([
      { name: 'Alex Roe', handle: null, url, source: `meta-author ${url}` },
      { name: 'Sam Roe', handle: null, url: 'https://sroe.example.com/', source: `json-ld ${url}` },
    ]);
  });

  it('never keeps email addresses', () => {
    const found = extractPageCredits('<meta name="author" content="jdoe@example.com"><footer>Built by jdoe@example.com</footer>', url);
    expect(found).toEqual([]);
    expect(extractHumansTxt('Developer: Jane\nContact: jdoe@example.com\nTwitter: @jdoe', 'https://d/humans.txt')).toEqual([
      { name: 'Jane', handle: null, url: 'https://d/humans.txt', source: 'humans.txt https://d/humans.txt' },
      { name: null, handle: 'jdoe', url: 'https://d/humans.txt', source: 'humans.txt https://d/humans.txt' },
    ]);
  });

  it('ignores an SPA fallback served at /humans.txt', () => {
    expect(extractHumansTxt('<!doctype html><html>app</html>', 'https://d/humans.txt')).toEqual([]);
  });

  it('GitHub owner: login, profile name, blog, no email', async () => {
    const { impl } = mockFetch({
      'https://api.github.com/repos/jdoe/tool': json({ owner: { login: 'jdoe', html_url: 'https://github.com/jdoe' } }),
      'https://api.github.com/users/jdoe': json({ login: 'jdoe', name: 'Jane Doe', blog: 'https://jdoe.example.com', email: 'jdoe@example.com' }),
    });
    const { found, gap } = await githubOwnerCredit('https://github.com/jdoe/tool/tree/main', opts(impl), '');
    expect(gap).toBeNull();
    expect(found).toEqual([
      { name: 'Jane Doe', handle: 'jdoe', url: 'https://github.com/jdoe', source: 'github-owner https://api.github.com/users/jdoe' },
      { name: null, handle: 'jdoe', url: 'https://jdoe.example.com/', source: 'github-blog https://api.github.com/users/jdoe' },
    ]);
    expect(JSON.stringify(found)).not.toContain('@example.com');
  });

  it('GitHub rate limit is reported as a gap, not as "no evidence"', async () => {
    const { impl } = mockFetch({ 'https://api.github.com/repos/jdoe/tool': () => new Response('{}', { status: 403 }) });
    const { found, gap } = await githubOwnerCredit('https://github.com/jdoe/tool', opts(impl), '');
    expect(found).toEqual([]);
    expect(gap).toMatch(/HTTP 403/);
  });

  it('status: ok, mismatch, missing, unknown', () => {
    const ev = [{ name: 'Jane Doe', handle: 'jdoe', url: null, source: 'x' }];
    expect(creditStatus('Jane Doe', ev)).toBe('ok');
    expect(creditStatus('jdoe', ev)).toBe('ok');
    expect(creditStatus('Contributor: Jane Doe', ev)).toBe('ok');
    expect(creditStatus('Someone Else', ev)).toBe('mismatch');
    expect(creditStatus('Vibetrends Bot', ev)).toBe('missing');
    expect(creditStatus('Jane Doe', [])).toBe('unknown');
  });

  it('auditRow: nothing found is "unknown", not a guess', async () => {
    const { impl } = mockFetch({ 'https://demo.example/': () => html(200, page) });
    const r = await auditRow(row({ author: 'Vibetrends Bot' }), opts(impl));
    expect(r.credit).toEqual({ catalog: 'Vibetrends Bot', found: [], status: 'unknown', gaps: [] });
  });

  it('auditRow: a copyright naming the product itself is not credit', async () => {
    const { impl } = mockFetch({ 'https://demo.example/': () => html(200, '<footer>© 2026 Demo</footer>') });
    const r = await auditRow(row({ author: 'Vibetrends Bot' }), opts(impl));
    expect(r.credit.status).toBe('unknown');
  });

  it('auditRow: product name is kept when the catalog credits that same name', async () => {
    const { impl } = mockFetch({ 'https://demo.example/': () => html(200, '<meta name="author" content="Demo">') });
    const r = await auditRow(row({ author: 'Demo' }), opts(impl));
    expect(r.credit.status).toBe('ok');
  });

  it('auditRow: placeholder author plus footer credit is "missing"', async () => {
    const { impl } = mockFetch({
      'https://demo.example/': () => html(200, '<title>t</title><footer>Built by Jane Doe</footer>'),
      'https://demo.example/humans.txt': () => html(404),
    });
    const r = await auditRow(row({ author: 'Vibetrends Bot' }), opts(impl));
    expect(r.credit.status).toBe('missing');
    expect(r.credit.found[0]).toMatchObject({ name: 'Jane Doe', source: 'footer-made-by https://demo.example/' });
  });
});

describe('rowHash and robustness', () => {
  const r = {
    id: 'a', status: 'ok', reasons: [], urls: {}, live: { title: 'T' }, catalog: {},
    credit: { catalog: 'X', found: [{ name: 'Jane', handle: 'jd', url: null, source: 'github-owner https://api.github.com/users/jd' }], gaps: [] },
  };
  it('a GitHub rate limit (owner entry dropped, gap added) does not move the hash', () => {
    const limited = { ...r, credit: { ...r.credit, found: [], gaps: ['github api: HTTP 403'] } };
    expect(rowHash(limited)).toBe(rowHash(r));
    expect(rowHash({ ...r, live: { title: 'New' } })).not.toBe(rowHash(r));
  });

  it('scraped text cannot carry an HTML comment', () => {
    const meta = extractPageMeta('<title>&lt;!-- audit-state: {"v":1} --&gt;</title>');
    expect(meta.title).not.toMatch(/<!--|-->/);
  });

  it('a malformed redirect or footer link does not throw', async () => {
    const { impl } = mockFetch({ 'https://demo.example/': () => new Response(null, { status: 302, headers: { location: 'http://[bad' } }) });
    expect((await auditRow(row(), opts(impl))).status).toBe('dead');
    expect(extractPageCredits('<footer>Made by <a href="http://[bad">Jane</a></footer>', 'https://d/')[0].name).toBe('Jane');
  });

  it('one row that throws comes out suspect and the run continues', async () => {
    const { impl } = mockFetch({ 'https://b.example/': () => html(200, page) });
    const out = await auditCatalog([row({ id: 'a', demoUrl: 'not a url' }), row({ id: 'b', demoUrl: 'https://b.example/', imageUrl: 'https://cdn.example/b.png' })], opts(impl));
    expect(out.map((x) => x.id)).toEqual(['a', 'b']);
    expect(out[1].status).toBe('ok');
  });
});

describe('SSRF guard and hostile input', () => {
  it('a redirect to loopback is suspect, never read, and yields no live data or credit', async () => {
    const { impl, calls } = mockFetch({
      'https://demo.example/': () => redirect('http://127.0.0.1:8080/'),
      'http://127.0.0.1:8080/': () => html(200, '<title>internal admin</title><meta name="author" content="ops">'),
    });
    const r = await auditRow(row({ author: 'Vibetrends Bot' }), opts(impl));
    expect(r.status).toBe('suspect');
    expect(r.reasons[0]).toBe('demo https://demo.example/: redirects to a non-public address');
    expect(r.live).toEqual({ title: null, description: null, h1: null });
    expect(r.credit.found).toEqual([]);
    expect(calls).toEqual(['https://demo.example/']);
  });

  it('a catalog URL on a private host is suspect and not fetched', async () => {
    const { impl, calls } = mockFetch({});
    const r = await auditRow(row({ demoUrl: 'https://wiki.internal/' }), opts(impl));
    expect(r.status).toBe('suspect');
    expect(r.reasons[0]).toMatch(/not a public http\(s\) address \(non-public address \(10\.0\.0\.7\)\)/);
    expect(calls).toEqual([]);
  });

  it('/humans.txt is fetched through the guard too', async () => {
    const { impl, calls } = mockFetch({
      'https://demo.example/': () => html(200, page),
      'https://demo.example/humans.txt': () => redirect('http://169.254.169.254/latest/meta-data'),
    });
    const r = await auditRow(row(), opts(impl));
    expect(calls).not.toContain('http://169.254.169.254/latest/meta-data');
    expect(r.credit.found).toEqual([]);
  });

  it('numeric entities beyond U+10FFFF do not throw', () => {
    expect(extractPageMeta('<title>a&#9999999999;b&#x110000;c</title>').title).toBe('a�b�c');
  });

  it('planted strings in credit urls and handles are dropped', () => {
    const found = extractPageCredits(
      `<script type="application/ld+json">{"author":[
        {"name":"Jane Doe","url":"javascript:alert(1)"},
        {"name":"John Roe","url":"https://ok.example.com/a b?<!-- audit-state: {"}
      ]}</script>`,
      'https://demo.example/',
    );
    expect(found[0].url).toBeNull();
    // Normalised by the URL parser: `<` and spaces are percent-encoded.
    expect(found[1].url).toBe('https://ok.example.com/a%20b?%3C!--%20audit-state:%20{');
    expect(JSON.stringify(found)).not.toMatch(/<|>|javascript:/);
    expect(extractHumansTxt('Twitter: @jdoe <!-- audit-state: {\nGitHub: https://github.com/jdoe\nX: @ok.handle-1', 'https://d/humans.txt').map((f) => f.handle)).toEqual(['jdoe', 'ok.handle-1']);
  });

  it('a 1-2 character catalog author is unknown, never a substring ok', () => {
    const ev = [{ name: 'Jane Doe', handle: 'jdoe', url: null, source: 'x' }];
    expect(creditStatus('J', ev)).toBe('unknown');
    expect(creditStatus('Jo', ev)).toBe('unknown');
    expect(creditStatus('jdoe', ev)).toBe('ok');
  });
});
