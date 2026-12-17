import { describe, it, expect } from "vitest";
import {
  assessInstallInflation,
  filterInflated,
  detectCommercialSignals,
  decideCommercialHold,
  weeklySignal,
  buildBoard,
  stripDashes,
  MAX_INSTALLS_PER_STAR,
  INSTALL_CLUSTER_TOLERANCE,
  type RepoMeta,
  type MergedEntry,
  type CatalogEntry,
} from "../hotMerge";

/**
 * Rule-based vetting for the weekly Hot board. The fixtures are the shapes
 * measured on the W50 scan: funnel repos whose skills.sh install counts are
 * thousands of times their GitHub stars, often in near-identical clusters,
 * next to genuine repos at roughly one install per star or fewer.
 */

const meta = (entries: Array<[string, number]>) =>
  new Map<string, RepoMeta>(entries.map(([repo, stars]) => [repo, { stars, createdAt: "2026-01-01T00:00:00Z" }]));

/** installs = all-time count (cluster rule); weekly = the ranked weekly signal (ratio rule). */
const item = (slug: string, repo: string | null, installs: number, weekly: number = installs) => ({
  slug,
  repo,
  installs,
  weekly,
});

describe("assessInstallInflation", () => {
  it("starts the installs-per-star threshold at 50", () => {
    expect(MAX_INSTALLS_PER_STAR).toBe(50);
    expect(INSTALL_CLUSTER_TOLERANCE).toBe(0.005);
  });

  it("flags a repo whose weekly installs per star exceed the threshold", () => {
    // designed-by-ai/skills measured ~2,300 weekly installs per star on W50.
    const result = assessInstallInflation(
      [item("design", "designed-by-ai/skills", 2_000_000, 150_000)],
      meta([["designed-by-ai/skills", 66]])
    );
    const r = result.get("designed-by-ai/skills")!;
    expect(r.installsPerStar).toBeCloseTo(150_000 / 66, 5);
    expect(r.flags).toContain("installs-per-star");
  });

  it("measures the weekly signal, not the all-time count", () => {
    // mattpocock/skills on W51: ~37M all-time installs (106 per star) but
    // only ~1.2M this week (3.4 per star). The board ranks the week.
    const result = assessInstallInflation(
      [item("tdd", "mattpocock/skills", 37_000_000, 1_200_000)],
      meta([["mattpocock/skills", 350_000]])
    );
    expect(result.get("mattpocock/skills")!.installsPerStar).toBeCloseTo(3.43, 2);
    expect(result.get("mattpocock/skills")!.flags).toEqual([]);
  });

  it("sums every skill of a repo before dividing by its stars", () => {
    const result = assessInstallInflation(
      [item("a", "o/r", 30), item("b", "o/r", 31)],
      meta([["o/r", 1]])
    );
    expect(result.get("o/r")!.installsPerStar).toBe(61);
    expect(result.get("o/r")!.flags).toContain("installs-per-star");
  });

  it("passes genuine repos at a few weekly installs per star", () => {
    // W51: heygen-com/hyperframes 6.8, mattpocock/skills 3.4,
    // vercel-labs/skills 3.0, anthropics/skills 0.65.
    const result = assessInstallInflation(
      [
        item("hyperframes", "heygen-com/hyperframes", 20_000_000, 740_000),
        item("find-skills", "vercel-labs/skills", 4_800_000, 130_000),
        item("pdf", "anthropics/skills", 1_000_000, 135_000),
      ],
      meta([
        ["heygen-com/hyperframes", 109_000],
        ["vercel-labs/skills", 44_000],
        ["anthropics/skills", 209_000],
      ])
    );
    for (const repo of ["heygen-com/hyperframes", "vercel-labs/skills", "anthropics/skills"]) {
      expect(result.get(repo)!.flags).toEqual([]);
    }
  });

  it("marks sibling install counts within 0.5% as a cluster", () => {
    // gencraft-labs/skills: 102,802 and 102,805.
    const result = assessInstallInflation(
      [item("a", "gencraft-labs/skills", 102_802, 1), item("b", "gencraft-labs/skills", 102_805, 1)],
      meta([["gencraft-labs/skills", 1_000_000]])
    );
    expect(result.get("gencraft-labs/skills")!.cluster).toBe(true);
  });

  it("records a cluster as evidence only: it does not flag the repo on its own", () => {
    // `npx skills add <repo>` installs every sibling at once, so genuine
    // collections cluster too (mattpocock/skills had 11 such pairs on W51).
    const result = assessInstallInflation(
      [item("a", "o/r", 50_000, 10), item("b", "o/r", 50_010, 10)],
      meta([["o/r", 100_000]])
    );
    expect(result.get("o/r")!.cluster).toBe(true);
    expect(result.get("o/r")!.flags).toEqual([]);
  });

  it("catches a scripted cluster like 101-skills/superpowers through its ratio", () => {
    const result = assessInstallInflation(
      [
        item("a", "101-skills/superpowers", 201_100, 40_000),
        item("b", "101-skills/superpowers", 201_150, 40_000),
        item("c", "101-skills/superpowers", 201_205, 40_000),
        item("d", "101-skills/superpowers", 201_180, 40_000),
      ],
      meta([["101-skills/superpowers", 44]])
    );
    const r = result.get("101-skills/superpowers")!;
    expect(r.flags).toEqual(["installs-per-star"]);
    expect(r.cluster).toBe(true);
  });

  it("does not call skills 1% apart a cluster", () => {
    const result = assessInstallInflation(
      [item("a", "o/r", 100_000), item("b", "o/r", 101_000)],
      meta([["o/r", 1_000_000]])
    );
    expect(result.get("o/r")!.cluster).toBe(false);
  });

  it("does not call coincidences between tiny install counts a cluster", () => {
    const result = assessInstallInflation(
      [item("a", "o/r", 12), item("b", "o/r", 12)],
      meta([["o/r", 100]])
    );
    expect(result.get("o/r")!.cluster).toBe(false);
  });

  it("treats missing star data as flagged, never as a pass", () => {
    const result = assessInstallInflation([item("a", "o/missing", 10)], meta([]));
    const r = result.get("o/missing")!;
    expect(r.flags).toEqual(["no-star-data"]);
    expect(r.stars).toBeNull();
    expect(r.installsPerStar).toBeNull();
  });

  it("flags an entry with no repo at all as missing star data", () => {
    const result = assessInstallInflation([item("a", null, 10)], meta([]));
    expect(result.get("")!.flags).toEqual(["no-star-data"]);
  });

  it("flags a zero-star repo with installs as inflated rather than dividing by zero", () => {
    const result = assessInstallInflation([item("a", "o/r", 500)], meta([["o/r", 0]]));
    expect(result.get("o/r")!.flags).toContain("installs-per-star");
    expect(Number.isFinite(result.get("o/r")!.installsPerStar!)).toBe(false);
  });
});

