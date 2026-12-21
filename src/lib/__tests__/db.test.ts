import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * These tests characterize the CURRENT behavior of the data layer so the
 * Phase 2 performance refactor (U4/U5) can change the queries underneath them
 * without silently changing results. We mock the Supabase client module so the
 * suite is hermetic — no live database.
 *
 * The mock implements just enough of the PostgREST query-builder surface that
 * db.ts uses: a chainable builder that records its operations and resolves to a
 * configurable { data, error } when awaited (or after .single()).
 */

interface BuilderOps {
  table: string;
  method: "select" | "insert" | "delete" | "update";
  select?: string;
  selectOpts?: unknown;
  payload?: unknown;
  single: boolean;
  filters: Array<[string, ...unknown[]]>;
  /** Raw filter strings passed to .or() — used to assert SQL-side search narrowing. */
  orClauses: string[];
}

type Handler = (ops: BuilderOps) => { data?: unknown; error: unknown; count?: number };

const state = vi.hoisted(() => {
  return {
    // Per-test handlers. Given the recorded ops, return { data, error }.
    publicHandler: (() => ({ data: [], error: null })) as Handler,
    serverHandler: (() => ({ data: null, error: null })) as Handler,
    user: null as { id: string } | null,
    publicCalls: [] as BuilderOps[],
    serverCalls: [] as BuilderOps[],
    // admin_bump_upvotes RPC result: null = not an admin (normal toggle path).
    rpcHandler: (() => ({ data: null, error: null })) as (
      fn: string,
      args: unknown
    ) => { data: unknown; error: unknown },
    // U2 — tracks calls to next/cache functions for tag-scheme verification.
    cacheTagCalls: [] as string[][],
    cacheLifeCalls: [] as string[],
    revalidateTagCalls: [] as Array<string[]>,
  };
});

function makeBuilder(table: string, sink: BuilderOps[], handler: Handler) {
  const ops: BuilderOps = { table, method: "select", filters: [], single: false, orClauses: [] };
  let recorded = false;
  const record = () => {
    if (!recorded) {
      sink.push(ops);
      recorded = true;
    }
  };

  const builder: Record<string, unknown> = {
    select(cols?: string, opts?: unknown) {
      ops.select = cols;
      ops.selectOpts = opts;
      return builder;
    },
    limit(n: number) {
      ops.filters.push(["limit", n]);
      return builder;
    },
    insert(payload: unknown) {
      ops.method = "insert";
      ops.payload = payload;
      return builder;
    },
    update(payload: unknown) {
      ops.method = "update";
      ops.payload = payload;
      return builder;
    },
    delete() {
      ops.method = "delete";
      return builder;
    },
    eq(col: string, val: unknown) {
      ops.filters.push(["eq", col, val]);
      return builder;
    },
    neq(col: string, val: unknown) {
      ops.filters.push(["neq", col, val]);
      return builder;
    },
    gt(col: string, val: unknown) {
      ops.filters.push(["gt", col, val]);
      return builder;
    },
    in(col: string, vals: unknown[]) {
      ops.filters.push(["in", col, vals]);
      return builder;
    },
    not(col: string, op: string, val: unknown) {
      ops.filters.push(["not", col, op, val]);
      return builder;
    },
    order(col: string, opt: unknown) {
      ops.filters.push(["order", col, opt]);
      return builder;
    },
    or(filter: string) {
      ops.orClauses.push(filter);
      return builder;
    },
    single() {
      ops.single = true;
      record();
      return Promise.resolve(handler(ops));
    },
    then(onF: (v: unknown) => unknown, onR?: (e: unknown) => unknown) {
      record();
      return Promise.resolve(handler(ops)).then(onF, onR);
    },
  };
  return builder;
}

// Mock next/cache so the "use cache" directive and cacheTag/cacheLife/revalidateTag
// calls in db.ts are captured without requiring a real Next.js runtime. In Vitest,
// the "use cache" string directive has no effect (it's just a no-op expression), so
// functions execute normally — we can only verify the tag *calls*, not actual cache
// hit/miss behavior, which requires the real Next.js runtime.
vi.mock("next/cache", () => ({
  cacheTag: (...tags: string[]) => { state.cacheTagCalls.push(tags); },
  cacheLife: (profile: string) => { state.cacheLifeCalls.push(profile); },
  revalidateTag: (...args: string[]) => { state.revalidateTagCalls.push(args); },
}));

vi.mock("@/lib/supabase-server", () => {
  return {
    supabasePublic: {
      from: (table: string) => makeBuilder(table, state.publicCalls, state.publicHandler),
    },
    createSupabaseServerClient: async () => ({
      auth: { getUser: async () => ({ data: { user: state.user } }) },
      from: (table: string) => makeBuilder(table, state.serverCalls, state.serverHandler),
      rpc: async (fn: string, args: unknown) => state.rpcHandler(fn, args),
    }),
    getAuthUser: vi.fn(),
  };
});

import * as db from "@/lib/db";
import { sanitizeSearchTerm } from "@/lib/db";
import { skillCategoryLabel, SKILL_CATEGORY_SLUGS } from "@/lib/skillCategories";

const skillRow = {
  id: "s1",
  title_da: "Titel DA",
  title_en: "Title EN",
  category: "agent-methodology",
  vibe_coder: "alice",
  vibe_coder_title_da: "Bidragyder",
  vibe_coder_title_en: "Contributor",
  rating: "4.5",
  reviews_count: 3,
  description_da: "Beskrivelse",
  description_en: "Description",
  tags: ["ai", "prompt"],
  github_url: null,
};

beforeEach(() => {
  state.publicHandler = () => ({ data: [], error: null });
  state.serverHandler = () => ({ data: null, error: null });
  state.user = null;
  state.publicCalls = [];
  state.serverCalls = [];
  state.rpcHandler = () => ({ data: null, error: null });
  state.cacheTagCalls = [];
  state.cacheLifeCalls = [];
  state.revalidateTagCalls = [];
});

describe("mappers (language + null coalescing)", () => {
  it("selects _en columns when lang is 'en'", async () => {
    state.publicHandler = () => ({ data: [skillRow], error: null });
    const [skill] = await db.getSkills(undefined, undefined, "en");
    expect(skill.title).toBe("Title EN");
    expect(skill.vibeCoderTitle).toBe("Contributor");
    expect(skill.description).toBe("Description");
    expect(skill.rating).toBe(4.5); // Number() coercion of "4.5"
  });

  it("selects _da columns by default", async () => {
    state.publicHandler = () => ({ data: [skillRow], error: null });
    const [skill] = await db.getSkills();
    expect(skill.title).toBe("Titel DA");
  });

  it("coalesces null array columns to []", async () => {
    state.publicHandler = () => ({ data: [{ ...skillRow, tags: null }], error: null });
    const [skill] = await db.getSkills();
    expect(skill.tags).toEqual([]);
    expect(skill.githubUrl).toBeUndefined();
  });

  it("returns [] when the query errors", async () => {
    state.publicHandler = () => ({ data: null, error: { message: "boom" } });
    expect(await db.getSkills()).toEqual([]);
  });

  it("resolves categoryLabel from the category slug, localized", async () => {
    state.publicHandler = () => ({ data: [{ ...skillRow, category: "agent-methodology" }], error: null });
    const [da] = await db.getSkills();
    expect(da.category).toBe("agent-methodology"); // canonical slug preserved
    expect(da.categoryLabel).toBe(skillCategoryLabel("agent-methodology", "da"));
    const [en] = await db.getSkills(undefined, undefined, "en");
    expect(en.categoryLabel).toBe(skillCategoryLabel("agent-methodology", "en"));
  });

  it("falls back to the raw value for an unknown/legacy category", async () => {
    state.publicHandler = () => ({ data: [{ ...skillRow, category: "Legacy" }], error: null });
    const [skill] = await db.getSkills();
    expect(skill.categoryLabel).toBe("Legacy");
  });

  it("falls back to description_en when description_da is null and lang is 'da'", async () => {
    state.publicHandler = () => ({ data: [{ ...skillRow, description_da: null }], error: null });
    const [skill] = await db.getSkills();
    expect(skill.description).toBe("Description");
  });

  it("prefers description_da when it is present", async () => {
    state.publicHandler = () => ({ data: [skillRow], error: null });
    const [skill] = await db.getSkills();
    expect(skill.description).toBe("Beskrivelse");
  });

  it("does not let the Danish fallback leak into the English path", async () => {
    state.publicHandler = () => ({ data: [{ ...skillRow, description_da: null }], error: null });
    const [skill] = await db.getSkills(undefined, undefined, "en");
    expect(skill.description).toBe("Description");
  });

  it("falls back for projects and agents too", async () => {
    state.publicHandler = () => ({
      data: [{
        id: "p1", title_da: "P", title_en: "P", author: "a",
        description_da: null, description_en: "English project copy",
        tools: null, prompts: null, upvotes: 1,
        demo_url: null, github_url: null, image_url: null, created_at: "2026-01-01T00:00:00Z",
      }],
      error: null,
    });
    const [project] = await db.getProjects();
    expect(project.description).toBe("English project copy");

    state.publicHandler = () => ({
      data: [{
        id: "a1", name: "Tool", developer: "dev", category: "CLI",
        description_da: null, description_en: "English agent copy",
        install_command: "npx tool", system_prompt_da: "", system_prompt_en: "",
        upvotes: 1, tags: null,
      }],
      error: null,
    });
    const [agent] = await db.getCli();
    expect(agent.description).toBe("English agent copy");
  });

  it("search matches an untranslated row on its English description without throwing", async () => {
    state.publicHandler = () => ({
      data: [
        { ...skillRow, id: "a", description_da: null, description_en: "Serverless Postgres" },
        { ...skillRow, id: "b", description_da: null, description_en: "Unrelated" },
      ],
      error: null,
    });
    const results = await db.getSkills("postgres");
    expect(results.map((s) => s.id)).toEqual(["a"]);
  });

  it("maps source attribution when present", async () => {
    state.publicHandler = () => ({ data: [{ ...skillRow, source: "https://github.com/x/y" }], error: null });
    const [skill] = await db.getSkills();
    expect(skill.source).toBe("https://github.com/x/y");
  });
});

/**
 * The Hot board reads the current week's ranking from `skill_hot_rankings` and
 * orders the skills by its positions. It replaced two frozen launch-snapshot
 * columns (hot_rank / trending_rank), so the tests that mattered changed shape:
 * the interesting behavior is no longer "which column does it order by" but
 * "when does the board refuse to render at all".
 */
describe("Hot board (weekly external ranking)", () => {
  const freshRanking = (rows: Array<{ skill_id: string; position: number }>) => {
    const published_at = new Date().toISOString();
    return rows.map((r) => ({ ...r, published_at }));
  };

  /** Route skill_hot_rankings and skills reads to two separate fixtures. */
  const withRanking = (
    ranking: { data?: unknown; error: unknown },
    skills: { data?: unknown; error: unknown }
  ) => {
    state.publicHandler = (ops) =>
      ops.table === "skill_hot_rankings" ? ranking : skills;
  };

  it("restricts the catalog to the ranked ids and orders by ranking position", async () => {
    withRanking(
      { data: freshRanking([{ skill_id: "b", position: 1 }, { skill_id: "a", position: 2 }]), error: null },
      // Deliberately returned in the opposite order to the ranking.
      { data: [{ ...skillRow, id: "a" }, { ...skillRow, id: "b" }], error: null }
    );
    const results = await db.getSkills(undefined, undefined, "da", "hot");
    const call = state.publicCalls.find((c) => c.table === "skills")!;
    expect(call.filters).toContainEqual(["in", "id", ["b", "a"]]);
    expect(results.map((s) => s.id)).toEqual(["b", "a"]);
  });

  it("ranks internally by upvotes first, using weekly ranking position as tiebreaker", async () => {
    withRanking(
      {
        data: freshRanking([
          { skill_id: "pos1", position: 1 },
          { skill_id: "pos2", position: 2 },
          { skill_id: "pos3", position: 3 },
        ]),
        error: null,
      },
      {
        data: [
          { ...skillRow, id: "pos1", upvotes: 1 },
          { ...skillRow, id: "pos2", upvotes: 4 }, // higher upvotes -> should rank top
          { ...skillRow, id: "pos3", upvotes: 1 },
        ],
        error: null,
      }
    );
    const results = await db.getSkills(undefined, undefined, "da", "hot");
    expect(results.map((s) => s.id)).toEqual(["pos2", "pos1", "pos3"]);
  });

  it("returns an empty board when there is no ranking at all", async () => {
    withRanking({ data: [], error: null }, { data: [skillRow], error: null });
    const results = await db.getSkills(undefined, undefined, "da", "hot");
    expect(results).toEqual([]);
    // It must not fall back to the whole catalog.
    expect(state.publicCalls.some((c) => c.table === "skills")).toBe(false);
  });

  it("returns an empty board when the rankings table does not exist yet", async () => {
    // This read path deploys BEFORE the migration that creates the table.
    withRanking(
      { data: null, error: { code: "42P01", message: "relation does not exist" } },
      { data: [skillRow], error: null }
    );
    expect(await db.getSkills(undefined, undefined, "da", "hot")).toEqual([]);
  });

  it("returns an empty board when the newest ranking is older than the staleness horizon", async () => {
    const stale = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    withRanking(
      { data: [{ skill_id: "a", position: 1, published_at: stale }], error: null },
      { data: [{ ...skillRow, id: "a" }], error: null }
    );
    expect(await db.getSkills(undefined, undefined, "da", "hot")).toEqual([]);
  });

  it("keeps a ranking that is just inside the staleness horizon", async () => {
    const almost = new Date(Date.now() - 13 * 24 * 60 * 60 * 1000).toISOString();
    withRanking(
      { data: [{ skill_id: "a", position: 1, published_at: almost }], error: null },
      { data: [{ ...skillRow, id: "a" }], error: null }
    );
    const results = await db.getSkills(undefined, undefined, "da", "hot");
    expect(results.map((s) => s.id)).toEqual(["a"]);
  });

  it("ignores rows from older weeks when a newer ranking exists", async () => {
    const now = new Date().toISOString();
    const lastWeek = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    withRanking(
      {
        data: [
          { skill_id: "new", position: 1, published_at: now },
          { skill_id: "old", position: 1, published_at: lastWeek },
        ],
        error: null,
      },
      { data: [{ ...skillRow, id: "new" }], error: null }
    );
    const results = await db.getSkills(undefined, undefined, "da", "hot");
    const call = state.publicCalls.find((c) => c.table === "skills")!;
    expect(call.filters).toContainEqual(["in", "id", ["new"]]);
    expect(results.map((s) => s.id)).toEqual(["new"]);
  });

  it("renders the remainder when the ranking names a skill that is no longer visible", async () => {
    // 'gone' was deleted or moved back to review_state='pending', so visibleOnly
    // never returns it. The board should not show a gap or a null row.
    withRanking(
      { data: freshRanking([{ skill_id: "gone", position: 1 }, { skill_id: "here", position: 2 }]), error: null },
      { data: [{ ...skillRow, id: "here" }], error: null }
    );
    const results = await db.getSkills(undefined, undefined, "da", "hot");
    expect(results.map((s) => s.id)).toEqual(["here"]);
  });

  it("combines with a category filter", async () => {
    withRanking(
      { data: freshRanking([{ skill_id: "a", position: 1 }]), error: null },
      { data: [{ ...skillRow, id: "a" }], error: null }
    );
    await db.getSkills(undefined, "fullstack-devops", "da", "hot");
    const call = state.publicCalls.find((c) => c.table === "skills")!;
    expect(call.filters).toContainEqual(["eq", "category", "fullstack-devops"]);
    expect(call.filters).toContainEqual(["in", "id", ["a"]]);
  });
});

