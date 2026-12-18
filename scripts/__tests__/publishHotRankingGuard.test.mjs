import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseManifest, publishWeek } from "../publish-hot-ranking.mjs";
import { renderManifest } from "../scan-hot-skills.mjs";

/**
 * The board is catalog-only. A hand-edited ranking PR must not be able to add
 * skills to the catalog through the publisher: the "## New Skills Metadata"
 * block is ignored and any row whose id is not an approved catalog skill
 * (new:* ids included) is skipped with a warning.
 */

const RANKINGS = join(import.meta.dirname, "..", "..", "rankings", "skills-hot");

function mockClient(approved, pending = []) {
  const calls = [];
  const query = vi.fn(async (sql, params = []) => {
    calls.push({ sql, params });
    if (/select id from public\.skills where id = any/.test(sql)) {
      // Pending rows exist in the catalog table too. They come back unless the
      // lookup filters on review_state, as the real table would.
      const visible = /review_state = 'approved'/.test(sql) ? approved : [...approved, ...pending];
      return { rows: params[0].filter((id) => visible.includes(id)).map((id) => ({ id })) };
    }
    // Any other lookup against skills (a slug match, say) would find a row,
    // so a publisher that still provisions would have something to map to.
    if (/from public\.skills/.test(sql)) return { rows: [{ id: "s_slug_match" }] };
    return { rows: [{ id: "s_created" }] };
  });
  return { query, calls };
}

function insertedQuads(client) {
  const insert = client.calls.find((c) => /insert into public\.skill_hot_rankings/.test(c.sql));
  if (!insert) return [];
  const quads = [];
  for (let i = 0; i < insert.params.length; i += 4) quads.push(insert.params.slice(i, i + 4));
  return quads;
}

function skillsWrites(client) {
  return client.calls.filter((c) =>
    /\b(insert\s+into|update|delete\s+from|upsert)\s+public\.skills\b/i.test(c.sql),
  );
}

const MANIFEST_WITH_METADATA = `# Hotteste globalt: 2026-W52

| # | Skill | Skill ID | Score | Sources |
| --: | --- | --- | --: | --- |
| 1 | Funnel Skill | \`new:funnel-skill\` | 0.09000 | skills.sh #1 (900000) |
| 2 | Domain Modeling | \`s_domain\` | 0.08000 | github-stars #1 (5000) |
| 3 | Ghost | \`s_not_in_catalog\` | 0.07000 | skills.sh #2 (800000) |
| 4 | Grill Me | \`s_grill\` | 0.06000 | github-stars #2 (5000) |

## New Skills Metadata

\`\`\`json
[{"slug": "funnel-skill", "title": "Funnel Skill", "github_url": "https://github.com/x/y"}]
\`\`\`
`;

afterEach(() => vi.restoreAllMocks());