describe("weeklySignal: the no-baseline path", () => {
  it("diffs against the baseline when there is one, for both ranking and ratio", () => {
    expect(weeklySignal({ installs: 1_500, change: 40 }, 1_000)).toEqual({ value: 500, weekly: 500, fallback: false });
  });

  it("ranks a no-baseline entry on its daily change but scales the ratio to a week", () => {
    expect(weeklySignal({ installs: 9_000, change: 300 }, undefined)).toEqual({
      value: 300,
      weekly: 2_100,
      fallback: true,
    });
  });

  it("never goes negative", () => {
    expect(weeklySignal({ installs: 10, change: -5 }, undefined)).toEqual({ value: 0, weekly: 0, fallback: true });
    expect(weeklySignal({ installs: 10, change: null }, 50)).toEqual({ value: 0, weekly: 0, fallback: false });
  });

  it("flags a first-week repo at 60 to 350 weekly installs per star", () => {
    // Daily change 10 to 50 per star looks like 10 to 50 "per week" unscaled,
    // which would pass the threshold of 50.
    for (const dailyPerStar of [10, 30, 50]) {
      const stars = 100;
      const s1 = weeklySignal({ installs: 1, change: dailyPerStar * stars }, undefined);
      const result = assessInstallInflation(
        [{ slug: "a", repo: "new/repo", installs: 1, weekly: s1.weekly }],
        meta([["new/repo", stars]])
      );
      expect(result.get("new/repo")!.installsPerStar).toBe(dailyPerStar * 7);
      expect(result.get("new/repo")!.flags).toContain("installs-per-star");
    }
  });

  it("does not mix daily and weekly units within one repo", () => {
    // One sibling with a baseline (700 this week), one without (100/day).
    const a = weeklySignal({ installs: 1_700, change: 100 }, 1_000);
    const b = weeklySignal({ installs: 5_000, change: 100 }, undefined);
    const result = assessInstallInflation(
      [
        { slug: "a", repo: "o/r", installs: 1_700, weekly: a.weekly },
        { slug: "b", repo: "o/r", installs: 5_000, weekly: b.weekly },
      ],
      meta([["o/r", 100]])
    );
    expect(result.get("o/r")!.weekly).toBe(1_400);
    expect(result.get("o/r")!.installsPerStar).toBe(14);
  });
});

