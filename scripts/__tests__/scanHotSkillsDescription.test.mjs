import { describe, it, expect, vi, afterEach } from "vitest";
import {
  fetchUpstreamSkillDescription,
  extractFrontmatterDescription,
  truncateDescription,
} from "../scan-hot-skills.mjs";

/**
 * The weekly scan copies the SKILL.md description into the public catalog.
 * Three weeks running, YAML block scalars were cut after their first line and
 * the entries needed a hand fix. These tests drive the real fetch path with a
 * stubbed SKILL.md body.
 */

const skillMd = (frontmatter) => `---\n${frontmatter}\n---\n\n# Body\n\nSome text.\n`;

async function describeFrom(md) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, text: async () => md })),
  );
  return fetchUpstreamSkillDescription("owner/repo", "slug", "Fallback");
}

afterEach(() => vi.unstubAllGlobals());

describe("description extraction", () => {
  it("reads a single-line plain value", async () => {
    expect(await describeFrom(skillMd("name: a\ndescription: Does a thing well."))).toBe(
      "Does a thing well.",
    );
  });

  it("strips double and single quotes", async () => {
    expect(await describeFrom(skillMd('description: "Quoted value here."'))).toBe(
      "Quoted value here.",
    );
    expect(await describeFrom(skillMd("description: 'It''s single quoted.'"))).toBe(
      "It's single quoted.",
    );
  });

  it.each([">", ">-"])("joins a folded %s block with spaces", async (indicator) => {
    const md = skillMd(
      `name: a\ndescription: ${indicator}\n  Generate music on RunComfy via the CLI and\n  route to the right model.\nlicense: MIT`,
    );
    expect(await describeFrom(md)).toBe(
      "Generate music on RunComfy via the CLI and route to the right model.",
    );
  });

  it("does not stop at a first line that ends mid-sentence", async () => {
    const md = skillMd(
      "description: >-\n  Edit existing video on RunComfy, this skill is a smart router that\n  picks the model for you.\nname: b",
    );
    expect(await describeFrom(md)).toBe(
      "Edit existing video on RunComfy, this skill is a smart router that picks the model for you.",
    );
  });

  it.each(["|", "|-"])("collapses a literal %s block to one line", async (indicator) => {
    const md = skillMd(`description: ${indicator}\n  First line.\n  Second line.\nname: c`);
    expect(await describeFrom(md)).toBe("First line. Second line.");
  });

  it("joins a plain multi-line scalar", async () => {
    const md = skillMd("description: Starts here and\n  continues on the next line.\nname: d");
    expect(await describeFrom(md)).toBe("Starts here and continues on the next line.");
  });

  it("handles CRLF line endings", async () => {
    const md = "---\r\ndescription: >\r\n  Windows line\r\n  endings.\r\nname: e\r\n---\r\nbody";
    expect(await describeFrom(md)).toBe("Windows line endings.");
  });

  it("ignores a description key outside the frontmatter", async () => {
    const md = "---\nname: f\n---\n\ndescription: not this one, it is in the body\n";
    expect(await describeFrom(md)).toBe("Fallback workflow and prompt instructions for Claude and AI coding agents.");
  });

  it("returns null without frontmatter", () => {
    expect(extractFrontmatterDescription("description: no fence\n")).toBeNull();
  });
});

describe("dash replacement", () => {
  it("turns a spaced em dash into a sentence break", async () => {
    const md = skillMd("description: Generate AI music on RunComfy via the `runcomfy` CLI — a smart router");
    expect(await describeFrom(md)).toBe(
      "Generate AI music on RunComfy via the `runcomfy` CLI. A smart router",
    );
  });

  it("turns a spaced en dash into a sentence break", async () => {
    expect(await describeFrom(skillMd("description: Fast – and small."))).toBe(
      "Fast. And small.",
    );
  });

  it("leaves no em or en dash behind, including unspaced and ranges", async () => {
    const out = await describeFrom(skillMd("description: Tools—for agents, 15–20 of them."));
    expect(out).toBe("Tools, for agents, 15-20 of them.");
    expect(out).not.toMatch(/[–—]/);
  });
});

describe("dash replacement edge cases", () => {
  it("keeps a unit range as a hyphenated range", async () => {
    const md = skillMd(
      "description: Generates premium 44.1 kHz stereo vocal tracks, 5 s\u20135 min, $0.0083/s",
    );
    expect(await describeFrom(md)).toBe(
      "Generates premium 44.1 kHz stereo vocal tracks, 5 s-5 min, $0.0083/s",
    );
  });

  it("leaves no dangling separator after a trailing dash", async () => {
    expect(await describeFrom(skillMd("description: Ends with dash \u2014"))).toBe(
      "Ends with dash",
    );
  });
});

describe("truncation", () => {
  it("keeps short text unchanged", () => {
    expect(truncateDescription("Short.")).toBe("Short.");
  });

  it("ends on a full sentence when one fits past the midpoint", () => {
    const text = `${"word ".repeat(40).trim()}. ${"tail ".repeat(30)}`;
    const out = truncateDescription(text);
    expect(out.length).toBeLessThanOrEqual(280);
    expect(out.endsWith(".")).toBe(true);
    expect(out.endsWith("...")).toBe(false);
  });

  it("cuts at a word boundary and adds an ellipsis otherwise", async () => {
    const long = "alpha ".repeat(80).trim();
    const out = await describeFrom(skillMd(`description: ${long}`));
    expect(out.length).toBeLessThanOrEqual(280);
    expect(out.endsWith("...")).toBe(true);
    expect(out.slice(0, -3).split(" ").every((w) => w === "alpha")).toBe(true);
  });

  it("never cuts mid-word with long words", () => {
    const out = truncateDescription("supercalifragilistic ".repeat(30).trim());
    expect(out.length).toBeLessThanOrEqual(280);
    expect(out.slice(0, -3).split(" ").every((w) => w === "supercalifragilistic")).toBe(true);
  });
});
