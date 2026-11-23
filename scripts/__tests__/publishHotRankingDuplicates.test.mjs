import { describe, it, expect, vi } from "vitest";
import { publishWeek, dedupeBySkillId } from "../publish-hot-ranking.mjs";

/**
 * W46 failed on merge with a duplicate key on skill_hot_rankings_pkey: the
 * manifest listed "AI Image Generation" once as the existing id and once as
 * new:ai-image-generation. Publish mapped both to the same id.
 */

const EXISTING = "s_1789427191904_if8we";

function mockClient({ existingBySlug = {}, approved }) {
  const calls = [];
  const query = vi.fn(async (sql, params = []) => {
    calls.push({ sql, params });
    if (/select id from public\.skills where slug/.test(sql)) {
      const id = existingBySlug[params[0]];
      return { rows: id ? [{ id }] : [] };
    }
    if (/select id from public\.skills where id = any/.test(sql)) {
      return { rows: params[0].filter((id) => approved.includes(id)).map((id) => ({ id })) };
    }
    return { rows: [] };
  });
  return { query, calls };
}

function w46Rows() {
  const rows = [
    { position: 1, skillId: EXISTING, score: 0.9 },
    { position: 2, skillId: "s_other_1", score: 0.8 },
    { position: 3, skillId: "new:ai-image-generation", score: 0.5 },
    { position: 4, skillId: "s_other_2", score: 0.4 },
  ];
  Object.defineProperty(rows, "newSkills", {
    value: [{ slug: "ai-image-generation", title: "AI Image Generation" }],
  });
  return rows;
}

describe("publishWeek", () => {
  it("inserts one row per skill id when a new: row resolves to an existing id", async () => {
    const client = mockClient({
      existingBySlug: { "ai-image-generation": EXISTING },
      approved: [EXISTING, "s_other_1", "s_other_2"],
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await publishWeek(client, "2026-W46", w46Rows());

    const insert = client.calls.find((c) => /insert into public\.skill_hot_rankings/.test(c.sql));
    expect(insert).toBeDefined();
    // params are flattened (week, skill_id, position, score) quadruples
    const quads = [];
    for (let i = 0; i < insert.params.length; i += 4) quads.push(insert.params.slice(i, i + 4));
    expect(quads.map((q) => q[1])).toEqual([EXISTING, "s_other_1", "s_other_2"]);
    expect(quads.map((q) => q[2])).toEqual([1, 2, 3]);
    expect(log).toHaveBeenCalledWith(`2026-W46: dropping duplicate ${EXISTING} at position 3`);
    expect(client.calls.at(-1).sql).toBe("commit");
    log.mockRestore();
  });
});

describe("dedupeBySkillId", () => {
  it("keeps the first row per id and reports the rest", () => {
    const { keep, dropped } = dedupeBySkillId([
      { position: 1, skillId: "a" },
      { position: 2, skillId: "b" },
      { position: 3, skillId: "a" },
    ]);
    expect(keep.map((r) => r.position)).toEqual([1, 2]);
    expect(dropped.map((r) => r.position)).toEqual([3]);
  });
});
