/**
 * Protocol-era handling for /api/mcp.
 *
 * MCP 2026-07-28 ("modern") dropped the initialize handshake: every request
 * carries its protocol version and client capabilities in params._meta, and
 * the Streamable HTTP transport mirrors method and tool name into headers.
 * Earlier revisions ("legacy") open with initialize. This server speaks both
 * on the same endpoint, and the request itself says which one applies.
 *
 * Spec: https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning
 *
 * Getting the error codes right matters more than it looks. A client that
 * speaks both eras probes with a modern request and falls back to initialize
 * on any error it does not recognise as modern. -32020 and -32022 are
 * recognised, so returning one of them to a legacy caller would strand it.
 */

import { SITE_ORIGIN } from "@/lib/agentSurface";

export const LEGACY_PROTOCOL_VERSION = "2025-06-18";
export const MODERN_PROTOCOL_VERSION = "2026-07-28";

export const SERVER_INFO = { name: "vibetrends-mcp", version: "1.0.0" };

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

const INVALID_PARAMS = -32602;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** Tool list and server identity only change on deploy. */
const CACHE_TTL_MS = 5 * 60 * 1000;

export interface ProtocolError {
  code: number;
  message: string;
  data?: unknown;
}

/**
 * Whether a request may use the endpoint, judged by its Origin header. The
 * spec requires this so a web page cannot drive the endpoint through a
 * visitor's browser.
 *
 * MCP clients run outside the browser and normally send no Origin. Desktop
 * apps may send an app scheme such as vscode-webview://, which no web page can
 * claim, so those pass too. "null" does not: a sandboxed iframe on any page
 * sends it.
 */
export function isAllowedOrigin(headers: Headers): boolean {
  const origin = headers.get("origin");
  if (origin === null || origin === SITE_ORIGIN) return true;
  try {
    const { protocol } = new URL(origin);
    return protocol !== "http:" && protocol !== "https:";
  } catch {
    return false;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function requestMeta(params: unknown): Record<string, unknown> | undefined {
  const meta = isRecord(params) ? params._meta : undefined;
  return isRecord(meta) ? meta : undefined;
}

/**
 * A request is modern if its _meta names a protocol version, or if its
 * MCP-Protocol-Version header names the modern one. initialize is always
 * legacy: the method does not exist in the modern era.
 */
export function isModernRequest(method: unknown, params: unknown, headers: Headers): boolean {
  if (method === "initialize") return false;
  const meta = requestMeta(params);
  if (meta && META_VERSION in meta) return true;
  return headers.get("mcp-protocol-version")?.trim() === MODERN_PROTOCOL_VERSION;
}

/** Client name from a modern request's _meta. Self-reported: analytics only. */
export function modernClientName(params: unknown): unknown {
  const info = requestMeta(params)?.[META_CLIENT_INFO];
  return isRecord(info) ? info.name : undefined;
}

/** Undo the =?base64?...?= wrapping clients use for non-ASCII header values. */
function decodeHeaderValue(value: string): string | null {
  const encoded = /^=\?base64\?(.*)\?=$/.exec(value)?.[1];
  if (encoded === undefined) return value;
  try {
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function headerMismatch(headers: Headers, header: string, expected: string): ProtocolError | null {
  const raw = headers.get(header);
  if (raw === null) {
    return { code: HEADER_MISMATCH, message: `Header mismatch: required ${header} header is missing` };
  }
  const value = header === "Mcp-Name" ? decodeHeaderValue(raw.trim()) : raw.trim();
  if (value === expected) return null;
  return { code: HEADER_MISMATCH, message: `Header mismatch: ${header} header does not match the request body` };
}

/**
 * Validate a modern request's envelope. All of these are HTTP 400. The header
 * checks are a spec MUST: a proxy may route or rate-limit on the headers, so
 * a request whose body says something else must not run.
 */
export function validateModernRequest(method: unknown, params: unknown, headers: Headers): ProtocolError | null {
  const meta = requestMeta(params);
  const version = meta?.[META_VERSION];
  if (!meta || typeof version !== "string") {
    return { code: INVALID_PARAMS, message: `Invalid params: missing _meta["${META_VERSION}"]` };
  }

  const versionMismatch = headerMismatch(headers, "MCP-Protocol-Version", version);
  if (versionMismatch) return versionMismatch;
  if (version !== MODERN_PROTOCOL_VERSION) {
    return {
      code: UNSUPPORTED_PROTOCOL_VERSION,
      message: "Unsupported protocol version",
      // Modern revisions only: a legacy version cannot be retried in this
      // request shape, it needs the initialize handshake.
      data: { supported: [MODERN_PROTOCOL_VERSION], requested: version },
    };
  }

  if (!isRecord(meta[META_CAPABILITIES])) {
    return { code: INVALID_PARAMS, message: `Invalid params: missing _meta["${META_CAPABILITIES}"]` };
  }

  if (typeof method === "string") {
    const methodMismatch = headerMismatch(headers, "Mcp-Method", method);
    if (methodMismatch) return methodMismatch;
  }
  const name = isRecord(params) ? params.name : undefined;
  if (method === "tools/call" && typeof name === "string") {
    return headerMismatch(headers, "Mcp-Name", name);
  }
  return null;
}

/** Add the fields every modern result carries. */
export function modernResult(result: object): Record<string, unknown> {
  return { ...result, resultType: "complete", _meta: { [META_SERVER_INFO]: SERVER_INFO } };
}

/** Caching hints, required on server/discover and tools/list. Same for every caller. */
export const CACHE_HINTS = { ttlMs: CACHE_TTL_MS, cacheScope: "public" } as const;