describe("publisher guard", () => {
  it("ignores the New Skills Metadata block when parsing", () => {
    const parsed = parseManifest(MANIFEST_WITH_METADATA);
    expect(parsed.newSkills).toBeUndefined();
    expect(parsed.map((r) => r.skillId)).toEqual([
      "new:funnel-skill",
      "s_domain",
      "s_not_in_catalog",
      "s_grill",
    ]);
  });

  it("publishes only catalog rows and never writes to skills", async () => {
    const client = mockClient(["s_domain", "s_grill"]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await publishWeek(client, "2026-W52", parseManifest(MANIFEST_WITH_METADATA));

    expect(skillsWrites(client)).toEqual([]);
    expect(client.calls.some((c) => /where slug/.test(c.sql))).toBe(false);
    const quads = insertedQuads(client);
    expect(quads.map((q) => q[1])).toEqual(["s_domain", "s_grill"]);
    expect(quads.map((q) => q[2])).toEqual([1, 2]);
    const warned = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(warned).toMatch(/new:funnel-skill/);
    expect(warned).toMatch(/s_not_in_catalog/);
    expect(client.calls.at(-1).sql).toBe("commit");
  });

  it("skips a pending skill named in the table", async () => {
    const md = MANIFEST_WITH_METADATA.replace("s_not_in_catalog", "s_pending");
    const client = mockClient(["s_domain", "s_grill"], ["s_pending"]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await publishWeek(client, "2026-W52", parseManifest(md));

    expect(insertedQuads(client).map((q) => q[1])).toEqual(["s_domain", "s_grill"]);
    expect(warn.mock.calls.map((c) => c.join(" ")).join("\n")).toMatch(/s_pending/);
  });

  it("publishes nothing and creates nothing when every row is new", async () => {
    const client = mockClient([]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await publishWeek(client, "2026-W52", parseManifest(MANIFEST_WITH_METADATA));

    expect(skillsWrites(client)).toEqual([]);
    expect(insertedQuads(client)).toEqual([]);
    expect(client.calls.at(-1).sql).toBe("rollback");
  });

  it("does not provision from a published manifest that carries a metadata block", async () => {
    const md = readFileSync(join(RANKINGS, "2026-W40.md"), "utf8");
    expect(md).toMatch(/## New Skills Metadata/);
    const parsed = parseManifest(md);
    const catalogIds = parsed.map((r) => r.skillId).filter((id) => !id.startsWith("new:"));
    const client = mockClient(catalogIds);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await publishWeek(client, "2026-W40", parsed);

    expect(skillsWrites(client)).toEqual([]);
    expect(insertedQuads(client).map((q) => q[1])).toEqual([...new Set(catalogIds)]);
    expect(warn.mock.calls.map((c) => c.join(" ")).join("\n")).toMatch(/new:ui-taste/);
  });
});

describe("parseManifest on published manifests", () => {
  const files = readdirSync(RANKINGS).filter((f) => /^2026-W(4\d|49)\.md$/.test(f));

  it("covers the W4x and W49 manifests", () => {
    expect(files).toContain("2026-W49.md");
    expect(files.length).toBeGreaterThanOrEqual(9);
  });

  for (const f of files) {
    it(`parses ${f} into a contiguous ranking`, () => {
      const parsed = parseManifest(readFileSync(join(RANKINGS, f), "utf8"));
      expect(parsed.length).toBeGreaterThan(0);
      expect(parsed.map((r) => r.position)).toEqual(parsed.map((_, i) => i + 1));
      for (const r of parsed) {
        expect(r.skillId).toMatch(/^[A-Za-z0-9_.:-]+$/);
        expect(Number.isFinite(r.score)).toBe(true);
      }
    });
  }

  it("reads W49 row ids in table order", () => {
    const parsed = parseManifest(readFileSync(join(RANKINGS, "2026-W49.md"), "utf8"));
    expect(parsed.slice(0, 3).map((r) => r.skillId)).toEqual([
      "seed_agent-browser",
      "s_1794220176427_a68l9",
      "s_1787864725814_i1qsw",
    ]);
  });
});

describe("parseManifest on the current scanner format", () => {
  it("reads board rows and skips held bullets", () => {
    const row = (position, id, title) => ({
      position,
      catalog: { id, title },
      entry: { score: 0.1 / position, contributions: [{ source: "github-stars", rank: position, value: 10 }] },
      evidence: { repo: "o/r", stars: 10, createdAt: "2025-01-01", installsPerStar: null, flags: [] },
    });
    const md = renderManifest(
      "2026-W52",
      [row(1, "s_a", "A"), row(2, "s_b", "B")],
      { used: [{ source: "github-stars", weight: 1, count: 2 }], dropped: [] },
      [],
      {
        held: [
          {
            entry: { repo: "x/held" },
            catalog: { id: "s_held", title: "Held", repo: "x/held" },
            reason: "paid platform",
          },
        ],
      },
    );
    expect(md).toMatch(/s_held/);
    expect(parseManifest(md).map((r) => r.skillId)).toEqual(["s_a", "s_b"]);
  });
});