describe("other skill views", () => {
  it("view=danish filters to is_danish=true, sorts by upvotes", async () => {
    state.publicHandler = () => ({ data: [skillRow], error: null });
    await db.getSkills(undefined, undefined, "da", "danish");
    const call = state.publicCalls.find((c) => c.table === "skills")!;
    expect(call.filters).toContainEqual(["eq", "is_danish", true]);
    const orders = call.filters.filter((f) => f[0] === "order");
    expect(orders).toEqual([
      ["order", "upvotes", { ascending: false }],
    ]);
  });

  it("no view ranks the full catalog by upvotes (no snapshot-rank filters)", async () => {
    state.publicHandler = () => ({ data: [skillRow], error: null });
    await db.getSkills();
    const call = state.publicCalls.find((c) => c.table === "skills")!;
    expect(call.filters.some((f) => f[0] === "not")).toBe(false);
    expect(call.filters.filter((f) => f[0] === "order")).toEqual([
      ["order", "upvotes", { ascending: false }],
    ]);
  });

  it("search post-filters in JS on top of the view query (search + view combined)", async () => {
    const rows = [
      { ...skillRow, id: "a", title_da: "React patterns", title_en: "React patterns" },
      { ...skillRow, id: "b", title_da: "Andet", title_en: "Other", description_da: "x", description_en: "x", tags: [] },
    ];
    state.publicHandler = (ops) =>
      ops.table === "skill_hot_rankings"
        ? {
            data: [
              { skill_id: "a", position: 1, published_at: new Date().toISOString() },
              { skill_id: "b", position: 2, published_at: new Date().toISOString() },
            ],
            error: null,
          }
        : { data: rows, error: null };
    const results = await db.getSkills("react", undefined, "da", "hot");
    const call = state.publicCalls.find((c) => c.table === "skills")!;
    expect(call.filters).toContainEqual(["in", "id", ["a", "b"]]); // view at query time
    expect(results.map((r) => r.id)).toEqual(["a"]); // search in JS after
  });
});

describe("parseSkillView", () => {
  it("accepts danish and hot, rejects everything else", () => {
    expect(db.parseSkillView("danish")).toBe("danish");
    expect(db.parseSkillView("hot")).toBe("hot");
    expect(db.parseSkillView("popular")).toBeUndefined();
    expect(db.parseSkillView(undefined)).toBeUndefined();
    expect(db.parseSkillView(["hot"])).toBeUndefined();
  });

  it("resolves the deprecated 'trending' alias to 'hot' so agent callers keep working", () => {
    // PRODUCT.md commits to stable taxonomies for the agent audience: the MCP
    // tool and /api/skills still advertise and accept `trending`.
    expect(db.parseSkillView("trending")).toBe("hot");
  });
});

describe("skill category taxonomy labels", () => {
  it("every SKILL_CATEGORY_SLUG resolves to non-empty da and en labels", () => {
    for (const slug of SKILL_CATEGORY_SLUGS) {
      expect(skillCategoryLabel(slug, "da")).toBeTruthy();
      expect(skillCategoryLabel(slug, "en")).toBeTruthy();
    }
  });

  it("localizes slugs whose da/en labels diverge", () => {
    expect(skillCategoryLabel("growth-content", "da")).toBe("Vækst & Indhold");
    expect(skillCategoryLabel("growth-content", "en")).toBe("Growth & Content");
    expect(skillCategoryLabel("agent-methodology", "da")).toBe("Agent-metodik");
    expect(skillCategoryLabel("agent-methodology", "en")).toBe("Agent Methodology");
  });
});

describe("category guards and search filters", () => {
  it("getSkills applies eq('category') for a concrete category", async () => {
    state.publicHandler = () => ({ data: [skillRow], error: null });
    await db.getSkills(undefined, "agent-methodology");
    const call = state.publicCalls.find((c) => c.table === "skills")!;
    expect(call.filters).toContainEqual(["eq", "category", "agent-methodology"]);
  });

  it("getSkills does NOT filter category for 'All'", async () => {
    state.publicHandler = () => ({ data: [skillRow], error: null });
    await db.getSkills(undefined, "All");
    const call = state.publicCalls.find((c) => c.table === "skills")!;
    expect(call.filters.some((f) => f[0] === "eq" && f[1] === "category")).toBe(false);
  });

  it("getAgents excludes both Host and MCP Server when no category is given", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    await db.getAgents();
    const call = state.publicCalls.find((c) => c.table === "agents")!;
    expect(call.filters).toContainEqual(["neq", "category", "Host"]);
    expect(call.filters).toContainEqual(["neq", "category", "MCP Server"]);
  });

  it("getAgents includes MCP Server when explicitly requested but still excludes Host", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    await db.getAgents(undefined, "MCP Server");
    const call = state.publicCalls.find((c) => c.table === "agents")!;
    expect(call.filters).toContainEqual(["eq", "category", "MCP Server"]);
    // Hosts are never catalog items, so the Host guard is always applied...
    expect(call.filters).toContainEqual(["neq", "category", "Host"]);
    // ...but MCP Server is NOT excluded when explicitly requested.
    expect(call.filters.some((f) => f[0] === "neq" && f[2] === "MCP Server")).toBe(false);
  });

  it("mapAgent defaults the danish flags to false for pre-migration rows", async () => {
    state.publicHandler = () => ({
      data: [
        {
          id: "a1", name: "Tool", developer: "dev", category: "CLI",
          description_da: "d", description_en: "d", install_command: "npx tool",
          system_prompt_da: "p", system_prompt_en: "p", upvotes: 0, tags: [],
        },
        {
          id: "a2", name: "Dansk Tool", developer: "dev", category: "CLI",
          description_da: "d", description_en: "d", install_command: "npx tool",
          system_prompt_da: "p", system_prompt_en: "p", upvotes: 0, tags: [],
          is_danish: true, denmark_specific: true,
          source_url: "https://github.com/dev/tool",
        },
      ],
      error: null,
    });
    const [plain, danish] = await db.getAgents();
    expect(plain.isDanish).toBe(false);
    expect(plain.denmarkSpecific).toBe(false);
    expect(plain.sourceUrl).toBeUndefined();
    expect(danish.isDanish).toBe(true);
    expect(danish.denmarkSpecific).toBe(true);
    expect(danish.sourceUrl).toBe("https://github.com/dev/tool");
  });

  it("getAgents always excludes Host even when Host is explicitly requested (yields nothing)", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    await db.getAgents(undefined, "Host");
    const call = state.publicCalls.find((c) => c.table === "agents")!;
    expect(call.filters).toContainEqual(["eq", "category", "Host"]);
    expect(call.filters).toContainEqual(["neq", "category", "Host"]);
  });

  it("getCli filters to the CLI category and excludes Host", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    await db.getCli();
    const call = state.publicCalls.find((c) => c.table === "agents")!;
    expect(call.filters).toContainEqual(["eq", "category", "CLI"]);
    expect(call.filters).toContainEqual(["neq", "category", "Host"]);
  });

  it("getAgentById fetches a Host row directly — the data is retained, not destroyed", async () => {
    state.publicHandler = () => ({
      data: {
        id: "h1", name: "Claude Code", developer: "Anthropic", category: "Host",
        description_da: "d", description_en: "d", install_command: "x",
        system_prompt_da: "s", system_prompt_en: "s", upvotes: 9, tags: [],
      },
      error: null,
    });
    const host = await db.getAgentById("h1");
    expect(host?.category).toBe("Host"); // retained and fetchable; route layer gates display
  });

  it("getSkills search filters by title/description/tags case-insensitively", async () => {
    const rows = [
      { ...skillRow, id: "a", title_da: "Automation flow", title_en: "Automation flow" },
      { ...skillRow, id: "b", title_da: "Andet", title_en: "Other", description_da: "x", description_en: "x", tags: [] },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    const results = await db.getSkills("AUTOMATION");
    expect(results.map((r) => r.id)).toEqual(["a"]);
  });
});

describe("upvoteProject — U8 toggle_upvote RPC single round-trip", () => {
  it("returns 0 and does not call toggle_upvote RPC when unauthenticated", async () => {
    state.user = null;
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    state.rpcHandler = (fn, args) => { rpcCalls.push({ fn, args }); return { data: null, error: null }; };
    const result = await db.upvoteProject("p1");
    expect(result).toBe(0);
    expect(rpcCalls.some(c => c.fn === "toggle_upvote")).toBe(false);
  });

  it("calls toggle_upvote RPC with kind='vibe' and target_id on first upvote", async () => {
    state.user = { id: "u1" };
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    state.rpcHandler = (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === "admin_bump_upvotes") return { data: null, error: null }; // not admin
      return { data: 5, error: null }; // toggle_upvote returns new count
    };
    const result = await db.upvoteProject("p1");
    const toggleCall = rpcCalls.find(c => c.fn === "toggle_upvote");
    expect(toggleCall).toBeDefined();
    expect(toggleCall!.args).toEqual({ kind: "vibe", target_id: "p1" });
    expect(result).toBe(5);
  });

  it("uses the RPC count directly — no secondary SELECT on the parent table", async () => {
    state.user = { id: "u1" };
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: 7, error: null };
    };
    await db.upvoteProject("p1");
    // No SELECT on 'vibes' for upvotes — count came from RPC.
    const vibesSelect = state.publicCalls.find(c => c.table === "vibes" && c.select === "upvotes");
    expect(vibesSelect).toBeUndefined();
  });

  it("toggle-off (second vote) calls the RPC once and returns the decremented count — no client arithmetic", async () => {
    state.user = { id: "u1" };
    // The RPC handles toggle internally; it returns the authoritative post-delete count.
    let toggleCallCount = 0;
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      toggleCallCount++;
      return { data: 0, error: null }; // authoritative decremented count from RPC
    };
    const result = await db.upvoteProject("p1");
    expect(toggleCallCount).toBe(1); // single round-trip, not 2 or 3
    expect(result).toBe(0); // authoritative count — not client-computed "pre-delete value minus one"
  });

  it("returns null when toggle_upvote RPC returns null (entity not found)", async () => {
    state.user = { id: "u1" };
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: null, error: null }; // entity not found → null
    };
    const result = await db.upvoteProject("p1");
    expect(result).toBeNull();
  });

  it("returns 'rpc_error' and does not call revalidateTag when toggle_upvote RPC transport fails", async () => {
    state.user = { id: "u1" };
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: null, error: { message: "RPC failed", code: "500" } };
    };
    const result = await db.upvoteProject("p1");
    expect(result).toBe('rpc_error');
    // No cache invalidation should occur when the RPC failed — avoids
    // triggering a re-fetch on an incomplete/inconsistent state.
    expect(state.revalidateTagCalls.length).toBe(0);
  });

  it("returns null (not 'rpc_error') when toggle_upvote RPC succeeds but returns null — entity not found", async () => {
    state.user = { id: "u1" };
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: null, error: null }; // no rpcError, data is null → not found
    };
    const result = await db.upvoteProject("p1");
    expect(result).toBeNull(); // null = entity not found, NOT a transport error
  });

  it("admins bypass toggle_upvote: admin_bump_upvotes result is returned directly", async () => {
    state.user = { id: "admin" };
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    state.rpcHandler = (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === "admin_bump_upvotes") return { data: 42, error: null };
      return { data: 0, error: null };
    };
    const result = await db.upvoteProject("p1");
    expect(result).toBe(42);
    // admin_bump_upvotes was called; toggle_upvote was NOT called.
    expect(rpcCalls.some(c => c.fn === "admin_bump_upvotes")).toBe(true);
    expect(rpcCalls.some(c => c.fn === "toggle_upvote")).toBe(false);
  });
});

