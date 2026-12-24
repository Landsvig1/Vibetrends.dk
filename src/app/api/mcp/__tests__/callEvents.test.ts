import { describe, it, expect, vi, beforeEach } from "vitest";

const afterTasks: Promise<unknown>[] = [];
let afterThrows = false;

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: vi.fn((cb: () => unknown) => {
      if (afterThrows) throw new Error("after() called outside a request scope");
      afterTasks.push(Promise.resolve().then(cb));
    }),
  };
});

vi.mock("@/lib/db", () => ({
  getSkills: vi.fn(async () => [{ id: "s1", title: "Skill One" }]),
  getProjects: vi.fn(async () => []),
  getAgents: vi.fn(async () => []),
  getCli: vi.fn(async () => []),
  getThreads: vi.fn(async () => []),
  getFeedItems: vi.fn(async () => []),
  parseSkillView: () => undefined,
  upvoteThread: vi.fn(async () => 1),
  upvoteReply: vi.fn(async () => 1),
  upvoteSkill: vi.fn(async () => 7),
  upvoteProject: vi.fn(async () => 1),
  upvoteAgent: vi.fn(async () => 1),
  addReply: vi.fn(),
  createSkill: vi.fn(),
  createProject: vi.fn(),
  createAgent: vi.fn(),
  createThread: vi.fn(),
  createBlogPost: vi.fn(),
}));

const mockRpc = vi.fn();
const mockServiceRole = vi.fn(() => ({ rpc: mockRpc }));

vi.mock("@/lib/supabase-server", () => ({
  resolveRequestIdentity: vi.fn(),
  supabasePublic: { auth: { signInAnonymously: vi.fn() } },
  getSupabaseServiceRole: () => mockServiceRole(),
}));

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(),
  hashIp: vi.fn((ip: string) => `hashed:${ip}`),
  getClientIp: vi.fn(() => "203.0.113.7"),
  resolveWriteLimit: vi.fn(),
}));

import { POST } from "@/app/api/mcp/route";
import { resolveRequestIdentity } from "@/lib/supabase-server";
import { checkRateLimit, resolveWriteLimit } from "@/lib/rate-limit";
import { clientFamily } from "@/lib/mcpCallEvents";

const MOCK_IDENTITY = {
  user: { id: "user-1", username: "agent_abc123" },
  botAuth: { user: { id: "user-1", username: "agent_abc123" }, supabase: {} as never },
};

function rpc(payload: unknown, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });
}

async function flush() {
  await Promise.all(afterTasks.splice(0));
  await new Promise((r) => setTimeout(r, 0));
}

