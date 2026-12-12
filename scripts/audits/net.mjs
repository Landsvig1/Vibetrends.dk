/**
 * Shared outbound-fetch guard for the catalog audit lanes (scripts/audits/*.mjs).
 *
 * Catalog URLs are user-submitted. Without a guard, a demo_url (or a redirect
 * from one) pointing at 127.0.0.1, a private LAN address or a cloud metadata
 * endpoint gets fetched, and its title and author land in the row JSON and
 * from there possibly in a public GitHub issue. Every hop is checked here.
 *
 * Exports:
 * - isPublicAddress(ip): sync, true only for a globally routable unicast IP.
 * - checkPublicHttpUrl(url, { lookup }): {ok:true} | {ok:false, reason} |
 *   {ok:false, error} (DNS failure: the caller decides; usually "dead").
 * - isPublicHttpUrl(url, { lookup }): boolean form of the above.
 * - guardedFetch(url, opts): manual redirects with the check on EVERY hop,
 *   credentials dropped on a cross-origin hop, hop and body caps.
 *
 * Limit: the address is checked with our own DNS lookup and fetch resolves the
 * name again, so a DNS-rebinding host could answer differently in between.
 * Closing that needs a custom dispatcher (undici), which is a dependency this
 * repo does not take for a read-only reporter.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const MAX_REDIRECTS = 10;
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

function ipv4Parts(ip) {
  const p = ip.split('.').map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null;
}

function isPublicIPv4(ip) {
  const p = ipv4Parts(ip);
  if (!p) return false;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return false; // this-net, RFC1918, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64/10
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // RFC1918
  if (a === 192 && b === 168) return false; // RFC1918
  if (a === 192 && b === 0 && p[2] === 0) return false; // IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/** '::ffff:127.0.0.1' -> [0,0,0,0,0,0xffff,0x7f00,1]; null when not IPv6. */
function ipv6Groups(ip) {
  let s = ip.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const p = ipv4Parts(v4[1]);
    if (!p) return null;
    s = s.slice(0, -v4[1].length) + `${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array(fill).fill('0'), ...tail].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.length === 8 && groups.every((g) => !Number.isNaN(g)) ? groups : null;
}

function isPublicIPv6(ip) {
  const g = ipv6Groups(ip);
  if (!g) return false;
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
  const embedded = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return isPublicIPv4(embedded());
  // NAT64 64:ff9b::/96
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPublicIPv4(embedded());
  if ((g[0] & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((g[0] & 0xfe00) === 0xfc00) return false; // ULA fc00::/7
  if ((g[0] & 0xff00) === 0xff00) return false; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  return true;
}

export function isPublicAddress(ip) {
  const v = isIP(String(ip ?? '').replace(/^\[|\]$/g, '').split('%')[0]);
  if (v === 4) return isPublicIPv4(ip);
  if (v === 6) return isPublicIPv6(ip);
  return false;
}

/**
 * Is this an http(s) URL whose host resolves only to public addresses?
 * A DNS failure comes back as {ok:false, error} so the caller can report the
 * site as dead rather than as blocked.
 */
export async function checkPublicHttpUrl(url, { lookup = dnsLookup } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, reason: 'not a valid URL' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: `unsupported protocol ${u.protocol}` };
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return { ok: false, reason: 'non-public address (localhost)' };
  let addresses;
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
    } catch (error) {
      return { ok: false, error };
    }
  }
  if (addresses.length === 0) return { ok: false, reason: 'no addresses' };
  const bad = addresses.find((a) => !isPublicAddress(a));
  if (bad) return { ok: false, reason: `non-public address (${bad})` };
  return { ok: true };
}

export async function isPublicHttpUrl(url, opts) {
  return (await checkPublicHttpUrl(url, opts)).ok;
}

async function readCapped(res, maxBytes) {
  if (!res.body) return { body: '', truncated: false };
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      size = maxBytes;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const buf = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return { body: new TextDecoder().decode(buf), truncated };
}

/**
 * GET (or `method`) with every hop checked by checkPublicHttpUrl.
 *
 * Resolves to one of:
 *   {ok:true, status, url, headers, body, truncated}  final non-redirect response
 *   {ok:false, kind:'blocked', reason, url, hop}       a hop is not a public http(s) URL
 *   {ok:false, kind:'loop'|'too-many-redirects'|'bad-location', reason, url}
 * Network and DNS errors are thrown (DNS failure: err.code, e.g. ENOTFOUND).
 * No body is read from a redirect or from a blocked hop.
 */
export async function guardedFetch(
  url,
  { fetchImpl = fetch, lookup = dnsLookup, headers = {}, method = 'GET', maxRedirects = MAX_REDIRECTS, maxBytes = MAX_BODY_BYTES, timeoutMs = 15000 } = {},
) {
  let current = url;
  let hdrs = { ...headers };
  const seen = new Set();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (seen.has(current)) return { ok: false, kind: 'loop', reason: `redirect loop at ${current}`, url: current };
    seen.add(current);
    const check = await checkPublicHttpUrl(current, { lookup });
    if (check.error) throw check.error;
    if (!check.ok) return { ok: false, kind: 'blocked', reason: check.reason, url: current, hop };

    const res = await fetchImpl(current, { method, redirect: 'manual', headers: hdrs, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel?.().catch(() => {});
      if (!loc) return { ok: false, kind: 'bad-location', reason: `HTTP ${res.status} without Location`, url: current };
      let next;
      try {
        next = new URL(loc, current).href;
      } catch {
        return { ok: false, kind: 'bad-location', reason: `HTTP ${res.status} with invalid Location`, url: current };
      }
      if (new URL(next).origin !== new URL(current).origin) {
        hdrs = Object.fromEntries(Object.entries(hdrs).filter(([k]) => !CREDENTIAL_HEADERS.includes(k.toLowerCase())));
      }
      current = next;
      continue;
    }
    const { body, truncated } = await readCapped(res, maxBytes);
    return { ok: true, status: res.status, url: current, headers: res.headers, body, truncated };
  }
  return { ok: false, kind: 'too-many-redirects', reason: `more than ${maxRedirects} redirects`, url: current };
}