describe("upvoteThread / upvoteSkill / upvoteAgent / upvoteReply — U8 toggle_upvote RPC", () => {
  // Helper to build an rpcHandler that returns null for admin_bump_upvotes
  // (not admin) and the given count for toggle_upvote.
  function makeToggleHandler(count: number) {
    return (fn: string) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: count, error: null };
    };
  }

  it("upvoteThread calls toggle_upvote RPC with kind='thread' and returns the authoritative count", async () => {
    state.user = { id: "u1" };
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    state.rpcHandler = (fn, args) => { rpcCalls.push({ fn, args }); return makeToggleHandler(4)(fn); };
    const result = await db.upvoteThread("t1");
    const toggleCall = rpcCalls.find(c => c.fn === "toggle_upvote");
    expect(toggleCall).toBeDefined();
    expect(toggleCall!.args).toEqual({ kind: "thread", target_id: "t1" });
    expect(result).toBe(4);
    // No secondary SELECT on forum_threads for upvotes.
    expect(state.publicCalls.some(c => c.table === "forum_threads" && c.select === "upvotes")).toBe(false);
  });

  it("upvoteThread returns 0 and does not call toggle_upvote when unauthenticated", async () => {
    state.user = null;
    const rpcCalls: Array<string> = [];
    state.rpcHandler = (fn) => { rpcCalls.push(fn); return { data: null, error: null }; };
    expect(await db.upvoteThread("t1")).toBe(0);
    expect(rpcCalls.includes("toggle_upvote")).toBe(false);
  });

  it("upvoteSkill calls toggle_upvote RPC with kind='skill' and returns the authoritative count", async () => {
    state.user = { id: "u1" };
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    state.rpcHandler = (fn, args) => { rpcCalls.push({ fn, args }); return makeToggleHandler(3)(fn); };
    const result = await db.upvoteSkill("s1");
    const toggleCall = rpcCalls.find(c => c.fn === "toggle_upvote");
    expect(toggleCall).toBeDefined();
    expect(toggleCall!.args).toEqual({ kind: "skill", target_id: "s1" });
    expect(result).toBe(3);
  });

  it("upvoteSkill routes admins through admin_bump_upvotes with kind 'skill'", async () => {
    state.user = { id: "admin" };
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    state.rpcHandler = (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === "admin_bump_upvotes") return { data: 9, error: null };
      return { data: 0, error: null };
    };
    const result = await db.upvoteSkill("s1");
    expect(result).toBe(9);
    expect(rpcCalls.some(c => c.fn === "admin_bump_upvotes" && (c.args as Record<string, string>).kind === "skill")).toBe(true);
    expect(rpcCalls.some(c => c.fn === "toggle_upvote")).toBe(false);
  });

  it("upvoteAgent calls toggle_upvote RPC with kind='agent' and returns the authoritative count", async () => {
    state.user = { id: "u1" };
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    state.rpcHandler = (fn, args) => { rpcCalls.push({ fn, args }); return makeToggleHandler(7)(fn); };
    const result = await db.upvoteAgent("a1");
    const toggleCall = rpcCalls.find(c => c.fn === "toggle_upvote");
    expect(toggleCall).toBeDefined();
    expect(toggleCall!.args).toEqual({ kind: "agent", target_id: "a1" });
    expect(result).toBe(7);
    // No secondary SELECT on agents table for upvotes.
    expect(state.publicCalls.some(c => c.table === "agents" && c.select === "upvotes")).toBe(false);
  });

  it("upvoteAgent returns null when toggle_upvote RPC returns null (entity not found)", async () => {
    state.user = { id: "u1" };
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: null, error: null };
    };
    expect(await db.upvoteAgent("a1")).toBeNull();
  });

  it("upvoteReply calls toggle_upvote RPC with kind='reply' and returns the count from RPC (not from a re-select)", async () => {
    state.user = { id: "u1" };
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    state.rpcHandler = (fn, args) => { rpcCalls.push({ fn, args }); return makeToggleHandler(2)(fn); };
    // publicHandler returns thread_id for the secondary SELECT (needed for cache tag)
    state.publicHandler = () => ({ data: { thread_id: "t99" }, error: null });
    const result = await db.upvoteReply("r1");
    const toggleCall = rpcCalls.find(c => c.fn === "toggle_upvote");
    expect(toggleCall).toBeDefined();
    expect(toggleCall!.args).toEqual({ kind: "reply", target_id: "r1" });
    expect(result).toBe(2);
    // The secondary SELECT is for thread_id only — NOT for upvotes.
    const replySelect = state.publicCalls.find(c => c.table === "forum_replies");
    // If a SELECT was made, it must not have been asking for upvotes count (that came from RPC).
    if (replySelect) {
      expect(replySelect.select).not.toBe("upvotes");
    }
  });

  it("upvoteReply returns 0 and does not call toggle_upvote when unauthenticated", async () => {
    state.user = null;
    const rpcCalls: Array<string> = [];
    state.rpcHandler = (fn) => { rpcCalls.push(fn); return { data: null, error: null }; };
    expect(await db.upvoteReply("r1")).toBe(0);
    expect(rpcCalls.includes("toggle_upvote")).toBe(false);
  });

  it("admin upvoteReply without threadId still invalidates thread-{id} (hoisted lookup covers admin branch)", async () => {
    // Regression guard for the hoist fix: previously the admin branch used a
    // bare `if (threadId)` guard, so it would skip the specific-thread cache
    // invalidation when threadId was omitted. After hoisting the lookup above
    // both branches, resolvedThreadId is always set (from the lookup when the
    // caller doesn't supply threadId), so the admin path invalidates both tags.
    state.user = { id: "admin" };
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: 10, error: null };
      return { data: 0, error: null };
    };
    // Simulate the DB lookup returning the parent thread id.
    state.publicHandler = () => ({ data: { thread_id: "t42" }, error: null });
    const result = await db.upvoteReply("r1"); // no threadId argument
    expect(result).toBe(10);
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain("threads-list");
    expect(tags).toContain("thread-t42"); // must appear even though threadId was not passed
  });

  it("failed toggle_upvote RPC returns 'rpc_error' (not null) without calling revalidateTag (no partial state)", async () => {
    state.user = { id: "u1" };
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: null, error: { message: "DB error", code: "500" } };
    };
    const result = await db.upvoteAgent("a1");
    expect(result).toBe('rpc_error');
    // revalidateTag must NOT fire when the RPC failed — no partial/inconsistent state.
    expect(state.revalidateTagCalls.length).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // RPC transport error vs entity-not-found distinction (all five upvote paths)
  // ---------------------------------------------------------------------------
  // Each upvote function must distinguish:
  //   rpcError set → 'rpc_error' sentinel (transport failure, retryable, → 503)
  //   rpcData null, no rpcError → null (entity not found per RPC contract, → 404)
  // ---------------------------------------------------------------------------
  it("upvoteSkill returns 'rpc_error' on transport failure, null on entity not found", async () => {
    state.user = { id: "u1" };
    // Transport failure
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: null, error: { message: "network error" } };
    };
    expect(await db.upvoteSkill("s1")).toBe('rpc_error');
    // Entity not found
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: null, error: null };
    };
    expect(await db.upvoteSkill("s1")).toBeNull();
  });

  it("upvoteThread returns 'rpc_error' on transport failure, null on entity not found", async () => {
    state.user = { id: "u1" };
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: null, error: { message: "network error" } };
    };
    expect(await db.upvoteThread("t1")).toBe('rpc_error');
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: null, error: null };
    };
    expect(await db.upvoteThread("t1")).toBeNull();
  });

  it("upvoteReply returns 'rpc_error' on transport failure, null on entity not found", async () => {
    state.user = { id: "u1" };
    state.publicHandler = () => ({ data: { thread_id: "t1" }, error: null });
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: null, error: { message: "network error" } };
    };
    expect(await db.upvoteReply("r1", "t1")).toBe('rpc_error');
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: null, error: null };
    };
    expect(await db.upvoteReply("r1", "t1")).toBeNull();
  });

  it("'rpc_error' paths do not call revalidateTag (no partial-state invalidation on 5xx)", async () => {
    state.user = { id: "u1" };
    const transportError = { message: "ECONNRESET" };
    state.rpcHandler = (fn) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null };
      return { data: null, error: transportError };
    };
    await db.upvoteSkill("s1");
    await db.upvoteProject("p1");
    await db.upvoteThread("t1");
    await db.upvoteAgent("a1");
    state.publicHandler = () => ({ data: { thread_id: "t1" }, error: null });
    await db.upvoteReply("r1", "t1");
    // None of the five transport-error paths should have called revalidateTag.
    expect(state.revalidateTagCalls.length).toBe(0);
  });

  it("admin multi-upvote path (adminBumpUpvotes) is unaffected by U8 — still returns count directly", async () => {
    // Verify admin_bump_upvotes RPC is still called (not replaced by toggle_upvote)
    // for admin users across all entity types. U8 only changes the non-admin path.
    state.user = { id: "admin" };
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    state.rpcHandler = (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === "admin_bump_upvotes") return { data: 99, error: null };
      return { data: 0, error: null };
    };

    // Thread
    rpcCalls.length = 0;
    expect(await db.upvoteThread("t1")).toBe(99);
    expect(rpcCalls.some(c => c.fn === "admin_bump_upvotes" && (c.args as Record<string, string>).kind === "thread")).toBe(true);
    expect(rpcCalls.some(c => c.fn === "toggle_upvote")).toBe(false);

    // Agent
    rpcCalls.length = 0;
    expect(await db.upvoteAgent("a1")).toBe(99);
    expect(rpcCalls.some(c => c.fn === "admin_bump_upvotes" && (c.args as Record<string, string>).kind === "agent")).toBe(true);
    expect(rpcCalls.some(c => c.fn === "toggle_upvote")).toBe(false);
  });
});

describe("getThreads reply mapping", () => {
  const thread = {
    id: "t1",
    title_da: "Tråd",
    title_en: "Thread",
    author: "bob",
    category: "General",
    content_da: "Indhold",
    content_en: "Content",
    upvotes: 2,
    created_at: "2026-01-01",
  };

  it("attaches only the replies belonging to each thread", async () => {
    state.publicHandler = (ops) => {
      if (ops.table === "forum_threads") return { data: [thread], error: null };
      if (ops.table === "forum_replies")
        return {
          data: [
            { id: "r1", thread_id: "t1", author: "x", content_da: "svar", content_en: "reply", created_at: "2026-01-02" },
            { id: "r2", thread_id: "OTHER", author: "y", content_da: "nej", content_en: "no", created_at: "2026-01-03" },
          ],
          error: null,
        };
      return { data: [], error: null };
    };
    const [t] = await db.getThreads();
    expect(t.replies).toHaveLength(1);
    expect(t.replies[0].id).toBe("r1");
  });

  it("returns replies: [] for a thread with none", async () => {
    state.publicHandler = (ops) => {
      if (ops.table === "forum_threads") return { data: [thread], error: null };
      return { data: [], error: null };
    };
    const [t] = await db.getThreads();
    expect(t.replies).toEqual([]);
  });

  it("scopes the reply fetch to the returned thread ids (no full-table scan)", async () => {
    state.publicHandler = (ops) => {
      if (ops.table === "forum_threads")
        return { data: [thread, { ...thread, id: "t2" }], error: null };
      return { data: [], error: null };
    };
    await db.getThreads();
    const replyCall = state.publicCalls.find((c) => c.table === "forum_replies")!;
    expect(replyCall.filters).toContainEqual(["in", "thread_id", ["t1", "t2"]]);
  });

  it("does not query replies at all when there are no threads", async () => {
    state.publicHandler = (ops) => {
      if (ops.table === "forum_threads") return { data: [], error: null };
      return { data: [], error: null };
    };
    expect(await db.getThreads()).toEqual([]);
    expect(state.publicCalls.some((c) => c.table === "forum_replies")).toBe(false);
  });

  it("defaults to ordering threads by upvotes desc (Top)", async () => {
    state.publicHandler = (ops) =>
      ops.table === "forum_threads" ? { data: [thread], error: null } : { data: [], error: null };
    await db.getThreads();
    const call = state.publicCalls.find((c) => c.table === "forum_threads")!;
    expect(call.filters).toContainEqual(["order", "upvotes", { ascending: false }]);
  });

  it("orders threads by created_at desc when sort is 'new'", async () => {
    state.publicHandler = (ops) =>
      ops.table === "forum_threads" ? { data: [thread], error: null } : { data: [], error: null };
    await db.getThreads({ lang: "da", sort: "new" });
    const call = state.publicCalls.find((c) => c.table === "forum_threads")!;
    expect(call.filters).toContainEqual(["order", "created_at", { ascending: false }]);
  });
});

describe("getProjects sort", () => {
  it("defaults to ordering vibes by created_at desc (Newest)", async () => {
    state.publicHandler = (ops) =>
      ops.table === "vibes" ? { data: [], error: null } : { data: [], error: null };
    await db.getProjects();
    const call = state.publicCalls.find((c) => c.table === "vibes")!;
    expect(call.filters).toContainEqual(["order", "created_at", { ascending: false }]);
  });

  it("orders by upvotes desc when sort is 'top'", async () => {
    state.publicHandler = (ops) =>
      ops.table === "vibes" ? { data: [], error: null } : { data: [], error: null };
    await db.getProjects(undefined, "da", "top");
    const call = state.publicCalls.find((c) => c.table === "vibes")!;
    expect(call.filters).toContainEqual(["order", "upvotes", { ascending: false }]);
  });

  it("orders by title_da asc when sort is 'az' and lang is 'da'", async () => {
    state.publicHandler = (ops) =>
      ops.table === "vibes" ? { data: [], error: null } : { data: [], error: null };
    await db.getProjects(undefined, "da", "az");
    const call = state.publicCalls.find((c) => c.table === "vibes")!;
    expect(call.filters).toContainEqual(["order", "title_da", { ascending: true }]);
  });

  it("orders by title_en asc when sort is 'az' and lang is 'en'", async () => {
    state.publicHandler = (ops) =>
      ops.table === "vibes" ? { data: [], error: null } : { data: [], error: null };
    await db.getProjects(undefined, "en", "az");
    const call = state.publicCalls.find((c) => c.table === "vibes")!;
    expect(call.filters).toContainEqual(["order", "title_en", { ascending: true }]);
  });
});

describe("homepage-optimized reads", () => {
  it("getCounts requests head-only exact counts and excludes MCP agents", async () => {
    state.publicHandler = (ops) => {
      const counts: Record<string, number> = {
        skills: 3,
        vibes: 5,
        forum_threads: 7,
        agents: 9,
      };
      return { count: counts[ops.table] ?? 0, error: null };
    };
    const counts = await db.getCounts();
    expect(counts).toEqual({ skills: 3, vibes: 5, threads: 7, agents: 9 });

    const skillsCall = state.publicCalls.find((c) => c.table === "skills")!;
    expect(skillsCall.selectOpts).toEqual({ count: "exact", head: true });
    const agentsCall = state.publicCalls.find((c) => c.table === "agents")!;
    expect(agentsCall.filters).toContainEqual(["neq", "category", "MCP Server"]);
    expect(agentsCall.filters).toContainEqual(["neq", "category", "Host"]);
  });

  it("getTopProjects orders by upvotes desc and limits", async () => {
    state.publicHandler = () => ({
      data: [{ id: "p1", title_da: "P", title_en: "P", author: "a", description_da: "d", description_en: "d", tools: null, prompts: null, upvotes: 9, demo_url: null, github_url: null, image_url: null }],
      error: null,
    });
    const res = await db.getTopProjects(1, "da");
    expect(res).toHaveLength(1);
    const call = state.publicCalls.find((c) => c.table === "vibes")!;
    expect(call.filters).toContainEqual(["order", "upvotes", { ascending: false }]);
    expect(call.filters).toContainEqual(["limit", 1]);
  });

  it("getTopAgents excludes MCP servers and hosts and limits", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    await db.getTopAgents(1);
    const call = state.publicCalls.find((c) => c.table === "agents")!;
    expect(call.filters).toContainEqual(["neq", "category", "MCP Server"]);
    expect(call.filters).toContainEqual(["neq", "category", "Host"]);
    expect(call.filters).toContainEqual(["limit", 1]);
  });

  it("getTopSkills features danish skills ranked by upvotes, and limits", async () => {
    state.publicHandler = () => ({ data: [skillRow], error: null });
    const res = await db.getTopSkills(1, "da");
    expect(res).toHaveLength(1);
    const call = state.publicCalls.find((c) => c.table === "skills")!;
    expect(call.filters).toContainEqual(["eq", "is_danish", true]);
    expect(call.filters).toContainEqual(["order", "upvotes", { ascending: false }]);
    expect(call.filters).toContainEqual(["limit", 1]);
  });

  it("getLatestPosts orders by published_at desc and limits", async () => {
    state.publicHandler = () => ({
      data: [{ id: "b1", title_da: "T", title_en: "T", excerpt_da: "e", excerpt_en: "e", content_da: "c", content_en: "c", author: "a", read_time: "2 min", published_at: "2026-01-01", image_url: "/x.jpg", category: "Guides" }],
      error: null,
    });
    const res = await db.getLatestPosts(1, "da");
    expect(res).toHaveLength(1);
    const call = state.publicCalls.find((c) => c.table === "blog_posts")!;
    expect(call.filters).toContainEqual(["order", "published_at", { ascending: false }]);
    expect(call.filters).toContainEqual(["limit", 1]);
  });

  it("getThreads applies a limit when one is given", async () => {
    state.publicHandler = (ops) =>
      ops.table === "forum_threads"
        ? { data: [{ id: "t1", title_da: "T", title_en: "T", author: "a", category: "General", content_da: "c", content_en: "c", upvotes: 1, created_at: "2026-01-01" }], error: null }
        : { data: [], error: null };
    await db.getThreads({ lang: "da", limit: 2 });
    const call = state.publicCalls.find((c) => c.table === "forum_threads")!;
    expect(call.filters).toContainEqual(["limit", 2]);
  });
});

// ---------------------------------------------------------------------------
// U1 — SQL-push search and bounded list queries
// ---------------------------------------------------------------------------

describe("sanitizeSearchTerm (KTD3 injection resistance)", () => {
  it("strips PostgREST grammar chars: , . ( ) *", () => {
    // Input: x),category.eq.Hidden,title_da.ilike.%(
    // Strips: )  ,           .  .        ,        .  %(
    // Also strips _ (SQL LIKE wildcard), so title_da loses the underscore
    expect(sanitizeSearchTerm("x),category.eq.Hidden,title_da.ilike.%(")).toBe(
      "xcategoryeqHiddentitledailike"
    );
  });

  it("strips SQL LIKE wildcards: % _", () => {
    expect(sanitizeSearchTerm("100%_test")).toBe("100test");
  });

  it("leaves ordinary alphanumeric and hyphen characters untouched", () => {
    expect(sanitizeSearchTerm("vibe-coding")).toBe("vibe-coding");
    expect(sanitizeSearchTerm("react")).toBe("react");
    expect(sanitizeSearchTerm("Next JS")).toBe("Next JS");
  });

  it("returns empty string when the entire input is stripped", () => {
    expect(sanitizeSearchTerm(",.()")).toBe("");
  });

  it("strips backslashes to prevent PostgreSQL ILIKE escape bypass", () => {
    expect(sanitizeSearchTerm("foo\\bar")).toBe("foobar");
    expect(sanitizeSearchTerm("\\\\")).toBe("");
    expect(sanitizeSearchTerm("abc\\%_123")).toBe("abc123");
  });

  it("truncates excessively long input search terms to 100 characters to prevent DoS", () => {
    const longInput = "a".repeat(150);
    const result = sanitizeSearchTerm(longInput);
    expect(result).toHaveLength(100);
    expect(result).toBe("a".repeat(100));

    const longInputWithSpecialChars = "a".repeat(95) + ",.()\\\\" + "b".repeat(50);
    const resultWithSpecial = sanitizeSearchTerm(longInputWithSpecialChars);
    expect(resultWithSpecial).toBe("a".repeat(95));
  });
});

