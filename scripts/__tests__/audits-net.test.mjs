import { describe, it, expect } from 'vitest';
import { checkPublicHttpUrl, guardedFetch, isPublicAddress, isPublicHttpUrl } from '../audits/net.mjs';

/** Stub DNS: host -> list of addresses; unknown hosts fail like ENOTFOUND. */
function stubLookup(table) {
  return async (host) => {
    if (!table[host]) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return table[host].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
}

/** Stub fetch: url -> Response factory; records the calls and their headers. */
function stubFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, headers: { ...init.headers } });
    const r = routes[url];
    if (!r) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    return r();
  };
  return { impl, calls };
}

const redirect = (to) => () => new Response(null, { status: 302, headers: { location: to } });
const ok = (body = '<title>x</title>') => () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
const PUBLIC = '93.184.216.34';

describe('isPublicAddress', () => {
  it.each([
    '127.0.0.1', '127.1.2.3', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '255.255.255.255', '224.0.0.1',
    '::', '::1', 'fe80::1', 'febf::1', 'fc00::1', 'fd12:3456::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe', '64:ff9b::7f00:1', '::127.0.0.1',
  ])('rejects %s', (ip) => expect(isPublicAddress(ip)).toBe(false));

  it.each([PUBLIC, '1.1.1.1', '172.32.0.1', '2606:4700::1111', '::ffff:93.184.216.34'])('accepts %s', (ip) =>
    expect(isPublicAddress(ip)).toBe(true));

  it('rejects things that are not IPs', () => {
    expect(isPublicAddress('example.com')).toBe(false);
    expect(isPublicAddress('')).toBe(false);
  });
});

describe('checkPublicHttpUrl', () => {
  const lookup = stubLookup({ 'pub.example': [PUBLIC], 'lan.example': ['10.0.0.5'], 'mixed.example': [PUBLIC, '127.0.0.1'], 'v6.example': ['fd00::1'] });

  it('accepts a public http(s) host', async () => {
    expect(await isPublicHttpUrl('https://pub.example/x', { lookup })).toBe(true);
  });

  it.each([
    ['http://127.0.0.1/', /127\.0\.0\.1/],
    ['http://[::1]/', /::1/],
    ['http://localhost:3000/', /localhost/],
    ['http://app.localhost/', /localhost/],
    ['http://2130706433/', /127\.0\.0\.1/], // decimal form, normalised by URL
    ['https://lan.example/', /10\.0\.0\.5/],
    ['https://mixed.example/', /127\.0\.0\.1/], // one bad record is enough
    ['https://v6.example/', /fd00::1/],
    ['ftp://pub.example/', /unsupported protocol/],
    ['not a url', /not a valid URL/],
  ])('rejects %s', async (url, reason) => {
    const r = await checkPublicHttpUrl(url, { lookup });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(reason);
  });

  it('a DNS failure is an error, not a block', async () => {
    const r = await checkPublicHttpUrl('https://gone.example/', { lookup });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe('ENOTFOUND');
  });
});

describe('guardedFetch', () => {
  const lookup = stubLookup({ 'a.example': [PUBLIC], 'b.example': [PUBLIC], 'evil.example': ['192.168.0.10'] });

  it('follows public redirects and returns the final body', async () => {
    const { impl } = stubFetch({ 'https://a.example/': redirect('/home'), 'https://a.example/home': ok('hi') });
    const r = await guardedFetch('https://a.example/', { fetchImpl: impl, lookup });
    expect(r).toMatchObject({ ok: true, status: 200, url: 'https://a.example/home', body: 'hi', truncated: false });
  });

  it('blocks a redirect to loopback without fetching it', async () => {
    const { impl, calls } = stubFetch({ 'https://a.example/': redirect('http://127.0.0.1:8080/admin') });
    const r = await guardedFetch('https://a.example/', { fetchImpl: impl, lookup });
    expect(r).toMatchObject({ ok: false, kind: 'blocked', url: 'http://127.0.0.1:8080/admin', hop: 1 });
    expect(calls.map((c) => c.url)).toEqual(['https://a.example/']);
  });

  it('blocks a redirect to a host that resolves privately', async () => {
    const { impl, calls } = stubFetch({ 'https://a.example/': redirect('https://evil.example/') });
    expect((await guardedFetch('https://a.example/', { fetchImpl: impl, lookup })).kind).toBe('blocked');
    expect(calls).toHaveLength(1);
  });

  it('blocks the first hop too', async () => {
    const { impl, calls } = stubFetch({});
    expect((await guardedFetch('http://169.254.169.254/latest/meta-data', { fetchImpl: impl, lookup })).kind).toBe('blocked');
    expect(calls).toHaveLength(0);
  });

  it('drops credentials on a cross-origin hop, keeps them same-origin', async () => {
    const { impl, calls } = stubFetch({
      'https://a.example/': redirect('/two'),
      'https://a.example/two': redirect('https://b.example/'),
      'https://b.example/': ok(),
    });
    await guardedFetch('https://a.example/', { fetchImpl: impl, lookup, headers: { Authorization: 'Bearer t', Cookie: 'c=1', accept: 'x' } });
    expect(calls[1].headers).toMatchObject({ Authorization: 'Bearer t', Cookie: 'c=1' });
    expect(calls[2].headers).toEqual({ accept: 'x' });
  });

  it('caps the body', async () => {
    const { impl } = stubFetch({ 'https://a.example/': ok('x'.repeat(5000)) });
    const r = await guardedFetch('https://a.example/', { fetchImpl: impl, lookup, maxBytes: 1000 });
    expect(r.body).toHaveLength(1000);
    expect(r.truncated).toBe(true);
  });

  it('names a loop and caps hops', async () => {
    const loop = stubFetch({ 'https://a.example/': redirect('https://b.example/'), 'https://b.example/': redirect('https://a.example/') });
    expect((await guardedFetch('https://a.example/', { fetchImpl: loop.impl, lookup })).kind).toBe('loop');
    const routes = {};
    for (let i = 0; i < 5; i++) routes[`https://a.example/${i}`] = redirect(`/${i + 1}`);
    const chain = stubFetch(routes);
    expect((await guardedFetch('https://a.example/0', { fetchImpl: chain.impl, lookup, maxRedirects: 3 })).kind).toBe('too-many-redirects');
  });

  it('throws DNS failures so the caller can call the site dead', async () => {
    await expect(guardedFetch('https://gone.example/', { fetchImpl: stubFetch({}).impl, lookup })).rejects.toMatchObject({ code: 'ENOTFOUND' });
  });
});