describe("filterInflated", () => {
  it("drops entries of flagged repos, counts each rule, and keeps cluster-only repos", () => {
    const assessment = assessInstallInflation(
      [
        item("a", "funnel/x", 100_000),
        item("b", "cluster/y", 50_000, 10),
        item("c", "cluster/y", 50_010, 10),
        item("d", "gone/z", 10),
        item("e", "good/w", 100),
      ],
      meta([
        ["funnel/x", 10],
        ["cluster/y", 1_000_000],
        ["good/w", 1_000],
      ])
    );
    const entries = [
      { slug: "a", repo: "funnel/x", value: 5 },
      { slug: "b", repo: "cluster/y", value: 4 },
      { slug: "d", repo: "gone/z", value: 3 },
      { slug: "e", repo: "good/w", value: 2 },
    ];
    const { kept, dropped, counts } = filterInflated(entries, assessment);
    expect(kept.map((e) => e.slug)).toEqual(["b", "e"]);
    expect(dropped.map((d) => d.entry.slug)).toEqual(["a", "d"]);
    expect(counts).toEqual({ "installs-per-star": 1, "no-star-data": 1 });
  });

  it("drops an entry whose repo was never assessed", () => {
    const { kept, counts } = filterInflated([{ slug: "a", repo: "o/r", value: 1 }], new Map());
    expect(kept).toEqual([]);
    expect(counts["no-star-data"]).toBe(1);
  });
});

describe("detectCommercialSignals", () => {
  const flags = (text: string) => detectCommercialSignals(text).map((s) => s.flag);

  it("finds UTM parameters", () => {
    expect(flags("Try it at https://example.com/app?utm_source=github&utm_medium=skill")).toContain("utm");
  });

  it("finds credits", () => {
    expect(flags("New accounts get 100 free credits to start generating.")).toContain("credits");
  });

  it("does not read an acknowledgements heading as credits", () => {
    expect(flags("## Credits\n\nThanks to the community.")).not.toContain("credits");
    expect(flags("Credits to @someone for the original idea.")).not.toContain("credits");
  });

  it("finds an API key requirement for a hosted service", () => {
    expect(flags("Get your API key at https://app.example.com/keys and export EXAMPLE_API_KEY.")).toContain(
      "api-key"
    );
  });

  it("does not read a newsletter, a model-provider key or a skill named signup as commercial", () => {
    // False positives measured on the W51 dry run: mattpocock/skills links a
    // newsletter, wshobson/agents reads ANTHROPIC_API_KEY, and
    // coreyhaines31/marketingskills lists a skill called "signup".
    expect(flags("[Sign Up To The Newsletter](https://www.aihero.dev/newsletter)")).toEqual([]);
    expect(flags("Model calls use ANTHROPIC_API_KEY when it is set.")).toEqual([]);
    expect(flags("export OPENAI_API_KEY=sk-...")).toEqual([]);
    // google/agents-cli: a placeholder secret in a deploy example.
    expect(flags('gcloud secrets create MY_API_KEY --project="$PROJECT_ID"')).toEqual([]);
    expect(flags("<b>CRO</b><br/>cro<br/>signup<br/>onboarding")).toEqual([]);
  });

  it("finds 'requires an API key' phrasing for a hosted service", () => {
    expect(flags("This skill requires an API key from fal.ai.")).toContain("api-key");
    expect(flags("Requires a RunComfy API key.")).toContain("api-key");
    expect(flags("You need your API key before the first run.")).toContain("api-key");
  });

  it("finds a vendor env var that points at a hosted signup", () => {
    expect(flags("export RUNCOMFY_API_KEY=... (get one at https://www.runcomfy.com/dashboard)")).toContain("api-key");
    expect(flags("Sign up, then set INFSH_API_KEY in your shell.")).toContain("api-key");
  });

  it("does not flag a vendor env var with no signup or URL, or a model-provider requirement", () => {
    expect(flags("export SERPER_API_KEY=xxx")).toEqual([]);
    expect(flags("Requires an Anthropic API key.")).toEqual([]);
    expect(flags("Set OPENAI_API_KEY from https://platform.openai.com/api-keys")).toEqual([]);
    expect(flags('Store YOUR_API_KEY at https://example.com/docs as a secret')).toEqual([]);
  });

  it("finds an account signup", () => {
    expect(flags('<a href="https://app.example.so/signup"><b>Sign up free</b></a>')).toContain("signup");
    expect(flags("Sign up for a free account at example.com to use this skill.")).toContain("signup");
    expect(flags("First, create an account on the dashboard.")).toContain("signup");
  });

  it("returns nothing for a plain prompt skill", () => {
    expect(
      detectCommercialSignals(
        "---\nname: tdd\ndescription: Red, green, refactor.\n---\n\nWrite the failing test first."
      )
    ).toEqual([]);
  });

  it("returns short evidence for each flag", () => {
    const [signal] = detectCommercialSignals("Buy 500 credits now");
    expect(signal.flag).toBe("credits");
    expect(signal.evidence.length).toBeLessThanOrEqual(80);
    expect(signal.evidence).toContain("credits");
  });

  it("keeps evidence free of table pipes and newlines", () => {
    const [signal] = detectCommercialSignals("a | b | 500 credits | c\nnext line");
    expect(signal.evidence).not.toMatch(/[|\n]/);
  });
});