const agentRow = {
  id: "a1",
  name: "CoolAgent",
  developer: "dev",
  category: "CLI",
  description_da: "Dansk beskrivelse",
  description_en: "English description",
  install_command: "npx cool",
  system_prompt_da: "p",
  system_prompt_en: "p",
  upvotes: 0,
  tags: ["vibe-coding", "ai"],
};

const showcaseRow = {
  id: "p1",
  title_da: "Dansk titel",
  title_en: "English title",
  author: "alice",
  description_da: "Dansk beskrivelse",
  description_en: "English description",
  tools: ["cursor", "claude"],
  prompts: null,
  upvotes: 5,
  demo_url: "https://example.com",
  github_url: null,
  image_url: null,
  created_at: "2026-01-01",
};

describe("U1 — getSkills search (bilingual, tag substring)", () => {
  it("matches on title_da (active language irrelevant — both columns checked)", async () => {
    const rows = [
      { ...skillRow, id: "a", title_da: "Automation flow", title_en: "Something else" },
      { ...skillRow, id: "b", title_da: "Urelated", title_en: "Unrelated" },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    const results = await db.getSkills("automati");
    expect(results.map(r => r.id)).toEqual(["a"]);
  });

  it("matches on title_en even when lang is 'da'", async () => {
    const rows = [
      { ...skillRow, id: "a", title_da: "Irrelevant", title_en: "React Patterns" },
      { ...skillRow, id: "b", title_da: "Irrelevant", title_en: "Vue Patterns" },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    // lang='da' but search must still check title_en
    const results = await db.getSkills("react", undefined, "da");
    expect(results.map(r => r.id)).toEqual(["a"]);
  });

  it("matches on description_da", async () => {
    const rows = [
      { ...skillRow, id: "a", description_da: "Automation pipeline", description_en: "x" },
      { ...skillRow, id: "b", description_da: "Nothing", description_en: "x" },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    const results = await db.getSkills("pipeline");
    expect(results.map(r => r.id)).toEqual(["a"]);
  });

  it("matches on description_en even when lang is 'da'", async () => {
    const rows = [
      { ...skillRow, id: "a", description_da: "x", description_en: "Workflow automation" },
      { ...skillRow, id: "b", description_da: "x", description_en: "Nothing" },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    const results = await db.getSkills("workflow", undefined, "da");
    expect(results.map(r => r.id)).toEqual(["a"]);
  });

  it("matches via tag substring — 'code' matches tag 'no-code' (substring, not exact element)", async () => {
    // "no-code".includes("code") === true — substring match within array element.
    // This verifies we do NOT use PostgREST's .contains()/.overlaps() (exact-element
    // match only), and that pure tag-only items (no match in title/description) are found.
    const rows = [
      {
        ...skillRow,
        id: "a",
        title_da: "AI Assistent",
        title_en: "AI Assistant",
        description_da: "Hjælper dig",
        description_en: "Helps you",
        tags: ["no-code", "automation"],
      },
      {
        ...skillRow,
        id: "b",
        title_da: "Noget andet",
        title_en: "Something else",
        description_da: "x",
        description_en: "x",
        tags: ["productivity"],
      },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    const results = await db.getSkills("code");
    expect(results.map(r => r.id)).toEqual(["a"]);
  });

  it("regression: search never adds a SQL .or() clause — the tags::text cast is invalid PostgREST grammar (PGRST100 → every search silently returned [])", async () => {
    state.publicHandler = () => ({ data: [skillRow], error: null });
    await db.getSkills("react");
    const call = state.publicCalls.find(c => c.table === "skills")!;
    // Search must filter in JS. If a future change reintroduces .or()
    // narrowing, it must not contain a `::` cast (rejected by PostgREST)
    // and must still cover tags-only matches somehow.
    for (const clause of call.orClauses) {
      expect(clause).not.toContain("::");
    }
    expect(call.orClauses).toHaveLength(0);
  });

  it("search is case-insensitive", async () => {
    const rows = [{ ...skillRow, id: "a", title_da: "REACT hooks", title_en: "REACT hooks" }];
    state.publicHandler = () => ({ data: rows, error: null });
    expect((await db.getSkills("react")).map(r => r.id)).toEqual(["a"]);
    expect((await db.getSkills("REACT")).map(r => r.id)).toEqual(["a"]);
    expect((await db.getSkills("React")).map(r => r.id)).toEqual(["a"]);
  });

  it("empty search returns all rows unchanged", async () => {
    const rows = [
      { ...skillRow, id: "a" },
      { ...skillRow, id: "b" },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    const results = await db.getSkills("");
    expect(results.map(r => r.id)).toEqual(["a", "b"]);
  });

  it("undefined search returns all rows unchanged", async () => {
    const rows = [{ ...skillRow, id: "a" }, { ...skillRow, id: "b" }];
    state.publicHandler = () => ({ data: rows, error: null });
    const results = await db.getSkills(undefined);
    expect(results.map(r => r.id)).toEqual(["a", "b"]);
  });

  it("category + search narrows on both dimensions", async () => {
    const rows = [
      { ...skillRow, id: "a", category: "agent-methodology", title_da: "Agent flow", title_en: "Agent flow" },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    const results = await db.getSkills("agent", "agent-methodology");
    const call = state.publicCalls.find(c => c.table === "skills")!;
    expect(call.filters).toContainEqual(["eq", "category", "agent-methodology"]);
    expect(results.map(r => r.id)).toEqual(["a"]);
  });

  it("search term with zero matches returns []", async () => {
    const rows = [{ ...skillRow, id: "a", title_da: "Python", title_en: "Python", tags: [] }];
    state.publicHandler = () => ({ data: rows, error: null });
    expect(await db.getSkills("xyzzy-no-match-99")).toEqual([]);
  });

  it("injection string is sanitized — does not widen the result set", async () => {
    // Injection attempt: 'x),category.eq.Hidden,title_da.ilike.%('
    // After sanitizeSearchTerm this becomes 'xcategoryeqHiddentitle_dailike' —
    // a literal string unlikely to match any real skill, and definitely not
    // capable of redefining filter structure.
    const rows = [
      { ...skillRow, id: "a", title_da: "Normal skill", title_en: "Normal skill", tags: [] },
      { ...skillRow, id: "b", title_da: "Hidden skill", title_en: "Hidden skill", tags: [] },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    const results = await db.getSkills("x),category.eq.Hidden,title_da.ilike.%(");
    // Sanitized term "xcategoryeqHiddentitle_dailike" matches nothing → []
    expect(results).toEqual([]);
  });

  it("a search term whose dangerous chars are the entire input returns all rows (term stripped to empty)", async () => {
    const rows = [{ ...skillRow, id: "a" }, { ...skillRow, id: "b" }];
    state.publicHandler = () => ({ data: rows, error: null });
    // ',.*' sanitizes to '' — treated as no search
    const results = await db.getSkills(",.*");
    expect(results.map(r => r.id)).toEqual(["a", "b"]);
  });
});

describe("U1 — getProjects search (bilingual, tools substring)", () => {
  it("matches on title_da and title_en regardless of lang", async () => {
    const rows = [
      // Override description columns too so only the title columns drive the match.
      { ...showcaseRow, id: "a", title_da: "Dansk projekt", title_en: "English project", description_da: "x", description_en: "x", tools: [] },
      { ...showcaseRow, id: "b", title_da: "Noget andet", title_en: "Something else", description_da: "x", description_en: "x", tools: [] },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    // Searching 'dansk' hits title_da
    expect((await db.getProjects("dansk")).map(r => r.id)).toEqual(["a"]);
    state.publicCalls = [];
    state.publicHandler = () => ({ data: rows, error: null });
    // Searching 'english' hits title_en even with lang='da'
    expect((await db.getProjects("english", "da")).map(r => r.id)).toEqual(["a"]);
  });

  it("matches on description_da and description_en", async () => {
    const rows = [
      { ...showcaseRow, id: "a", description_da: "Workflow automation", description_en: "x" },
      { ...showcaseRow, id: "b", description_da: "x", description_en: "x" },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    expect((await db.getProjects("workflow")).map(r => r.id)).toEqual(["a"]);
  });

  it("matches via tools substring — 'curs' matches tool 'cursor'", async () => {
    const rows = [
      {
        ...showcaseRow,
        id: "a",
        title_da: "Irrelevant",
        title_en: "Irrelevant",
        description_da: "x",
        description_en: "x",
        tools: ["cursor", "claude"],
      },
      { ...showcaseRow, id: "b", tools: ["python"] },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    expect((await db.getProjects("curs")).map(r => r.id)).toEqual(["a"]);
  });

  it("regression: search never adds a SQL .or() clause (tools::text cast is invalid PostgREST grammar — see getSkills block)", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    await db.getProjects("cursor");
    const call = state.publicCalls.find(c => c.table === "vibes")!;
    expect(call.orClauses).toHaveLength(0);
  });

  it("empty search returns all rows", async () => {
    const rows = [{ ...showcaseRow, id: "a" }, { ...showcaseRow, id: "b" }];
    state.publicHandler = () => ({ data: rows, error: null });
    expect((await db.getProjects("")).map(r => r.id)).toEqual(["a", "b"]);
  });

  it("zero-match search returns []", async () => {
    const rows = [{ ...showcaseRow, id: "a" }];
    state.publicHandler = () => ({ data: rows, error: null });
    expect(await db.getProjects("xyzzy-no-match")).toEqual([]);
  });

  it("injection string does not widen results", async () => {
    const rows = [
      { ...showcaseRow, id: "a" },
      { ...showcaseRow, id: "b", title_da: "Hidden", title_en: "Hidden" },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    const results = await db.getProjects("x),upvotes.gt.0,title_da.ilike.%(");
    expect(results).toEqual([]);
  });
});

describe("U1 — getAgents search (name, bilingual description, tag substring)", () => {
  it("matches on agent name", async () => {
    const rows = [
      { ...agentRow, id: "a", name: "CoolAgent" },
      { ...agentRow, id: "b", name: "OtherTool" },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    expect((await db.getAgents("cool")).map(r => r.id)).toEqual(["a"]);
  });

  it("matches on description_da and description_en", async () => {
    const rows = [
      { ...agentRow, id: "a", description_da: "Automatisering", description_en: "Automation" },
      { ...agentRow, id: "b", description_da: "x", description_en: "x" },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    // 'da' lang: checks description_da
    expect((await db.getAgents("automati", undefined, "da")).map(r => r.id)).toEqual(["a"]);
    // 'en' lang but description_da also matched (bilingual)
    expect((await db.getAgents("automati", undefined, "en")).map(r => r.id)).toEqual(["a"]);
  });

  it("matches via tag substring — 'code' matches tag 'no-code' (pure tag-only, not exact-element)", async () => {
    // "no-code".includes("code") === true — substring within an array element.
    // The item has no "code" in name or description, so only the tag drives the match.
    const rows = [
      {
        ...agentRow,
        id: "a",
        name: "Tool",
        description_da: "x",
        description_en: "x",
        tags: ["no-code"],
      },
      { ...agentRow, id: "b", name: "Other", description_da: "x", description_en: "x", tags: [] },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    expect((await db.getAgents("code")).map(r => r.id)).toEqual(["a"]);
  });

  it("regression: search never adds a SQL .or() clause (tags::text cast is invalid PostgREST grammar — see getSkills block)", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    await db.getAgents("claude");
    const call = state.publicCalls.find(c => c.table === "agents")!;
    expect(call.orClauses).toHaveLength(0);
  });

  it("empty search returns all rows", async () => {
    const rows = [{ ...agentRow, id: "a" }, { ...agentRow, id: "b" }];
    state.publicHandler = () => ({ data: rows, error: null });
    expect((await db.getAgents("")).map(r => r.id)).toEqual(["a", "b"]);
  });

  it("zero-match search returns []", async () => {
    state.publicHandler = () => ({ data: [agentRow], error: null });
    expect(await db.getAgents("xyzzy-no-match")).toEqual([]);
  });

  it("injection string does not error and returns no widened results", async () => {
    const rows = [
      { ...agentRow, id: "a", name: "Normal" },
      { ...agentRow, id: "b", name: "Hidden", description_da: "x", description_en: "x", tags: [] },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    const results = await db.getAgents("x),category.eq.CLI,name.ilike.%(");
    expect(results).toEqual([]);
  });

  it("getCli (getAgents wrapper) passes search through correctly", async () => {
    const rows = [
      { ...agentRow, id: "a", category: "CLI", name: "ClaudeCodeTool" },
      { ...agentRow, id: "b", category: "CLI", name: "UnrelatedThing" },
    ];
    state.publicHandler = () => ({ data: rows, error: null });
    expect((await db.getCli("claudecode")).map(r => r.id)).toEqual(["a"]);
  });
});

describe("delete operations reflect RLS row visibility", () => {
  it("returns false when no row comes back (not owned / not found)", async () => {
    state.serverHandler = () => ({ data: [], error: null });
    expect(await db.deleteProject("p1")).toBe(false);
  });

  it("returns true when a row id is returned", async () => {
    state.serverHandler = () => ({ data: [{ id: "p1" }], error: null });
    expect(await db.deleteProject("p1")).toBe(true);
  });

  it("returns false on a delete error", async () => {
    state.serverHandler = () => ({ data: null, error: { message: "denied" } });
    expect(await db.deleteProject("p1")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// U2 — Cache Components caching with tagged revalidation
//
// IMPORTANT: "use cache", cacheTag, and revalidateTag are Next.js runtime APIs.
// In Vitest (no Next.js compiler), "use cache" is an inert string expression —
// the actual cache hit/miss behavior CANNOT be tested here. What we verify:
//
// 1. cacheTag is called with BOTH the broad entity-wide tag AND the
//    variant-specific tag on every read function invocation (so any mutation
//    calling revalidateTag('entity-list') invalidates ALL cached variants, not
//    just the default one — exact-string matching means every variant must carry
//    the broad tag explicitly).
//
// 2. revalidateTag is called with the correct tags and NO second argument
//    (immediate expiry, not stale-while-revalidate — KTD2 hard constraint).
//    A second argument of 'max' or any profile string would silently
//    reintroduce the stale-upvote-count bug this unit exists to prevent.
//
// 3. Mutations call revalidateTag on ALL success paths (authenticated user,
//    including the admin bypass path).
//
// 4. Functions excluded from caching in this unit (getCounts, getTopProjects,
//    getTopSkills, getTopAgents, getLatestPosts) do NOT call cacheTag.
//
// Full behavioral verification (cache invalidation actually dropping stale
// data on next read) requires a deployed Vercel preview environment with the
// real Next.js runtime — both prior stale-count bugs were invisible locally.
// ---------------------------------------------------------------------------

describe("U2 — cacheTag: broad + variant tags on every read function", () => {
  it("getSkills calls cacheTag with 'skills-list' (broad) AND variant tag", async () => {
    state.publicHandler = () => ({ data: [skillRow], error: null });
    await db.getSkills("react", "agent-methodology", "en", "hot");
    // There must be at least one cacheTag call whose first arg is the broad tag
    // AND that same call includes the variant-specific tag.
    const call = state.cacheTagCalls.find(tags => tags[0] === 'skills-list');
    expect(call, "cacheTag('skills-list', ...) must be called").toBeDefined();
    expect(call!.length).toBeGreaterThan(1);
    // Variant tag encodes category, search, lang, and view.
    const variantTag = call![1];
    expect(variantTag).toContain('agent-methodology');
    expect(variantTag).toContain('react');
    expect(variantTag).toContain('en');
    expect(variantTag).toContain('hot');
  });

  it("getSkills with no args still calls cacheTag with the broad 'skills-list' tag", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    await db.getSkills();
    const call = state.cacheTagCalls.find(tags => tags[0] === 'skills-list');
    expect(call).toBeDefined();
    // Both broad and variant tags must be present even for the default call.
    expect(call!.length).toBeGreaterThanOrEqual(2);
  });

  it("getProjects calls cacheTag with 'projects-list' (broad) AND variant tag", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    await db.getProjects("cursor", "da", "top");
    const call = state.cacheTagCalls.find(tags => tags[0] === 'projects-list');
    expect(call).toBeDefined();
    const variantTag = call![1];
    expect(variantTag).toContain('cursor');
    expect(variantTag).toContain('da');
    expect(variantTag).toContain('top');
  });

  it("getAgents calls cacheTag with 'agents-list' (broad) AND variant tag", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    await db.getAgents("claude", "CLI", "en");
    const call = state.cacheTagCalls.find(tags => tags[0] === 'agents-list');
    expect(call).toBeDefined();
    const variantTag = call![1];
    expect(variantTag).toContain('CLI');
    expect(variantTag).toContain('claude');
    expect(variantTag).toContain('en');
  });

  it("getCli calls cacheTag with 'agents-list' (broad) — same broad tag as getAgents", async () => {
    // getCli shares the 'agents-list' broad tag with getAgents so that
    // revalidateTag('agents-list') invalidates both cache entries at once.
    state.publicHandler = () => ({ data: [], error: null });
    await db.getCli("tool", "da");
    // getCli may call cacheTag once (itself) and then getAgents also calls cacheTag —
    // find the call that has 'CLI' in the variant tag.
    const cliCall = state.cacheTagCalls.find(
      tags => tags[0] === 'agents-list' && tags.some(t => t.includes('CLI'))
    );
    expect(cliCall, "getCli must call cacheTag('agents-list', '...CLI...')").toBeDefined();
  });

  it("getSkillById calls cacheTag with entity-specific tag 'skill-{id}' AND variant", async () => {
    state.publicHandler = () => ({ data: skillRow, error: null });
    await db.getSkillById("s1", "en");
    const call = state.cacheTagCalls.find(tags => tags.some(t => t === 'skill-s1'));
    expect(call, "cacheTag must include 'skill-s1'").toBeDefined();
    expect(call!.length).toBeGreaterThanOrEqual(2);
    // Variant tag must include the id and lang.
    expect(call!.join(' ')).toContain('s1');
    expect(call!.join(' ')).toContain('en');
  });

  it("getProjectById calls cacheTag with 'project-{id}' AND variant", async () => {
    state.publicHandler = () => ({ data: null, error: null });
    await db.getProjectById("p42", "da");
    const call = state.cacheTagCalls.find(tags => tags.some(t => t === 'project-p42'));
    expect(call).toBeDefined();
    expect(call!.length).toBeGreaterThanOrEqual(2);
  });

  it("getAgentById calls cacheTag with 'agent-{id}' AND variant", async () => {
    state.publicHandler = () => ({ data: null, error: null });
    await db.getAgentById("a99", "en");
    const call = state.cacheTagCalls.find(tags => tags.some(t => t === 'agent-a99'));
    expect(call).toBeDefined();
    expect(call!.length).toBeGreaterThanOrEqual(2);
  });

  it("getThreads calls cacheTag with 'threads-list' (broad) AND variant tag", async () => {
    state.publicHandler = (ops) =>
      ops.table === "forum_threads"
        ? { data: [{ id: "t1", title_da: "T", title_en: "T", author: "a", category: "General", content_da: "c", content_en: "c", upvotes: 1, created_at: "2026-01-01" }], error: null }
        : { data: [], error: null };
    await db.getThreads({ category: "General", lang: "da", limit: 5, sort: "new" });
    const call = state.cacheTagCalls.find(tags => tags[0] === 'threads-list');
    expect(call).toBeDefined();
    const variantTag = call![1];
    expect(variantTag).toContain('General');
    expect(variantTag).toContain('da');
    expect(variantTag).toContain('5');
    expect(variantTag).toContain('new');
  });

  it("getThreadById calls cacheTag with 'thread-{id}' AND variant", async () => {
    state.publicHandler = (ops) => {
      if (ops.table === "forum_threads") return {
        data: { id: "t5", title_da: "T", title_en: "T", author: "a", category: "General", content_da: "c", content_en: "c", upvotes: 1, created_at: "2026-01-01" },
        error: null
      };
      return { data: [], error: null };
    };
    await db.getThreadById("t5", "en");
    const call = state.cacheTagCalls.find(tags => tags.some(t => t === 'thread-t5'));
    expect(call).toBeDefined();
    expect(call!.length).toBeGreaterThanOrEqual(2);
    expect(call!.join(' ')).toContain('en');
  });

  it("getBlogPosts calls cacheTag with 'blog-posts' (broad) AND lang-scoped variant", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    await db.getBlogPosts("en");
    const call = state.cacheTagCalls.find(tags => tags[0] === 'blog-posts');
    expect(call).toBeDefined();
    expect(call!.length).toBeGreaterThanOrEqual(2);
    expect(call!.join(' ')).toContain('en');
  });

  it("getBlogPostById calls cacheTag with 'blog-post-{id}' AND variant", async () => {
    state.publicHandler = () => ({ data: null, error: null });
    await db.getBlogPostById("b7", "da");
    const call = state.cacheTagCalls.find(tags => tags.some(t => t === 'blog-post-b7'));
    expect(call).toBeDefined();
    expect(call!.length).toBeGreaterThanOrEqual(2);
  });

  // The most important tag-scoping test: a filtered/searched variant must carry the
  // broad entity-wide tag so revalidateTag('skills-list') invalidates it — not just
  // the default unfiltered variant. This is the test that catches the "only the
  // default variant gets invalidated" tag-scoping bug described in the plan.
  it("a filtered getSkills call (category + search) carries BOTH broad 'skills-list' AND variant-specific tag", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    await db.getSkills("agent", "productivity", "da");
    const broadTagCall = state.cacheTagCalls.find(tags => tags[0] === 'skills-list');
    expect(broadTagCall, "filtered call must carry broad 'skills-list' tag").toBeDefined();
    const variantTag = broadTagCall![1];
    // Variant must encode both the category AND the search term so it's distinct
    // from the default-view cache entry.
    expect(variantTag).toContain('productivity');
    expect(variantTag).toContain('agent');
    // The broad tag is always index 0: a single revalidateTag('skills-list') call
    // from upvoteSkill will expire THIS filtered cache entry too, not just the
    // default 'skills-list:all::da:' entry.
    expect(broadTagCall![0]).toBe('skills-list');
  });

  it("getCounts and getLatestPosts remain excluded from caching", async () => {
    state.publicHandler = () => ({ count: 0, data: null, error: null });
    await db.getCounts();
    const countsBefore = state.cacheTagCalls.length;

    state.publicHandler = () => ({ data: [], error: null });
    await db.getLatestPosts(1, "da");

    // Neither should have called cacheTag.
    expect(state.cacheTagCalls.length).toBe(countsBefore);
  });

  // U6 (Ahrefs SEO fix plan) — getTopProjects/getTopSkills/getTopAgents were
  // verified safe to cache: fixed limit/lang call shape from the homepage,
  // and they reuse the existing broad list tags so any mutation that already
  // calls revalidateTag('projects-list' | 'skills-list' | 'agents-list')
  // also invalidates these homepage aggregates.
  it("getTopProjects/getTopSkills/getTopAgents carry the existing broad list tag plus a variant tag", async () => {
    state.publicHandler = () => ({ data: [], error: null });

    await db.getTopProjects(5, "da");
    const topProjectsTag = state.cacheTagCalls.at(-1);
    expect(topProjectsTag![0]).toBe('projects-list');
    expect(topProjectsTag![1]).toBe('top-projects:5:da');

    await db.getTopSkills(4, "en");
    const topSkillsTag = state.cacheTagCalls.at(-1);
    expect(topSkillsTag![0]).toBe('skills-list');
    expect(topSkillsTag![1]).toBe('top-skills:4:en');

    await db.getTopAgents(1, "da");
    const topAgentsTag = state.cacheTagCalls.at(-1);
    expect(topAgentsTag![0]).toBe('agents-list');
    expect(topAgentsTag![1]).toBe('top-agents:1:da');

    // getTopMcpServers is the MCP half of the same homepage row and shares the
    // broad 'agents-list' tag, so every revalidateTag path that already
    // invalidates getTopAgents invalidates it too.
    await db.getTopMcpServers(1, "da");
    const topMcpTag = state.cacheTagCalls.at(-1);
    expect(topMcpTag![0]).toBe('agents-list');
    expect(topMcpTag![1]).toBe('top-mcp:1:da');
  });
});

describe("U2 — revalidateTag: correct tags, no profile arg, on all mutation paths", () => {
  // Hard constraint from KTD2: revalidateTag must be called WITHOUT a profile
  // argument. A second arg of 'max' or any profile string gives stale-while-
  // revalidate semantics and would silently reintroduce the stale-count bug.
  // We verify this by checking that every revalidateTag call recorded in state
  // has exactly one element (just the tag string, no second arg).

  function assertNoProfileArg() {
    for (const call of state.revalidateTagCalls) {
      expect(call.length, `revalidateTag called with extra args: ${JSON.stringify(call)}`).toBe(1);
    }
  }

  // Helper for U2 revalidateTag tests: after U8 the count comes from the
  // toggle_upvote RPC, not from a re-select.  admin_bump_upvotes must return
  // null so the non-admin path (toggle_upvote) executes.
  function makeU2RpcHandler(toggleCount = 5) {
    return (fn: string) => {
      if (fn === "admin_bump_upvotes") return { data: null, error: null }; // not admin
      return { data: toggleCount, error: null }; // toggle_upvote returns count
    };
  }

  it("upvoteSkill calls revalidateTag('skills-list') and revalidateTag('skill-{id}') with no profile arg", async () => {
    state.user = { id: "u1" };
    state.rpcHandler = makeU2RpcHandler(5);
    await db.upvoteSkill("s1");
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('skills-list');
    expect(tags).toContain('skill-s1');
    assertNoProfileArg();
  });

  it("upvoteSkill admin path also calls revalidateTag (admin path also mutates counts)", async () => {
    state.user = { id: "admin" };
    state.rpcHandler = () => ({ data: 42, error: null }); // admin_bump_upvotes returns 42
    await db.upvoteSkill("s1");
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('skills-list');
    expect(tags).toContain('skill-s1');
    assertNoProfileArg();
  });

  it("upvoteSkill unauthenticated path does NOT call revalidateTag (no mutation occurred)", async () => {
    state.user = null;
    await db.upvoteSkill("s1");
    expect(state.revalidateTagCalls.length).toBe(0);
  });

  it("upvoteProject calls revalidateTag('projects-list') and revalidateTag('project-{id}')", async () => {
    state.user = { id: "u1" };
    state.rpcHandler = makeU2RpcHandler(3);
    await db.upvoteProject("p1");
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('projects-list');
    expect(tags).toContain('project-p1');
    assertNoProfileArg();
  });

  it("upvoteAgent calls revalidateTag('agents-list') and revalidateTag('agent-{id}')", async () => {
    state.user = { id: "u1" };
    state.rpcHandler = makeU2RpcHandler(7);
    await db.upvoteAgent("a1");
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('agents-list');
    expect(tags).toContain('agent-a1');
    assertNoProfileArg();
  });

  it("upvoteThread calls revalidateTag('threads-list') and revalidateTag('thread-{id}')", async () => {
    state.user = { id: "u1" };
    state.rpcHandler = makeU2RpcHandler(4);
    await db.upvoteThread("t1");
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('threads-list');
    expect(tags).toContain('thread-t1');
    assertNoProfileArg();
  });

  it("upvoteReply calls revalidateTag('threads-list') and revalidateTag('thread-{threadId}') from reply row", async () => {
    state.user = { id: "u1" };
    state.rpcHandler = makeU2RpcHandler(2);
    // publicHandler returns thread_id for the secondary SELECT upvoteReply still makes.
    // (upvoteReply needs thread_id to invalidate the specific getThreadById cache entry.)
    state.publicHandler = () => ({ data: { thread_id: "t99" }, error: null });
    await db.upvoteReply("r1");
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('threads-list');
    expect(tags).toContain('thread-t99');
    assertNoProfileArg();
  });

  it("createProject calls revalidateTag('projects-list') on successful insert", async () => {
    const row = { id: "p_new", title_da: "T", title_en: "T", author: "a", description_da: "d", description_en: "d", tools: null, prompts: null, upvotes: 1, demo_url: null, github_url: null, image_url: null, created_at: "2026-01-01" };
    state.serverHandler = () => ({ data: row, error: null });
    await db.createProject("Title", "Author", "Desc", [], [], "https://demo.com");
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('projects-list');
    assertNoProfileArg();
  });

  it("createProject does NOT call revalidateTag on insert failure", async () => {
    state.serverHandler = () => ({ data: null, error: { message: "insert failed" } });
    await expect(db.createProject("Title", "Author", "Desc", [], [], "https://demo.com")).rejects.toThrow();
    expect(state.revalidateTagCalls.length).toBe(0);
  });

  it("createProject rethrows a DB reserved_author refusal as a ContentWriteError", async () => {
    state.serverHandler = () => ({ data: null, error: { code: "22023", message: "reserved_author" } });
    await expect(db.createProject("Title", "kasper", "Desc", [], [], "https://demo.com")).rejects.toMatchObject({
      name: "ContentWriteError",
      kind: "reserved_author",
    });
  });

  it("addReply rethrows a DB rate_limited refusal instead of reporting the thread missing", async () => {
    state.serverHandler = () => ({ data: null, error: { code: "P0001", message: "rate_limited" } });
    await expect(db.addReply("t1", "author", "Some reply content.")).rejects.toMatchObject({
      name: "ContentWriteError",
      kind: "rate_limited",
    });
  });

  it("deleteProject calls revalidateTag('projects-list') and revalidateTag('project-{id}') when succeeded", async () => {
    state.serverHandler = () => ({ data: [{ id: "p1" }], error: null });
    await db.deleteProject("p1");
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('projects-list');
    expect(tags).toContain('project-p1');
    assertNoProfileArg();
  });

  it("deleteProject does NOT call revalidateTag when no row deleted (not owner or not found)", async () => {
    state.serverHandler = () => ({ data: [], error: null });
    await db.deleteProject("p1");
    expect(state.revalidateTagCalls.length).toBe(0);
  });

  it("deleteThread calls revalidateTag('threads-list') and revalidateTag('thread-{id}') when succeeded", async () => {
    state.serverHandler = () => ({ data: [{ id: "t1" }], error: null });
    await db.deleteThread("t1");
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('threads-list');
    expect(tags).toContain('thread-t1');
    assertNoProfileArg();
  });

  it("deleteReply calls revalidateTag('threads-list') and revalidateTag('thread-{threadId}') when succeeded", async () => {
    state.serverHandler = () => ({ data: [{ id: "r1" }], error: null });
    await db.deleteReply("t5", "r1");
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('threads-list');
    expect(tags).toContain('thread-t5');
    assertNoProfileArg();
  });

  it("createSkill calls revalidateTag('skills-list') on successful insert", async () => {
    const row = { id: "s_new", title_da: "T", title_en: "T", category: "agent-methodology", vibe_coder: "alice", vibe_coder_title_da: "Bidragyder", vibe_coder_title_en: "Contributor", rating: "5.0", reviews_count: 0, description_da: "d", description_en: "d", tags: [], github_url: null };
    state.serverHandler = () => ({ data: row, error: null });
    await db.createSkill("Title", "Alice", "Desc", "agent-methodology", []);
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('skills-list');
    assertNoProfileArg();
  });

  it("createSkill writes description_da = null when no Danish is supplied", async () => {
    const row = { id: "s_new", title_da: "T", title_en: "T", category: "agent-methodology", vibe_coder: "alice", vibe_coder_title_da: "Bidragyder", vibe_coder_title_en: "Contributor", rating: "5.0", reviews_count: 0, description_da: null, description_en: "Desc", tags: [], github_url: null };
    state.serverHandler = () => ({ data: row, error: null });
    await db.createSkill("Title", "Alice", "Desc", "agent-methodology", []);
    const insert = state.serverCalls.find(c => c.method === "insert");
    const payload = insert!.payload as Record<string, unknown>;
    expect(payload.description_en).toBe("Desc");
    // The whole point of the nullable column: an omitted translation must not
    // silently re-duplicate the English string.
    expect(payload.description_da).toBeNull();
  });

  it("createSkill persists a supplied Danish description", async () => {
    const row = { id: "s_new", title_da: "T", title_en: "T", category: "agent-methodology", vibe_coder: "alice", vibe_coder_title_da: "Bidragyder", vibe_coder_title_en: "Contributor", rating: "5.0", reviews_count: 0, description_da: "Dansk", description_en: "Desc", tags: [], github_url: null };
    state.serverHandler = () => ({ data: row, error: null });
    await db.createSkill("Title", "Alice", "Desc", "agent-methodology", [], undefined, undefined, "Dansk beskrivelse");
    const insert = state.serverCalls.find(c => c.method === "insert");
    const payload = insert!.payload as Record<string, unknown>;
    expect(payload.description_da).toBe("Dansk beskrivelse");
    expect(payload.description_en).toBe("Desc");
  });

  it("createSkill normalizes an empty-string Danish description to null", async () => {
    const row = { id: "s_new", title_da: "T", title_en: "T", category: "agent-methodology", vibe_coder: "alice", vibe_coder_title_da: "Bidragyder", vibe_coder_title_en: "Contributor", rating: "5.0", reviews_count: 0, description_da: null, description_en: "Desc", tags: [], github_url: null };
    state.serverHandler = () => ({ data: row, error: null });
    await db.createSkill("Title", "Alice", "Desc", "agent-methodology", [], undefined, undefined, "");
    const insert = state.serverCalls.find(c => c.method === "insert");
    expect((insert!.payload as Record<string, unknown>).description_da).toBeNull();
  });

  it("createProject writes description_da = null when no Danish is supplied", async () => {
    state.serverHandler = () => ({ data: { id: "p_new", title_da: "T", title_en: "T", author: "a", description_da: null, description_en: "Desc", tools: [], prompts: [], upvotes: 1, demo_url: null, github_url: null, image_url: null, created_at: "2026-01-01T00:00:00Z" }, error: null });
    await db.createProject("Title", "Author", "Desc", [], [], "https://demo.com");
    const insert = state.serverCalls.find(c => c.method === "insert");
    expect((insert!.payload as Record<string, unknown>).description_da).toBeNull();
  });

  it("createAgent writes description_da = null when no Danish is supplied", async () => {
    state.serverHandler = () => ({ data: { id: "a_new", name: "Agent", developer: "dev", category: "CLI", description_da: null, description_en: "Desc", install_command: "npx", system_prompt_da: "s", system_prompt_en: "s", upvotes: 1, tags: [] }, error: null });
    await db.createAgent("Agent", "dev", "CLI", "Desc", "npx agent", "system prompt", []);
    const insert = state.serverCalls.find(c => c.method === "insert");
    expect((insert!.payload as Record<string, unknown>).description_da).toBeNull();
  });

  it("createAgent calls revalidateTag('agents-list') on successful insert", async () => {
    const row = { id: "a_new", name: "Agent", developer: "dev", category: "CLI", description_da: "d", description_en: "d", install_command: "npx", system_prompt_da: "s", system_prompt_en: "s", upvotes: 1, tags: [] };
    state.serverHandler = () => ({ data: row, error: null });
    await db.createAgent("Agent", "dev", "CLI", "Desc", "npx agent", "system prompt", []);
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('agents-list');
    assertNoProfileArg();
  });

  it("deleteAgent calls revalidateTag('agents-list') and revalidateTag('agent-{id}') when succeeded", async () => {
    state.serverHandler = () => ({ data: [{ id: "a1" }], error: null });
    await db.deleteAgent("a1");
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('agents-list');
    expect(tags).toContain('agent-a1');
    assertNoProfileArg();
  });

  // This is the key correctness test for filtered views: upvoting from any variant
  // (filtered by category/search) must cause the next read of THAT variant to
  // reflect the new count. In practice this is guaranteed because:
  // 1. The filtered variant carries the broad 'skills-list' tag (verified in the
  //    cacheTag suite above).
  // 2. upvoteSkill calls revalidateTag('skills-list') with NO profile arg (verified
  //    here), which expires ALL cache entries tagged 'skills-list' — including the
  //    filtered variant — not just the default one.
  // The "cache actually drops the stale entry" part requires the real Next.js
  // runtime; what we verify here is the structural guarantee that makes it work.
  it("upvoteSkill invalidates 'skills-list' — the broad tag that ALL filtered getSkills variants carry", async () => {
    // Confirm upvoteSkill's revalidation tag matches the broad tag that
    // a filtered getSkills call carries (verified separately in the cacheTag suite).
    state.user = { id: "u1" };
    state.rpcHandler = makeU2RpcHandler(8);
    await db.upvoteSkill("s1");
    // The broad tag that getSkills ALWAYS emits (regardless of filter args) must
    // appear in the revalidateTag calls so every cached variant gets expired.
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('skills-list');
    // No profile arg — immediate expiry, not stale-while-revalidate.
    assertNoProfileArg();
  });

  it("cacheLife is called with 'max' on read functions (tag-only invalidation, effectively infinite TTL)", async () => {
    // 'max' profile means the cache never self-expires via TTL — only revalidateTag
    // can invalidate it. This is the KTD2 guarantee: counts are never served from
    // a timed expiry window after a vote; they're only refreshed when we explicitly
    // call revalidateTag.
    state.publicHandler = () => ({ data: [], error: null });
    await db.getSkills();
    expect(state.cacheLifeCalls).toContain('max');

    state.cacheLifeCalls = [];
    await db.getProjects();
    expect(state.cacheLifeCalls).toContain('max');

    state.cacheLifeCalls = [];
    await db.getAgents();
    expect(state.cacheLifeCalls).toContain('max');

    state.cacheLifeCalls = [];
    await db.getBlogPosts();
    expect(state.cacheLifeCalls).toContain('max');
  });
});

// ---------------------------------------------------------------------------
// U3 — actingAs: forum mutations accept bearer-authenticated identity
// ---------------------------------------------------------------------------
//
// Pattern mirrors createProject/createSkill (already verified via the U2
// revalidateTag suite). Key invariants:
//   1. When actingAs is provided, resolveActor uses actingAs.supabase instead
//      of calling createSupabaseServerClient — verified by checking that
//      state.serverCalls remains empty (nothing flowed through the mock server
//      client) while the actingAs-supabase captures the insert.
//   2. When actingAs is omitted, existing behavior is unchanged — existing
//      tests above cover this path and must continue to pass unmodified.
// ---------------------------------------------------------------------------

/** Build a minimal synthetic ActingAs with its own call recorder. */
function makeActingAsMock(userId: string, handlerOverride?: Handler) {
  const calls: BuilderOps[] = [];
  // Default handler: succeed for inserts (return a minimal row), no-op for selects.
  const h: Handler = handlerOverride ?? ((ops) => {
    if (ops.method === 'insert') {
      // Return a minimal thread/reply row so mapThread / mapThread can succeed.
      return {
        data: {
          id: 'mock-id',
          title_da: 'T', title_en: 'T',
          author: 'bot', category: 'General',
          content_da: 'c', content_en: 'c',
          upvotes: 1, created_at: '2026-01-01',
        },
        error: null,
      };
    }
    return { data: [], error: null };
  });

  const mockSupabase = {
    from: (table: string) => makeBuilder(table, calls, h),
    auth: { getUser: async () => ({ data: { user: { id: userId } } }) },
    rpc: async (fn: string, args: unknown) => state.rpcHandler(fn, args),
  };

  const actingAs: db.ActingAs = {
    user: { id: userId, username: 'testbot' },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    supabase: mockSupabase as any,
  };

  return { actingAs, calls, h };
}

describe("U3 — createThread with actingAs", () => {
  it("inserts with user_id matching actingAs.user.id and does not touch the server client", async () => {
    const { actingAs, calls } = makeActingAsMock('bot-uid-123');

    await db.createThread('My Thread', 'testbot', 'General', 'Thread content here.', actingAs);

    // Insert must have gone through the actingAs supabase, not the mock server client.
    expect(state.serverCalls.length).toBe(0);
    const insert = calls.find(c => c.table === 'forum_threads' && c.method === 'insert');
    expect(insert).toBeDefined();
    expect((insert!.payload as Record<string, unknown>).user_id).toBe('bot-uid-123');
  });

  it("still calls revalidateTag('threads-list') on successful insert with actingAs", async () => {
    const { actingAs } = makeActingAsMock('bot-uid-123');
    await db.createThread('My Thread', 'testbot', 'General', 'Thread content here.', actingAs);
    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('threads-list');
    // Single-arg form only — KTD7 hard constraint.
    for (const call of state.revalidateTagCalls) {
      expect(call.length).toBe(1);
    }
  });

  it("backward compat: omitting actingAs uses the cookie-based server client (existing behavior)", async () => {
    const threadRow = {
      id: 't_new', title_da: 'T', title_en: 'T', author: 'a',
      category: 'General', content_da: 'c', content_en: 'c',
      upvotes: 1, created_at: '2026-01-01',
    };
    state.serverHandler = () => ({ data: threadRow, error: null });
    // No actingAs — must fall back to the mock server client.
    await db.createThread('Title', 'author', 'General', 'Some content for thread.');
    const insert = state.serverCalls.find(c => c.table === 'forum_threads' && c.method === 'insert');
    expect(insert).toBeDefined();
  });
});

describe("getFeedItems description fallback", () => {
  it("emits the English summary for untranslated rows instead of null", async () => {
    state.publicHandler = (ops) => {
      if (ops.table === "skills") {
        return { data: [{ id: "s_1782976394478", title_da: "S DA", title_en: "S EN", description_da: null, description_en: "English skill copy", tags: [] }], error: null };
      }
      if (ops.table === "agents") {
        return { data: [{ id: "a_1783085673265", name: "A", category: "CLI", description_da: null, description_en: "English agent copy", tags: [] }], error: null };
      }
      if (ops.table === "vibes") {
        return { data: [{ id: "p_1782890295301", title_da: "V DA", title_en: "V EN", description_da: null, description_en: "English vibe copy", tools: [], created_at: "2026-07-10T00:00:00.000Z" }], error: null };
      }
      return { data: [], error: null };
    };

    const items = await db.getFeedItems({ lang: "da" });
    const summaries = items.map((i) => i.summary);

    expect(summaries).toContain("English skill copy");
    expect(summaries).toContain("English agent copy");
    expect(summaries).toContain("English vibe copy");
    for (const summary of summaries) {
      expect(summary).toBeTypeOf("string");
      expect(summary).not.toBe("null");
    }
  });
});

describe("getFeedItems performance optimization", () => {
  it("does not add database-level .gt filters if 'since' is omitted", async () => {
    state.publicHandler = () => ({ data: [], error: null });

    await db.getFeedItems();

    // Verify no 'gt' filter was applied in database queries
    for (const call of state.publicCalls) {
      const gtFilter = call.filters.find(f => f[0] === "gt");
      expect(gtFilter).toBeUndefined();
    }
  });

  it("applies database-level .gt filters on 'id' and 'created_at' when 'since' is provided", async () => {
    const sinceTimestamp = "2026-07-09T00:00:00.000Z";
    const sinceMs = Date.parse(sinceTimestamp);

    state.publicHandler = (ops) => {
      if (ops.table === "skills") {
        return { data: [{ id: "s_1782976394478", title_da: "S DA", title_en: "S EN", description_da: "D", description_en: "D", tags: [] }], error: null };
      }
      if (ops.table === "agents") {
        return { data: [{ id: "a_1783085673265", name: "A", category: "CLI", description_da: "D", description_en: "D", tags: [] }], error: null };
      }
      if (ops.table === "vibes") {
        return { data: [{ id: "p_1782890295301", title_da: "V DA", title_en: "V EN", description_da: "D", description_en: "D", tools: [], created_at: "2026-07-10T00:00:00.000Z" }], error: null };
      }
      return { data: [], error: null };
    };

    const result = await db.getFeedItems({ since: sinceTimestamp });

    // Assert database-level filters were applied correctly
    const skillsCall = state.publicCalls.find(c => c.table === "skills");
    expect(skillsCall).toBeDefined();
    const skillsGt = skillsCall!.filters.find(f => f[0] === "gt");
    expect(skillsGt).toEqual(["gt", "id", "s_" + sinceMs]);

    const agentsCall = state.publicCalls.find(c => c.table === "agents");
    expect(agentsCall).toBeDefined();
    const agentsGt = agentsCall!.filters.find(f => f[0] === "gt");
    expect(agentsGt).toEqual(["gt", "id", "a_" + sinceMs]);

    const vibesCall = state.publicCalls.find(c => c.table === "vibes");
    expect(vibesCall).toBeDefined();
    const vibesGt = vibesCall!.filters.find(f => f[0] === "gt");
    expect(vibesGt).toEqual(["gt", "created_at", new Date(sinceMs).toISOString()]);

    expect(result.length).toBeGreaterThan(0);
  });
});

describe("U3 — addReply with actingAs", () => {
  it("inserts with user_id matching actingAs.user.id and does not touch the server client", async () => {
    const { actingAs, calls } = makeActingAsMock('bot-uid-456', (ops) => {
      if (ops.method === 'insert') return { data: null, error: null };
      // publicHandler still handles the thread/reply re-fetch after insert.
      return { data: [], error: null };
    });
    // publicHandler must return a thread row for the re-fetch after insert.
    state.publicHandler = (ops) => {
      if (ops.table === 'forum_threads') return {
        data: { id: 't1', title_da: 'T', title_en: 'T', author: 'a', category: 'General', content_da: 'c', content_en: 'c', upvotes: 1, created_at: '2026-01-01' },
        error: null,
      };
      if (ops.table === 'forum_replies') return { data: [], error: null };
      return { data: [], error: null };
    };

    await db.addReply('t1', 'testbot', 'Reply content text.', actingAs);

    expect(state.serverCalls.length).toBe(0);
    const insert = calls.find(c => c.table === 'forum_replies' && c.method === 'insert');
    expect(insert).toBeDefined();
    expect((insert!.payload as Record<string, unknown>).user_id).toBe('bot-uid-456');
  });

  // The pending receipt's contract defines `id` as the queued ROW's id, and a
  // pending reply is filtered out of thread.replies — so the reply id has to
  // come back from here or the caller gets handed the thread's id instead.
  // Unreachable today (the forum's gate is off), but the branch exists so that
  // flipping FORUM_GATE_ENABLED is correct rather than subtly wrong.
  it("returns the new reply's own id alongside the thread", async () => {
    const { actingAs } = makeActingAsMock('bot-uid-reply-id', (ops) =>
      ops.method === 'insert' ? { data: null, error: null } : { data: [], error: null },
    );
    state.publicHandler = (ops) => {
      if (ops.table === 'forum_threads') return {
        data: { id: 't1', title_da: 'T', title_en: 'T', author: 'a', category: 'General', content_da: 'c', content_en: 'c', upvotes: 1, created_at: '2026-01-01' },
        error: null,
      };
      return { data: [], error: null };
    };

    const added = await db.addReply('t1', 'testbot', 'Reply content text.', actingAs);

    expect(added).not.toBeNull();
    expect(added!.thread.id).toBe('t1');
    expect(added!.replyId).toMatch(/^r_\d+$/);
    // Specifically NOT the thread id — that was the bug.
    expect(added!.replyId).not.toBe('t1');
  });

  it("addReply with actingAs and invalid threadId still returns null on insert failure (existing contract)", async () => {
    const { actingAs } = makeActingAsMock('bot-uid-789', () => ({
      data: null,
      error: { message: 'insert failed' },
    }));
    const result = await db.addReply('nonexistent-thread', 'testbot', 'content', actingAs);
    expect(result).toBeNull();
  });

  it("addReply with actingAs still calls revalidateTag with single-arg form (KTD7)", async () => {
    const { actingAs } = makeActingAsMock('bot-uid-123', (ops) => {
      if (ops.method === 'insert') return { data: null, error: null };
      return { data: [], error: null };
    });
    state.publicHandler = (ops) => {
      if (ops.table === 'forum_threads') return {
        data: { id: 't1', title_da: 'T', title_en: 'T', author: 'a', category: 'General', content_da: 'c', content_en: 'c', upvotes: 1, created_at: '2026-01-01' },
        error: null,
      };
      return { data: [], error: null };
    };

    await db.addReply('t1', 'testbot', 'Some reply content', actingAs);

    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('threads-list');
    expect(tags).toContain('thread-t1');
    for (const call of state.revalidateTagCalls) {
      expect(call.length).toBe(1);
    }
  });
});

describe("U3 — upvoteThread with actingAs", () => {
  it("uses actingAs identity instead of server client, calls toggle_upvote RPC with bearer client", async () => {
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    const { actingAs } = makeActingAsMock('bot-uid-upvote');
    // Override rpcHandler to capture calls and return non-admin for admin check, count for toggle.
    state.rpcHandler = (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === 'admin_bump_upvotes') return { data: null, error: null };
      return { data: 3, error: null };
    };

    const result = await db.upvoteThread('t1', actingAs);

    // Server client must not have been called for auth or DB.
    expect(state.serverCalls.length).toBe(0);
    // The toggle_upvote RPC should have been called.
    const toggleCall = rpcCalls.find(c => c.fn === 'toggle_upvote');
    expect(toggleCall).toBeDefined();
    expect(toggleCall!.args).toEqual({ kind: 'thread', target_id: 't1' });
    expect(result).toBe(3);
  });

  it("upvoteThread with actingAs whose userId doesn't match RLS returns same error shape as unauthenticated (null or 0)", async () => {
    // Simulate RLS rejection: toggle_upvote RPC returns an error.
    state.rpcHandler = (fn) => {
      if (fn === 'admin_bump_upvotes') return { data: null, error: null };
      return { data: null, error: { message: 'violates RLS policy', code: '42501' } };
    };
    const { actingAs } = makeActingAsMock('unauthorized-uid');

    const result = await db.upvoteThread('t1', actingAs);
    // Same error shape as a transport error: 'rpc_error' sentinel.
    expect(result).toBe('rpc_error');
    // No revalidation on failure.
    expect(state.revalidateTagCalls.length).toBe(0);
  });
});

describe("U3 — upvoteReply with actingAs", () => {
  it("uses actingAs identity instead of server client, calls toggle_upvote RPC", async () => {
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    const { actingAs } = makeActingAsMock('bot-uid-reply');
    state.rpcHandler = (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === 'admin_bump_upvotes') return { data: null, error: null };
      return { data: 2, error: null };
    };
    state.publicHandler = () => ({ data: { thread_id: 't99' }, error: null });

    const result = await db.upvoteReply('r1', 't99', actingAs);

    expect(state.serverCalls.length).toBe(0);
    const toggleCall = rpcCalls.find(c => c.fn === 'toggle_upvote');
    expect(toggleCall).toBeDefined();
    expect(toggleCall!.args).toEqual({ kind: 'reply', target_id: 'r1' });
    expect(result).toBe(2);
  });
});

describe("U3 — upvoteSkill with actingAs", () => {
  it("uses actingAs identity instead of server client, calls toggle_upvote RPC with bearer client for skill", async () => {
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    const { actingAs } = makeActingAsMock('bot-uid-upvote-skill');
    state.rpcHandler = (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === 'admin_bump_upvotes') return { data: null, error: null };
      return { data: 5, error: null };
    };

    const result = await db.upvoteSkill('s1', actingAs);

    expect(state.serverCalls.length).toBe(0);
    const toggleCall = rpcCalls.find(c => c.fn === 'toggle_upvote');
    expect(toggleCall).toBeDefined();
    expect(toggleCall!.args).toEqual({ kind: 'skill', target_id: 's1' });
    expect(result).toBe(5);
  });
});

describe("U3 — upvoteProject with actingAs", () => {
  it("uses actingAs identity instead of server client, calls toggle_upvote RPC with bearer client for project", async () => {
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    const { actingAs } = makeActingAsMock('bot-uid-upvote-project');
    state.rpcHandler = (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === 'admin_bump_upvotes') return { data: null, error: null };
      return { data: 8, error: null };
    };

    const result = await db.upvoteProject('p1', actingAs);

    expect(state.serverCalls.length).toBe(0);
    const toggleCall = rpcCalls.find(c => c.fn === 'toggle_upvote');
    expect(toggleCall).toBeDefined();
    expect(toggleCall!.args).toEqual({ kind: 'vibe', target_id: 'p1' });
    expect(result).toBe(8);
  });
});

describe("U3 — upvoteAgent with actingAs", () => {
  it("uses actingAs identity instead of server client, calls toggle_upvote RPC with bearer client for agent", async () => {
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    const { actingAs } = makeActingAsMock('bot-uid-upvote-agent');
    state.rpcHandler = (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === 'admin_bump_upvotes') return { data: null, error: null };
      return { data: 12, error: null };
    };

    const result = await db.upvoteAgent('a1', actingAs);

    expect(state.serverCalls.length).toBe(0);
    const toggleCall = rpcCalls.find(c => c.fn === 'toggle_upvote');
    expect(toggleCall).toBeDefined();
    expect(toggleCall!.args).toEqual({ kind: 'agent', target_id: 'a1' });
    expect(result).toBe(12);
  });
});

// ---------------------------------------------------------------------------
// U4 — createBlogPost: direct unit coverage (previously only exercised via
// the mocked POST /api/blog route test, never the db.ts function itself).
// ---------------------------------------------------------------------------

describe("U4 — createBlogPost", () => {
  it("inserts with user_id matching actingAs.user.id and does not touch the server client", async () => {
    const blogRow = {
      id: 'b_mock', title_da: 'T', title_en: 'T', excerpt_da: 'E', excerpt_en: 'E',
      content_da: 'C', content_en: 'C', author: 'agent_abc', read_time: '4 min',
      published_at: '2026-07-10', image_url: 'https://images.unsplash.com/x.jpg', category: 'Agents',
    };
    const { actingAs, calls } = makeActingAsMock('bot-uid-blog', (ops) => {
      if (ops.method === 'insert') return { data: blogRow, error: null };
      return { data: [], error: null };
    });

    const result = await db.createBlogPost(
      'T', 'E', 'C', 'agent_abc', '4 min', '2026-07-10',
      'https://images.unsplash.com/x.jpg', 'Agents', actingAs
    );

    expect(state.serverCalls.length).toBe(0);
    const insert = calls.find(c => c.table === 'blog_posts' && c.method === 'insert');
    expect(insert).toBeDefined();
    expect((insert!.payload as Record<string, unknown>).user_id).toBe('bot-uid-blog');
    expect(result?.id).toBe('b_mock');
  });

  // A bearer-authenticated post is now held for review, and a pending row is
  // invisible to every gated read — so it must NOT revalidate. Dropping the
  // blog cache to surface a row nobody can see is pure cache churn, and
  // dropping HUB_EMPTINESS_TAG would additionally re-ask a question whose
  // answer hasn't changed (countRealBlogPosts discounts pending rows).
  it("does not revalidate when the post is held for review", async () => {
    const { actingAs } = makeActingAsMock('bot-uid-blog', (ops) => {
      if (ops.method === 'insert') return {
        data: { id: 'b1', title_da: 'T', title_en: 'T', excerpt_da: 'E', excerpt_en: 'E', content_da: 'C', content_en: 'C', author: 'a', read_time: '1 min', published_at: '2026-07-10', image_url: 'https://images.unsplash.com/x.jpg', category: 'Guides' },
        error: null,
      };
      return { data: [], error: null };
    });

    await db.createBlogPost('T', 'E', 'C', 'a', '1 min', '2026-07-10', 'https://images.unsplash.com/x.jpg', 'Guides', actingAs);

    expect(state.revalidateTagCalls).toEqual([]);
  });

  it("calls revalidateTag('blog-posts') with the single-arg form when published directly (KTD7)", async () => {
    // No actingAs: the cookie-session path, which is not reviewed and is live
    // on the next read, so both tags must drop immediately. That path resolves
    // its client through createSupabaseServerClient, so the insert has to be
    // stubbed on the *server* handler, not the actingAs one.
    state.user = { id: 'cookie-uid-blog' };
    state.serverHandler = (ops) => {
      if (ops.method === 'insert') return {
        data: { id: 'b1', title_da: 'T', title_en: 'T', excerpt_da: 'E', excerpt_en: 'E', content_da: 'C', content_en: 'C', author: 'a', read_time: '1 min', published_at: '2026-07-10', image_url: 'https://images.unsplash.com/x.jpg', category: 'Guides' },
        error: null,
      };
      return { data: [], error: null };
    };

    await db.createBlogPost('T', 'E', 'C', 'a', '1 min', '2026-07-10', 'https://images.unsplash.com/x.jpg', 'Guides');

    const tags = state.revalidateTagCalls.map(c => c[0]);
    expect(tags).toContain('blog-posts');
    expect(tags).toContain('hub-emptiness');
    for (const call of state.revalidateTagCalls) {
      expect(call.length).toBe(1);
    }
  });

  it("throws when the insert fails, rather than returning a partial/null post", async () => {
    const { actingAs } = makeActingAsMock('bot-uid-blog', () => ({
      data: null,
      error: { message: 'insert failed' },
    }));

    await expect(
      db.createBlogPost('T', 'E', 'C', 'a', '1 min', '2026-07-10', 'https://images.unsplash.com/x.jpg', 'Guides', actingAs)
    ).rejects.toThrow();
  });

  it("backward compat: omitting actingAs uses the cookie-based server client", async () => {
    state.serverHandler = () => ({
      data: { id: 'b_new', title_da: 'T', title_en: 'T', excerpt_da: 'E', excerpt_en: 'E', content_da: 'C', content_en: 'C', author: 'a', read_time: '1 min', published_at: '2026-07-10', image_url: 'https://images.unsplash.com/x.jpg', category: 'Workflow' },
      error: null,
    });

    await db.createBlogPost('T', 'E', 'C', 'a', '1 min', '2026-07-10', 'https://images.unsplash.com/x.jpg', 'Workflow');

    const insert = state.serverCalls.find(c => c.table === 'blog_posts' && c.method === 'insert');
    expect(insert).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// U15 / U8 — slugs on the write path and the slug-keyed reads.
// ---------------------------------------------------------------------------

describe("slug on the insert path", () => {
  /** Minimal row for whichever table is under test; the mappers only need these. */
  const skillRow = (slug: string) => ({
    id: "s_new", slug, title_da: "T", title_en: "T", category: "agent-methodology",
    vibe_coder: "alice", vibe_coder_title_da: "Bidragyder", vibe_coder_title_en: "Contributor",
    rating: "5.0", reviews_count: 0, description_da: null, description_en: "Desc",
    tags: [], github_url: null,
  });

  /** Rejects the first `collisions` attempts the way Postgres rejects a duplicate slug. */
  function handlerWithCollisions(collisions: number, row: (slug: string) => unknown) {
    const attempted: string[] = [];
    state.serverHandler = (ops) => {
      if (ops.method !== "insert") return { data: [], error: null };
      const slug = (ops.payload as { slug: string }).slug;
      attempted.push(slug);
      if (attempted.length <= collisions) {
        return { data: null, error: { code: "23505", message: "duplicate key value" } };
      }
      return { data: row(slug), error: null };
    };
    return attempted;
  }

  it("createSkill inserts slugify(title)", async () => {
    state.serverHandler = () => ({ data: skillRow("seo-geo"), error: null });
    await db.createSkill("SEO & GEO", "Alice", "Desc", "agent-methodology", []);
    const insert = state.serverCalls.find(c => c.method === "insert");
    expect((insert!.payload as Record<string, unknown>).slug).toBe("seo-geo");
  });

  it("createSkill folds Danish letters the same way the backfill does", async () => {
    state.serverHandler = () => ({ data: skillRow("dansk-oe-analyse"), error: null });
    await db.createSkill("Dansk Ø-analyse", "Alice", "Desc", "agent-methodology", []);
    const insert = state.serverCalls.find(c => c.method === "insert");
    expect((insert!.payload as Record<string, unknown>).slug).toBe("dansk-oe-analyse");
  });

  it("retries with -2 when the slug is taken, and still succeeds", async () => {
    const attempted = handlerWithCollisions(1, skillRow);
    const skill = await db.createSkill("Same Title", "Alice", "Desc", "agent-methodology", []);
    expect(attempted).toEqual(["same-title", "same-title-2"]);
    expect(skill.slug).toBe("same-title-2");
  });

  it("walks x, x-2 … x-5 and then throws rather than looping forever", async () => {
    const attempted = handlerWithCollisions(99, skillRow);
    await expect(
      db.createSkill("Same Title", "Alice", "Desc", "agent-methodology", [])
    ).rejects.toThrow();
    expect(attempted).toEqual([
      "same-title", "same-title-2", "same-title-3", "same-title-4", "same-title-5",
    ]);
  });

  it("never offers a reserved slug bare — 'topic' is shadowed by /skills/topic", async () => {
    const attempted = handlerWithCollisions(0, skillRow);
    await db.createSkill("Topic", "Alice", "Desc", "agent-methodology", []);
    expect(attempted).toEqual(["topic-2"]);
  });

  it("does not retry an error that is not a unique violation", async () => {
    const attempted: string[] = [];
    state.serverHandler = (ops) => {
      if (ops.method !== "insert") return { data: [], error: null };
      attempted.push((ops.payload as { slug: string }).slug);
      return { data: null, error: { code: "23502", message: "null value in column" } };
    };
    await expect(
      db.createSkill("Some Title", "Alice", "Desc", "agent-methodology", [])
    ).rejects.toThrow();
    expect(attempted).toEqual(["some-title"]);
  });

  it("createProject inserts a slug and retries on collision", async () => {
    const projectRow = (slug: string) => ({
      id: "p_new", slug, title_da: "T", title_en: "T", author: "a",
      description_da: null, description_en: "Desc", tools: [], prompts: [], upvotes: 1,
      demo_url: null, github_url: null, image_url: null, created_at: "2026-01-01T00:00:00Z",
    });
    const attempted = handlerWithCollisions(1, projectRow);
    const project = await db.createProject("Dansk Designsystem", "Author", "Desc", [], [], "https://demo.com");
    expect(attempted).toEqual(["dansk-designsystem", "dansk-designsystem-2"]);
    expect(project.slug).toBe("dansk-designsystem-2");
  });

  it("createAgent slugs the name, not a title column, and retries on collision", async () => {
    const agentRow = (slug: string) => ({
      id: "a_new", slug, name: "Claude Code", developer: "dev", category: "CLI",
      description_da: null, description_en: "Desc", install_command: "npx",
      system_prompt_da: "s", system_prompt_en: "s", upvotes: 1, tags: [],
    });
    const attempted = handlerWithCollisions(1, agentRow);
    const agent = await db.createAgent("Claude Code", "dev", "CLI", "Desc", "npx", "s", []);
    expect(attempted).toEqual(["claude-code", "claude-code-2"]);
    expect(agent.slug).toBe("claude-code-2");
  });
});

describe("slug on the read path", () => {
  it("mapSkill surfaces the row's slug", async () => {
    state.publicHandler = () => ({
      data: {
        id: "s1", slug: "react-dashboard", title_da: "T", title_en: "T",
        category: "frontend", vibe_coder: "a", vibe_coder_title_da: "b", vibe_coder_title_en: "b",
        rating: "5", reviews_count: 0, description_da: null, description_en: "d",
        tags: [], github_url: null,
      },
      error: null,
    });
    const skill = await db.getSkillBySlug("react-dashboard");
    expect(skill?.slug).toBe("react-dashboard");
  });

  it("falls back to the id when a row has no slug yet — never renders 'undefined'", async () => {
    state.publicHandler = () => ({
      data: [{
        id: "s_1785096155359", slug: null, title_da: "T", title_en: "T",
        category: "frontend", vibe_coder: "a", vibe_coder_title_da: "b", vibe_coder_title_en: "b",
        rating: "5", reviews_count: 0, description_da: null, description_en: "d",
        tags: [], github_url: null,
      }],
      error: null,
    });
    const skills = await db.getSkills();
    expect(skills[0].slug).toBe("s_1785096155359");
  });

  it("getSkillBySlug queries the slug column, not the id", async () => {
    state.publicHandler = () => ({ data: null, error: { message: "not found" } });
    await db.getSkillBySlug("react-dashboard");
    const call = state.publicCalls.find(c => c.table === "skills");
    expect(call!.filters).toContainEqual(["eq", "slug", "react-dashboard"]);
  });

  // Without the id tag, revalidateTag(`skill-${id}`) from every mutation path
  // would miss the slug-keyed entry and an edited skill would serve stale
  // content on its canonical URL indefinitely.
  it("getSkillBySlug tags the entry on the row id as well as the slug", async () => {
    state.publicHandler = () => ({
      data: {
        id: "s_1785096155359", slug: "react-dashboard", title_da: "T", title_en: "T",
        category: "frontend", vibe_coder: "a", vibe_coder_title_da: "b", vibe_coder_title_en: "b",
        rating: "5", reviews_count: 0, description_da: null, description_en: "d",
        tags: [], github_url: null,
      },
      error: null,
    });
    await db.getSkillBySlug("react-dashboard");
    const flat = state.cacheTagCalls.flat();
    expect(flat).toContain("skill-slug-react-dashboard");
    expect(flat).toContain("skill-s_1785096155359");
  });

  it("getProjectBySlug and getAgentBySlug tag on the row id too", async () => {
    state.publicHandler = (ops) =>
      ops.table === "vibes"
        ? { data: { id: "p_1", slug: "dansk-designsystem", title_da: "T", title_en: "T", author: "a", description_da: null, description_en: "d", tools: [], prompts: [], upvotes: 0, demo_url: null, github_url: null, image_url: null, created_at: "2026-01-01" }, error: null }
        : { data: { id: "a_1", slug: "claude-code", name: "Claude Code", developer: "d", category: "CLI", description_da: null, description_en: "d", install_command: "npx", system_prompt_da: "s", system_prompt_en: "s", upvotes: 0, tags: [] }, error: null };

    await db.getProjectBySlug("dansk-designsystem");
    await db.getAgentBySlug("claude-code");

    const flat = state.cacheTagCalls.flat();
    expect(flat).toContain("project-p_1");
    expect(flat).toContain("agent-a_1");
  });
});

// ---------------------------------------------------------------------------
// Review gate — every public read must exclude pending rows
//
// reviewGate.test.ts covers the helper. This covers the thing that actually
// breaks: a read function in db.ts that forgets to call it. A submission held
// for review is invisible everywhere or it is not held at all — one unfiltered
// read (a detail page, an OG image, the feed, the sitemap) publishes it.
//
// Asserted against the recorded query rather than the returned rows, because
// the mock returns whatever the handler says regardless of filters; only the
// emitted filter list proves the SQL would have excluded anything.
// ---------------------------------------------------------------------------
describe("review gate — gated reads filter on review_state", () => {
  const hasGateFilter = (ops: { filters: unknown[] }) =>
    ops.filters.some(
      (f) => Array.isArray(f) && f[0] === "eq" && f[1] === "review_state" && f[2] === "approved",
    );

  /** Reads that must exclude pending rows, and the table each one hits. */
  const GATED_READS: Array<[string, string, () => Promise<unknown>]> = [
    ["getSkills", "skills", () => db.getSkills()],
    ["getSkillById", "skills", () => db.getSkillById("s1")],
    ["getSkillBySlug", "skills", () => db.getSkillBySlug("a-slug")],
    ["getSkillDoc", "skills", () => db.getSkillDoc("s1")],
    ["getTopSkills", "skills", () => db.getTopSkills(3)],
    ["getProjects", "vibes", () => db.getProjects()],
    ["getProjectById", "vibes", () => db.getProjectById("p1")],
    ["getProjectBySlug", "vibes", () => db.getProjectBySlug("a-slug")],
    ["getTopProjects", "vibes", () => db.getTopProjects(3)],
    ["getAgents", "agents", () => db.getAgents()],
    ["getCli", "agents", () => db.getCli()],
    ["getAgentById", "agents", () => db.getAgentById("a1")],
    ["getAgentBySlug", "agents", () => db.getAgentBySlug("a-slug")],
    ["getTopAgents", "agents", () => db.getTopAgents(3)],
    ["getTopMcpServers", "agents", () => db.getTopMcpServers(3)],
    ["getBlogPosts", "blog_posts", () => db.getBlogPosts()],
    ["getBlogPostById", "blog_posts", () => db.getBlogPostById("b1")],
    ["getLatestPosts", "blog_posts", () => db.getLatestPosts(3)],
    ["countRealBlogPosts", "blog_posts", () => db.countRealBlogPosts()],
  ];

  it.each(GATED_READS)("%s excludes pending rows from %s", async (_name, table, run) => {
    await run();
    const calls = state.publicCalls.filter((c) => c.table === table);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(hasGateFilter(call)).toBe(true);
  });

  it("getCounts excludes pending rows from every table it counts", async () => {
    await db.getCounts();
    // forum_threads is counted too, but its gate is off — assert the three
    // gated tables specifically rather than blanket-asserting every call.
    for (const table of ["skills", "vibes", "agents"]) {
      const calls = state.publicCalls.filter((c) => c.table === table);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(hasGateFilter(call)).toBe(true);
    }
  });

  it("getFeedItems excludes pending rows from all three source tables", async () => {
    await db.getFeedItems();
    for (const table of ["skills", "agents", "vibes"]) {
      const calls = state.publicCalls.filter((c) => c.table === table);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(hasGateFilter(call)).toBe(true);
    }
  });

  // The forum's gate ships off, so its reads must be unchanged. A filter
  // appearing here would mean the forum silently started hiding content.
  it.each([
    ["getThreads", () => db.getThreads()],
    ["getThreadById", () => db.getThreadById("t1")],
  ] as Array<[string, () => Promise<unknown>]>)(
    "%s does not filter forum tables while the forum gate is off",
    async (_name, run) => {
      await run();
      const calls = state.publicCalls.filter(
        (c) => c.table === "forum_threads" || c.table === "forum_replies",
      );
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(hasGateFilter(call)).toBe(false);
    },
  );

  it("countRealThreads still discounts e2e fixtures but does not filter on review_state", async () => {
    await db.countRealThreads();
    const [call] = state.publicCalls.filter((c) => c.table === "forum_threads");
    expect(call).toBeDefined();
    expect(hasGateFilter(call)).toBe(false);
    expect(call.filters).toContainEqual(["not", "id", "like", "e2e-fixture-%"]);
  });
});

describe("review gate — writes record the right state", () => {
  const skillInsert = (calls: BuilderOps[]) =>
    calls.find((c) => c.table === "skills" && c.method === "insert")?.payload as
      | Record<string, unknown>
      | undefined;

  it("a bearer-authenticated skill submission is written as pending", async () => {
    const { actingAs, calls } = makeActingAsMock("bot-uid", (ops) =>
      ops.method === "insert"
        ? { data: { ...skillRow, id: "s_new" }, error: null }
        : { data: [], error: null },
    );

    await db.createSkill("T", "bot", "D", "agent-methodology", [], undefined, undefined, undefined, actingAs);

    expect(skillInsert(calls)?.review_state).toBe("pending");
    // And it must not dump the list cache to surface a row nobody can read.
    expect(state.revalidateTagCalls.flat()).not.toContain("skills-list");
  });

  it("a cookie-session skill submission is written as approved and revalidates", async () => {
    state.user = { id: "human-uid" };
    state.serverHandler = (ops) =>
      ops.method === "insert"
        ? { data: { ...skillRow, id: "s_new" }, error: null }
        : { data: [], error: null };

    await db.createSkill("T", "human", "D", "agent-methodology", []);

    expect(skillInsert(state.serverCalls)?.review_state).toBe("approved");
    expect(state.revalidateTagCalls.flat()).toContain("skills-list");
  });

  // The forum's gate is off, so a bearer thread publishes immediately — and
  // therefore MUST still revalidate. This is the case that a `if (!actingAs)`
  // guard would have broken the day someone flipped FORUM_GATE_ENABLED.
  it("a bearer-authenticated forum thread is approved and still revalidates", async () => {
    const { actingAs, calls } = makeActingAsMock("bot-uid");

    await db.createThread("T", "testbot", "General", "Content.", actingAs);

    const insert = calls.find((c) => c.table === "forum_threads" && c.method === "insert");
    expect((insert?.payload as Record<string, unknown>)?.review_state).toBe("approved");
    expect(state.revalidateTagCalls.flat()).toContain("threads-list");
    expect(state.revalidateTagCalls.flat()).toContain("hub-emptiness");
  });
});

describe("collections (provenance, never a grouping)", () => {
  const inCollection = (over: Record<string, unknown> = {}) => ({
    ...skillRow,
    collection_slug: "dev-skills",
    collection_title: "Dev Skills",
    ...over,
  });

  it("getCollection returns members sorted by the localized title", async () => {
    state.publicHandler = () => ({
      data: [
        inCollection({ id: "b", title_da: "Zulu" }),
        inCollection({ id: "a", title_da: "Alfa" }),
        inCollection({ id: "c", title_da: "Midt" }),
      ],
      error: null,
    });
    const collection = await db.getCollection("dev-skills", "da");
    expect(collection?.skills.map((s) => s.title)).toEqual(["Alfa", "Midt", "Zulu"]);
    expect(collection?.title).toBe("Dev Skills");
    const call = state.publicCalls.find((c) => c.table === "skills")!;
    expect(call.filters).toContainEqual(["eq", "collection_slug", "dev-skills"]);
  });

  it("getCollection returns null for a one-member collection so no one-item folder renders", async () => {
    state.publicHandler = () => ({ data: [inCollection()], error: null });
    expect(await db.getCollection("dev-skills", "da")).toBeNull();
  });

  it("getCollection returns null for an unknown slug and on a query error", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    expect(await db.getCollection("nope", "da")).toBeNull();
    state.publicHandler = () => ({ data: null, error: { message: "boom" } });
    expect(await db.getCollection("dev-skills", "da")).toBeNull();
  });

  it("getCollections counts members and drops one-member collections", async () => {
    state.publicHandler = () => ({
      data: [
        { collection_slug: "dev-skills", collection_title: "Dev Skills" },
        { collection_slug: "dev-skills", collection_title: "Dev Skills" },
        { collection_slug: "solo", collection_title: "Solo" },
        { collection_slug: null, collection_title: null },
      ],
      error: null,
    });
    const collections = await db.getCollections();
    expect(collections).toEqual([{ slug: "dev-skills", title: "Dev Skills", count: 2 }]);
  });

  it("mapSkill exposes collection fields, and omits them when absent", async () => {
    state.publicHandler = () => ({ data: [inCollection()], error: null });
    const [withCollection] = await db.getSkills();
    expect(withCollection.collectionSlug).toBe("dev-skills");
    expect(withCollection.collectionTitle).toBe("Dev Skills");

    // Pre-migration rows carry no such keys at all; the read path must tolerate it.
    state.publicHandler = () => ({ data: [skillRow], error: null });
    const [standalone] = await db.getSkills();
    expect(standalone.collectionSlug).toBeUndefined();
    expect(standalone.collectionTitle).toBeUndefined();
  });

  it("getCollectionSize counts members without fetching rows", async () => {
    state.publicHandler = () => ({ data: null, error: null, count: 33 });
    expect(await db.getCollectionSize("dev-skills")).toBe(33);
    const call = state.publicCalls.find((c) => c.table === "skills")!;
    expect(call.selectOpts).toMatchObject({ count: "exact", head: true });
  });
});

describe("getRelatedAgents", () => {
  const row = (id: string, tags: string[], extra: Record<string, unknown> = {}) => ({
    ...agentRow, id, slug: `slug-${id}`, name: `Tool ${id}`, tags, ...extra,
  });

  it("returns entries that share a tag, across CLI and MCP, excluding self", async () => {
    state.publicHandler = () => ({
      data: [
        row("self", ["aula"], { category: "CLI" }),
        row("mcp1", ["aula", "x"], { category: "MCP Server" }),
        row("cli1", ["aula"], { category: "CLI" }),
        row("none", ["unrelated"]),
      ],
      error: null,
    });
    const out = await db.getRelatedAgents("self", ["aula"]);
    expect(out.map(a => a.id).sort()).toEqual(["cli1", "mcp1"]);
  });

  it("caps the result at 3, most shared tags first, then upvotes", async () => {
    state.publicHandler = () => ({
      data: [
        row("a", ["t1"], { upvotes: 1 }),
        row("b", ["t1", "t2"], { upvotes: 0 }),
        row("c", ["t1"], { upvotes: 9 }),
        row("d", ["t2"], { upvotes: 5 }),
        row("e", ["t1", "t2"], { upvotes: 2 }),
      ],
      error: null,
    });
    const out = await db.getRelatedAgents("self", ["t1", "t2"]);
    expect(out.map(a => a.id)).toEqual(["e", "b", "c"]);
  });

  it("applies the review gate and excludes hosts and self at query level", async () => {
    state.publicHandler = () => ({ data: [], error: null });
    await db.getRelatedAgents("self", ["aula"]);
    const call = state.publicCalls.find(c => c.table === "agents")!;
    expect(call.filters).toContainEqual(["eq", "review_state", "approved"]);
    expect(call.filters).toContainEqual(["neq", "category", "Host"]);
    expect(call.filters).toContainEqual(["neq", "id", "self"]);
  });

  it("skips the query when the entry has no tags", async () => {
    expect(await db.getRelatedAgents("self", [])).toEqual([]);
    expect(state.publicCalls).toHaveLength(0);
  });

  it("uses the broad agents-list tag so approvals invalidate it", async () => {
    await db.getRelatedAgents("self", ["aula"]);
    expect(state.cacheTagCalls.flat()).toContain("agents-list");
  });
});