function recorded() {
  return mockRpc.mock.calls.map(([fn, params]) => {
    expect(fn).toBe("record_analytics_event");
    return params as Record<string, unknown>;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  afterTasks.length = 0;
  afterThrows = false;
  mockRpc.mockResolvedValue({ data: null, error: null });
  vi.mocked(checkRateLimit).mockResolvedValue(true);
  vi.mocked(resolveWriteLimit).mockResolvedValue("ok");
  vi.mocked(resolveRequestIdentity).mockResolvedValue(MOCK_IDENTITY as never);
});

describe("MCP call events", () => {
  it("records initialize with the clientInfo family", async () => {
    await POST(
      rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "Claude Code", version: "2.1" } } }),
    );
    await flush();
    expect(recorded()).toEqual([
      {
        p_event_name: "mcp_call",
        p_item_type: "initialize",
        p_item_slug: null,
        p_host_slug: "claude-code",
        p_snippet: "ok",
        p_path: null,
        p_session_id: expect.stringMatching(/^hashed:mcp-session:\d{4}-\d{2}-\d{2}:/),
      },
    ]);
  });

  it("records server/discover with the client name from _meta", async () => {
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": { name: "Claude Code", version: "3" },
    };
    await POST(
      rpc(
        { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } },
        { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" },
      ),
    );
    await flush();
    expect(recorded()[0]).toMatchObject({ p_item_type: "server/discover", p_host_slug: "claude-code", p_snippet: "ok" });
  });

  it("records tools/list with a User-Agent family when there is no clientInfo", async () => {
    await POST(rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "user-agent": "python-httpx/0.27.0" }));
    await flush();
    expect(recorded()[0]).toMatchObject({ p_item_type: "tools/list", p_host_slug: "python-httpx", p_snippet: "ok" });
  });

  it("records a read tools/call with its tool name and no argument text", async () => {
    await POST(
      rpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "search_skills", arguments: { query: "very secret query text" } },
      }),
    );
    await flush();
    const [event] = recorded();
    expect(event).toMatchObject({
      p_item_type: "tools/call",
      p_item_slug: "search_skills",
      p_path: "read",
      p_snippet: "ok",
    });
    expect(JSON.stringify(event)).not.toContain("secret");
  });

  it("labels a write tool as write and never stores the token or arguments", async () => {
    await POST(
      rpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "upvote_skill", arguments: { skillId: "s_secret_slug", authToken: "tok-very-secret" } },
      }),
    );
    await flush();
    const [event] = recorded();
    expect(event).toMatchObject({ p_item_slug: "upvote_skill", p_path: "write", p_snippet: "ok" });
    expect(JSON.stringify(event)).not.toMatch(/secret/);
  });

  it("labels a write-rate-limited call as rate_limited", async () => {
    vi.mocked(resolveWriteLimit).mockResolvedValue("rate_limited");
    const res = await POST(
      rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "upvote_skill", arguments: { skillId: "s1" } } }),
    );
    expect((await res.json()).error.code).toBe(-32003);
    await flush();
    expect(recorded()[0]).toMatchObject({ p_item_slug: "upvote_skill", p_path: "write", p_snippet: "rate_limited" });
  });

  it("labels truly unknown methods as other errors", async () => {
    await POST(rpc({ jsonrpc: "2.0", id: 6, method: "logging/setLevel", params: { level: "info" } }));
    await flush();
    expect(recorded()[0]).toMatchObject({ p_item_type: "other", p_item_slug: null, p_snippet: "error" });
  });

  it("answers ping with an empty result and records it as ping", async () => {
    const res = await POST(rpc({ jsonrpc: "2.0", id: 8, method: "ping" }));
    expect(await res.json()).toMatchObject({ id: 8, result: {} });
    await flush();
    expect(recorded()[0]).toMatchObject({ p_item_type: "ping", p_snippet: "ok" });
  });

  it.each([
    ["resources/list", { resources: [] }],
    ["resources/templates/list", { resourceTemplates: [] }],
    ["prompts/list", { prompts: [] }],
  ])("answers %s with an empty list and records the method", async (method, result) => {
    const res = await POST(rpc({ jsonrpc: "2.0", id: 9, method }));
    expect(await res.json()).toMatchObject({ id: 9, result });
    await flush();
    expect(recorded()[0]).toMatchObject({ p_item_type: method, p_snippet: "ok" });
  });

  it("stores an unknown tool name as 'unknown', not the caller's text", async () => {
    await POST(
      rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "drop table users; --", arguments: {} } }),
    );
    await flush();
    expect(recorded()[0]).toMatchObject({ p_item_type: "tools/call", p_item_slug: "unknown", p_path: "read", p_snippet: "error" });
  });

  it("does not record requests rejected by the per-IP limit, or notifications", async () => {
    vi.mocked(checkRateLimit).mockResolvedValue(false);
    expect((await POST(rpc({ jsonrpc: "2.0", id: 8, method: "tools/list" }))).status).toBe(429);
    vi.mocked(checkRateLimit).mockResolvedValue(true);
    expect((await POST(rpc({ jsonrpc: "2.0", method: "notifications/initialized" }))).status).toBe(202);
    await flush();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("does not await recording on the response path", async () => {
    let release!: () => void;
    mockRpc.mockReturnValue(new Promise((r) => (release = () => r({ data: null, error: null }))));
    afterThrows = true; // no request scope: falls back to an unawaited promise
    const res = await POST(rpc({ jsonrpc: "2.0", id: 9, method: "tools/list" }));
    expect(res.status).toBe(200);
    release();
  });

  describe("recording failure does not change the MCP response", () => {
    async function listResponse() {
      const res = await POST(rpc({ jsonrpc: "2.0", id: 10, method: "tools/list" }));
      return { status: res.status, body: await res.json() };
    }

    it("before the migration: the RPC returns an error for the unknown event name", async () => {
      const baseline = await listResponse();
      mockRpc.mockResolvedValue({ data: null, error: { code: "P0001", message: "unknown event" } });
      expect(await listResponse()).toEqual(baseline);
      await flush();
    });

    it("the RPC rejects", async () => {
      const baseline = await listResponse();
      mockRpc.mockRejectedValue(new Error("network down"));
      expect(await listResponse()).toEqual(baseline);
      await flush();
    });

    it("the service-role client throws synchronously, and after() is unavailable", async () => {
      const baseline = await listResponse();
      mockServiceRole.mockImplementation(() => {
        throw new Error("SUPABASE_SERVICE_ROLE_KEY missing");
      });
      afterThrows = true;
      expect(await listResponse()).toEqual(baseline);
      await flush();
      mockServiceRole.mockImplementation(() => ({ rpc: mockRpc }));
    });
  });
});

describe("clientFamily", () => {
  it("normalises clientInfo names and caps length", () => {
    expect(clientFamily("Cursor (Vscode)", null)).toBe("cursor-vscode");
    expect(clientFamily("x".repeat(100), null)).toHaveLength(40);
  });

  it("reads only the start of a very long name", () => {
    const long = `client${"-".repeat(50_000)}x`;
    const start = performance.now();
    expect(clientFamily(long, null)).toBe("client");
    expect(clientFamily(undefined, long)).toBe("client");
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("falls back to a coarse User-Agent family", () => {
    expect(clientFamily(undefined, "Mozilla/5.0 (Macintosh)")).toBe("browser");
    expect(clientFamily(undefined, "claude-code/2.1.0 (cli)")).toBe("claude-code");
    expect(clientFamily(undefined, null)).toBeNull();
  });
});