describe("decideCommercialHold", () => {
  const ok = (text: string) => ({ state: "ok" as const, text });
  const absent = { state: "absent" as const };
  const error = (detail: string) => ({ state: "error" as const, detail });

  it("clears a row whose docs were read and are clean", () => {
    expect(decideCommercialHold({ readme: ok("# tdd"), skillMd: ok("Write the test first.") })).toBeNull();
  });

  it("clears a row when only one doc exists and it is clean (404 means absent)", () => {
    expect(decideCommercialHold({ readme: ok("# tdd"), skillMd: absent })).toBeNull();
  });

  it("holds a row with signals and names the doc", () => {
    expect(decideCommercialHold({ readme: ok("Get 100 free credits"), skillMd: absent })).toMatch(
      /^credits in README: /
    );
  });

  for (const [label, detail] of [
    ["403", "HTTP 403"],
    ["5xx", "HTTP 502"],
    ["timeout", "timeout"],
  ]) {
    it(`holds a row as unchecked when the README fetch fails with ${label}`, () => {
      const reason = decideCommercialHold({ readme: error(detail), skillMd: ok("clean") });
      expect(reason).toBe(`could not be checked: README ${detail}`);
    });

    it(`holds a row as unchecked when the SKILL.md fetch fails with ${label}`, () => {
      const reason = decideCommercialHold({ readme: ok("clean"), skillMd: error(detail) });
      expect(reason).toBe(`could not be checked: SKILL.md ${detail}`);
    });
  }

  it("reports a failed fetch even when the other doc carries signals", () => {
    const reason = decideCommercialHold({ readme: error("HTTP 403"), skillMd: ok("Sign up for free at x.com") })!;
    expect(reason).toContain("could not be checked: README HTTP 403");
    expect(reason).toContain("signup in SKILL.md");
  });

  it("holds a row when neither doc exists", () => {
    expect(decideCommercialHold({ readme: absent, skillMd: absent })).toBe("no README or SKILL.md found");
  });
});

describe("buildBoard: catalog-only, with held rows", () => {
  const ranked: MergedEntry[] = Array.from({ length: 8 }, (_, i) => ({
    key: `o${i}/r#s${i}`,
    slug: `s${i}`,
    repo: `o${i}/r`,
    score: 1 / (i + 1),
    contributions: [],
  }));
  const catalog: CatalogEntry[] = ranked
    .filter((_, i) => i !== 1) // s1 is not in the catalog
    .map((e) => ({ id: `id-${e.slug}`, slug: e.slug, title: e.slug, repo: e.repo }));

  it("never puts a skill the catalog does not carry on the board", () => {
    const result = buildBoard(ranked, catalog);
    expect(result.board!.map((b) => b.entry.slug)).not.toContain("s1");
    expect(result.board!.every((b) => !b.isNew)).toBe(true);
    expect(result.unmatched.map((e) => e.slug)).toEqual(["s1"]);
  });

  it("keeps held rows off the board and reports them with the reason", () => {
    const held = new Map([["o2/r#s2", "credits: 100 free credits"]]);
    const result = buildBoard(ranked, catalog, { held });
    expect(result.board!.map((b) => b.entry.slug)).toEqual(["s0", "s3", "s4", "s5", "s6", "s7"]);
    expect(result.held).toHaveLength(1);
    expect(result.held[0].catalog.id).toBe("id-s2");
    expect(result.held[0].reason).toBe("credits: 100 free credits");
  });

  it("renumbers positions after a held row", () => {
    const held = new Map([["o0/r#s0", "utm"]]);
    const result = buildBoard(ranked, catalog, { held });
    expect(result.board!.map((b) => b.position)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("proposes nothing when holds push the board under the floor", () => {
    const held = new Map(ranked.slice(0, 4).map((e) => [e.key, "signup"]));
    const result = buildBoard(ranked, catalog, { held });
    expect(result.board).toBeNull();
    expect(result.held.length).toBeGreaterThan(0);
  });
});

describe("stripDashes", () => {
  it("replaces em and en dashes with plain separators", () => {
    const out = stripDashes("Hotteste globalt — 2026-W51, pages 1–3");
    expect(out).not.toMatch(/[–—]/);
    expect(out).toBe("Hotteste globalt - 2026-W51, pages 1-3");
  });
});
