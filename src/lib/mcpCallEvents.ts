import { after } from "next/server";
import { hashIp } from "@/lib/rate-limit";
import { getSupabaseServiceRole } from "@/lib/supabase-server";

/**
 * First-party record of JSON-RPC calls to /api/mcp, stored as
 * `event_name = 'mcp_call'` rows in public.analytics_events through the
 * service-role-only record_analytics_event RPC
 * (supabase/migrations/20261130100000_analytics_mcp_call_event.sql).
 *
 * Column mapping (one row per JSON-RPC request that passed the per-IP limit):
 *   item_type  -> method bucket: initialize | server/discover | tools/list |
 *                 tools/call | ping | resources/list |
 *                 resources/templates/list | prompts/list | other
 *   item_slug  -> tool name for tools/call, only if it is a known tool,
 *                 otherwise 'unknown'. Null for other methods.
 *   host_slug  -> client family: clientInfo.name from initialize params or a
 *                 2026-07-28 request's _meta when present, otherwise the first
 *                 User-Agent product token. Lowercased and reduced to
 *                 [a-z0-9._-], max 40 chars.
 *   snippet    -> outcome: ok | error | rate_limited
 *   path       -> access for tools/call: read | write. Null otherwise.
 *   session_id -> HMAC of the client IP salted with the UTC day, so one
 *                 caller's calls group within a day and cannot be linked
 *                 across days or to rate_limits keys.
 *
 * Never stored: raw IPs, tool arguments, search query text, tokens.
 * Not recorded: requests rejected by the per-IP limit (recording those would
 * let a flood write rows the limit exists to stop) and JSON-RPC notifications.
 */

const BUCKETED_METHODS = [
  "initialize",
  "server/discover",
  "tools/list",
  "tools/call",
  "ping",
  "resources/list",
  "resources/templates/list",
  "prompts/list",
] as const;

export type McpMethodBucket = (typeof BUCKETED_METHODS)[number] | "other";
export type McpOutcome = "ok" | "error" | "rate_limited";

export interface McpCallEvent {
  method: McpMethodBucket;
  tool: string | null;
  access: "read" | "write" | null;
  outcome: McpOutcome;
  clientFamily: string | null;
  sessionId: string | null;
}

const FAMILY_MAX = 40;
// Names are self-reported and can be any length; only the start is read.
const FAMILY_INPUT_MAX = 200;

function slugFamily(raw: string): string | null {
  const slug = raw
    .trim()
    .slice(0, FAMILY_INPUT_MAX)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, FAMILY_MAX);
  return slug || null;
}

/** Client family from initialize clientInfo.name, else a coarse UA family. */
export function clientFamily(clientInfoName: unknown, userAgent: string | null): string | null {
  if (typeof clientInfoName === "string" && clientInfoName.trim()) {
    return slugFamily(clientInfoName);
  }
  if (!userAgent) return null;
  const token = userAgent.trim().split(/[\s/]/, 1)[0] ?? "";
  if (/^mozilla$/i.test(token)) return "browser";
  return slugFamily(token);
}

export function methodBucket(method: unknown): McpMethodBucket {
  return (BUCKETED_METHODS as readonly unknown[]).includes(method) ? (method as McpMethodBucket) : "other";
}

/** Daily-rotating pseudonym for the caller. Null if the salt is missing. */
export function dailySessionId(ip: string, now: Date = new Date()): string | null {
  try {
    return hashIp(`mcp-session:${now.toISOString().slice(0, 10)}:${ip}`);
  } catch {
    return null;
  }
}

async function send(event: McpCallEvent): Promise<void> {
  try {
    await getSupabaseServiceRole().rpc("record_analytics_event", {
      p_event_name: "mcp_call",
      p_item_type: event.method,
      p_item_slug: event.tool,
      p_host_slug: event.clientFamily,
      p_snippet: event.outcome,
      p_path: event.access,
      p_session_id: event.sessionId,
    });
  } catch {
    // Dropped. Before the migration the RPC silently ignores 'mcp_call'.
  }
}

/**
 * Fire-and-forget: scheduled with after() so it runs once the response is
 * sent. Outside a request scope (tests, scripts) it falls back to an
 * unawaited promise. Never throws.
 */
export function recordMcpCall(event: McpCallEvent): void {
  try {
    after(() => send(event));
  } catch {
    void send(event);
  }
}
