// Merging several external rankings into one weekly Hot ordering.
//
// This module is deliberately import-free: scripts/scan-hot-skills.mjs loads it
// directly through Node's built-in TypeScript type stripping, and Node's ESM
// resolver would not follow an extensionless relative import from it. Same
// split as src/lib/epochId.ts and src/lib/githubDocSource.ts.
//
// Everything here is pure. Fetching lives in the script, so the part that
// decides what the board says is testable without a network.

/** One entry as a single source ranks it. */
export interface SourceEntry {
  /** Skill name as the source knows it (e.g. "find-skills"). */
  slug: string;
  /** Owning repo as "owner/name", lowercased, or null when the source has none. */
  repo: string | null;
  /**
   * Source-native magnitude, higher is better: weekly install delta, weekly
   * star delta, HN points. Only its ORDER is used (see rankEntries) — the
   * magnitudes are never compared across sources, because installs and
   * upvotes are not the same unit and pretending otherwise is how a merged
   * ranking starts quietly meaning nothing.
   */
  value: number;
  url?: string;
}

/** What one adapter returned, or why it returned nothing. */
export interface SourceResult {
  /** Stable id, e.g. "skills.sh". Appears in the manifest and the PR body. */
  source: string;
  /** Relative influence before redistribution. */
  weight: number;
  entries: SourceEntry[];
  /** Set when the adapter failed. `entries` must then be empty. */
  error?: string;
}

export interface MergedEntry {
  key: string;
  slug: string;
  repo: string | null;
  url?: string;
  /** Fused score, higher is better. Not a percentage and not comparable across runs. */
  score: number;
  /** Per-source rank (1-based) for everything that ranked this entry. */
  contributions: Array<{ source: string; rank: number; value: number }>;
}

export interface MergeReport {
  ranked: MergedEntry[];
  /** Sources that contributed, with the weight actually applied after redistribution. */
  used: Array<{ source: string; weight: number; count: number }>;
  /** Sources that returned nothing, with the reason. Surfaced in the PR body. */
  dropped: Array<{ source: string; reason: string }>;
}

/**
 * Reciprocal-rank-fusion damping constant.
 *
 * Standard RRF uses 60, which is tuned for search result lists thousands long
 * and deliberately flattens the top. Our lists are tens of entries, where 60
 * would make positions 1 and 10 nearly indistinguishable and the merge would
 * amount to "appeared in several lists at all". 10 keeps the top of each list
 * meaningfully ahead of its tail at this size.
 */
export const RRF_K = 10;

/** "owner/name" from a GitHub URL, lowercased, or null when it is not one. */
export function normalizeRepo(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s?#]+)/i.exec(url.trim());
  if (!match) return null;
  const owner = match[1].toLowerCase();
  const name = match[2].toLowerCase().replace(/\.git$/, "");
  if (!owner || !name) return null;
  return `${owner}/${name}`;
}

/**
 * Identity for an entry across sources.
 *
 * Repo-qualified where a repo is known, because a repo can hold many skills:
 * `anthropics/skills` alone would collapse a whole collection into one entry.
 * Bare slug otherwise, which is how Hacker News entries join — they carry a
 * story, not a repo.
 */
export function entryKey(entry: { slug: string; repo: string | null }): string {
  const slug = entry.slug.trim().toLowerCase();
  return entry.repo ? `${entry.repo}#${slug}` : slug;
}

/**
 * Order one source's entries by value, descending, deterministically.
 *
 * Ties break on key ascending rather than on input order, so two runs over the
 * same data produce byte-identical output even if the source reordered equal
 * values between calls. Equal values are common: install counts round, and
 * plenty of entries share a star delta of zero.
 */
export function rankEntries(entries: SourceEntry[]): Array<SourceEntry & { rank: number }> {
  return [...entries]
    .sort((a, b) => {
      if (b.value !== a.value) return b.value - a.value;
      return entryKey(a).localeCompare(entryKey(b));
    })
    .map((entry, index) => ({ ...entry, rank: index + 1 }));
}

/**
 * Fuse the sources into one ordering.
 *
 * Weighted reciprocal rank fusion: an entry scores `weight / (RRF_K + rank)`
 * from each source that ranked it, summed. Rank rather than raw value, because
 * the values are in incompatible units.
 *
 * Failed sources are dropped and their weight is redistributed proportionally
 * across the survivors, so a run with two live sources is still a full-strength
 * ranking of those two rather than a ranking silently scaled down by a third.
 * The drop is reported, never swallowed: a board quietly running on one source
 * is exactly the failure this whole feature exists to stop repeating.
 */
export function mergeSources(results: SourceResult[]): MergeReport {
  const dropped: Array<{ source: string; reason: string }> = [];
  const live: SourceResult[] = [];

  for (const result of results) {
    if (result.error) {
      dropped.push({ source: result.source, reason: result.error });
    } else if (result.entries.length === 0) {
      dropped.push({ source: result.source, reason: "returned no entries" });
    } else {
      live.push(result);
    }
  }

  if (live.length === 0) {
    return { ranked: [], used: [], dropped };
  }

  const totalWeight = live.reduce((sum, r) => sum + r.weight, 0);
  // Guard against a caller passing all-zero weights: fall back to equal shares
  // rather than dividing by zero and emitting NaN scores.
  const share = (result: SourceResult) =>
    totalWeight > 0 ? result.weight / totalWeight : 1 / live.length;

  const merged = new Map<string, MergedEntry>();

  for (const result of live) {
    const weight = share(result);
    for (const entry of rankEntries(result.entries)) {
      const key = entryKey(entry);
      const existing = merged.get(key);
      const points = weight / (RRF_K + entry.rank);
      if (existing) {
        existing.score += points;
        existing.contributions.push({ source: result.source, rank: entry.rank, value: entry.value });
        // Keep the first non-empty url and repo we saw, so the manifest links
        // somewhere even when a later source knows less about the entry.
        if (!existing.url && entry.url) existing.url = entry.url;
        if (!existing.repo && entry.repo) existing.repo = entry.repo;
      } else {
        merged.set(key, {
          key,
          slug: entry.slug,
          repo: entry.repo,
          url: entry.url,
          score: points,
          contributions: [{ source: result.source, rank: entry.rank, value: entry.value }],
        });
      }
    }
  }

  const ranked = [...merged.values()].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.key.localeCompare(b.key);
  });

  return {
    ranked,
    used: live.map((r) => ({ source: r.source, weight: share(r), count: r.entries.length })),
    dropped,
  };
}

/**
 * Infer the best taxonomy topic from slug, description, and repo keywords.
 */
export function inferSkillCategory(
  slug: string,
  description: string = "",
  repo: string = ""
): string {
  const text = `${slug} ${description} ${repo}`.toLowerCase();

  if (/\b(gdpr|privacy|cookie|compliance|security|auth|governance|legal|policy|audit)\b/.test(text)) {
    return "compliance";
  }
  if (/\b(design|ui[/-]ux|palette|theme|aesthetic|layout|tailwind|styling|figma|css|font|canvas)\b/.test(text)) {
    return "design-ux";
  }
  if (/\b(frontend|react|vue|svelte|nextjs|component|animation|framer|browser|web-design)\b/.test(text)) {
    return "frontend-ui";
  }
  if (/\b(db|database|sql|postgres|supabase|neon|redis|api|orm|query|storage|mongo|backend)\b/.test(text)) {
    return "backend-data";
  }
  if (/\b(seo|marketing|growth|content|copy|copywriting|social|reddit|youtube|video|music|email|sales|outreach|media|brand)\b/.test(text)) {
    return "growth-content";
  }
  if (/\b(research|scraper|scrape|crawl|search|finance|pubmed|property|weather|travel|news)\b/.test(text)) {
    return "domain-data";
  }
  if (/\b(cli|terminal|shell|bash|git|command|tmux|zsh|prompt)\b/.test(text)) {
    return "cli";
  }
  return "fullstack-devops";
}

/** Convert a kebab-case slug into a clean title. */
export function slugToTitle(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => {
      const lower = word.toLowerCase();
      if (["ai", "ui", "ux", "seo", "geo", "db", "api", "cli", "pr", "tdd", "hn"].includes(lower)) {
        return lower.toUpperCase();
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(" ");
}

/** A catalog row, reduced to what matching needs. */
export interface CatalogEntry {
  id: string;
  slug: string;
  title: string;
  repo: string | null;
  isNew?: boolean;
  category?: string;
  description?: string;
  githubUrl?: string;
  source?: string;
  vibeCoder?: string;
  tags?: string[];
}

export interface MatchReport {
  /** Merged entries paired with the catalog row they name, in ranking order. */
  matched: Array<{ entry: MergedEntry; catalog: CatalogEntry }>;
  /** Ranked entries the catalog does not carry. */
  unmatched: MergedEntry[];
}

/**
 * Pair merged entries with catalog rows.
 *
 * Two passes, strictest first:
 *   1. repo + slug — the only unambiguous key when a repo holds many skills.
 *   2. slug alone, and only when exactly one catalog row has that slug.
 */
export function matchToCatalog(ranked: MergedEntry[], catalog: CatalogEntry[]): MatchReport {
  const byRepoSlug = new Map<string, CatalogEntry>();
  const bySlug = new Map<string, CatalogEntry[]>();

  for (const row of catalog) {
    for (const name of [row.slug, row.title]) {
      const slug = name?.trim().toLowerCase();
      if (!slug) continue;
      if (row.repo) {
        const key = `${row.repo}#${slug}`;
        if (!byRepoSlug.has(key)) byRepoSlug.set(key, row);
      }
      const list = bySlug.get(slug);
      if (list) {
        if (!list.some((r) => r.id === row.id)) list.push(row);
      } else {
        bySlug.set(slug, [row]);
      }
    }
  }

  const matched: MatchReport["matched"] = [];
  const unmatched: MergedEntry[] = [];
  const claimed = new Set<string>();

  for (const entry of ranked) {
    const slug = entry.slug.trim().toLowerCase();
    let hit: CatalogEntry | undefined;

    if (entry.repo) hit = byRepoSlug.get(`${entry.repo}#${slug}`);
    if (!hit) {
      const candidates = bySlug.get(slug);
      // Exactly one, or the slug is ambiguous and we decline to guess.
      if (candidates && candidates.length === 1) hit = candidates[0];
    }

    // One catalog row can only occupy one position.
    if (hit && !claimed.has(hit.id)) {
      claimed.add(hit.id);
      matched.push({ entry, catalog: hit });
    } else if (!hit) {
      unmatched.push(entry);
    }
  }

  return { matched, unmatched };
}

/**
 * Auto-provision a new catalog entry structure for a trending skill not in the catalog.
 */
export function provisionNewSkill(entry: MergedEntry, customDescription?: string): CatalogEntry {
  const title = slugToTitle(entry.slug);
  const category = inferSkillCategory(entry.slug, "", entry.repo ?? undefined);
  const repoOwner = entry.repo ? entry.repo.split("/")[0] : "Community";
  const githubUrl = entry.repo ? `https://github.com/${entry.repo}` : entry.url;
  const source = entry.url || (entry.repo ? `https://github.com/${entry.repo}` : "skills.sh");
  const description =
    customDescription?.trim() ||
    `${title} workflow and prompt instructions for Claude and AI coding agents.`;

  return {
    id: `new:${entry.slug}`,
    slug: entry.slug,
    title,
    repo: entry.repo,
    isNew: true,
    category,
    description,
    githubUrl,
    source,
    vibeCoder: repoOwner,
    tags: [entry.slug, category, "hot"],
  };
}

/**
 * Known tools and patterns that are NOT pure Claude/LLM prompt & workflow skills.
 *
 * Excludes:
 * 1. Platform-locked tools requiring external compute or proprietary servers (RunComfy, ComfyUI, StablyAI).
 * 2. Standalone OS CLI binaries, daemons, terminal apps (Orca CLI, Traceknot, Tmux).
 * 3. Build systems, bundlers, compilers, infra toolchains (Turborepo, Webpack, Vite plugins).
 * 4. Cloud provider / hosting deploy CLIs (Vercel Optimize/deploy CLI wrappers).
 * 5. Proprietary enterprise office suites (Lark).
 */
export const NON_LLM_TOOL_PATTERNS = [
  /genmedia-labs/i,
  /runcomfy/i,
  /comfyui/i,
  /stablyai/i,
  /skills-101/i,
  /inference\.sh/i,
  /infsh/i,
  /orca(-cli)?\b/i,
  /traceknot/i,
  /turborepo/i,
  /vercel-optimize/i,
  /\blark[-_]/i,
  /\b(tmux|daemon|webpack|vite-plugin|rollup)\b/i,
];

export const PLATFORM_LOCKED_PATTERNS = NON_LLM_TOOL_PATTERNS;

/**
 * Returns true if the entry is a pure LLM skill (prompts, markdown instructions,
 * agent personas, workflow loops) workable directly by Claude without external CLI binaries.
 */
export function isPureLlmSkill(entry: { slug?: string; repo?: string | null; url?: string; title?: string }): boolean {
  const text = `${entry.slug ?? ""} ${entry.repo ?? ""} ${entry.url ?? ""} ${entry.title ?? ""}`.toLowerCase();
  return !NON_LLM_TOOL_PATTERNS.some((pattern) => pattern.test(text));
}

export function isPlatformLocked(entry: { slug?: string; repo?: string | null; url?: string }): boolean {
  return !isPureLlmSkill(entry);
}

/** Fewer ranked entries than this and no ranking is proposed at all. */
export const MIN_BOARD_SIZE = 5;
/**
 * More than this and the tail is cut.
 */
export const MAX_BOARD_SIZE = 20;

/** Max skills from a single repo / creator on the board to guarantee creator diversity. */
export const MAX_SKILLS_PER_AUTHOR = 6;

export interface BoardItem {
  position: number;
  catalog: CatalogEntry;
  entry: MergedEntry;
  /** Always false: the board is catalog-only. Kept so existing readers do not break. */
  isNew: boolean;
}

/** A catalog row the vetting kept off the board, for the owner to decide on. */
export interface HeldItem {
  catalog: CatalogEntry;
  entry: MergedEntry;
  reason: string;
}

export interface BoardResult {
  /** The board, or null when the floor was not met. */
  board: BoardItem[] | null;
  /** Never populated any more; see buildBoard. */
  newSkills: CatalogEntry[];
  /** Rows that would have made the board but are held for owner review. */
  held: HeldItem[];
  /** Ranked entries the catalog does not carry. Candidates for normal submission review only. */
  unmatched: MergedEntry[];
  reason?: string;
}

export interface BuildBoardOptions {
  /** entry key -> reason. A held entry never reaches the board. */
  held?: Map<string, string>;
}

/**
 * Build the Hot board from the ranked entries and the existing catalog.
 *
 * Catalog-only: an entry the catalog does not carry is never placed on the
 * board and never provisioned into the catalog from here. It is returned in
 * `unmatched` so the manifest can point it at normal submission review. The
 * W47 to W51 boards showed why: a ranking merge is not a review, and
 * provisioning from it let paid-platform funnels straight into the catalog.
 *
 * Entries in `options.held` are skipped and reported in `held` with their
 * reason. Excludes non-LLM tools and caps skills per repo at
 * MAX_SKILLS_PER_AUTHOR.
 */
export function buildBoard(
  rankedOrMatched: MergedEntry[] | MatchReport["matched"],
  catalog?: CatalogEntry[],
  options: BuildBoardOptions = {}
): BoardResult {
  const holds = options.held ?? new Map<string, string>();

  let matched: MatchReport["matched"];
  let unmatched: MergedEntry[] = [];
  if (Array.isArray(rankedOrMatched) && rankedOrMatched.length > 0 && "catalog" in rankedOrMatched[0]) {
    matched = rankedOrMatched as MatchReport["matched"];
  } else {
    const report = matchToCatalog((rankedOrMatched as MergedEntry[]) ?? [], catalog ?? []);
    matched = report.matched;
    unmatched = report.unmatched;
  }

  const board: BoardItem[] = [];
  const held: HeldItem[] = [];
  const authorCounts = new Map<string, number>();

  for (const { entry, catalog: row } of matched) {
    if (board.length >= MAX_BOARD_SIZE) break;
    if (!isPureLlmSkill(entry)) continue;

    const authorKey = (entry.repo || row.repo || row.vibeCoder || entry.slug).toLowerCase();
    const count = authorCounts.get(authorKey) || 0;
    if (count >= MAX_SKILLS_PER_AUTHOR) continue;

    const reason = holds.get(entry.key);
    if (reason !== undefined) {
      held.push({ catalog: row, entry, reason });
      continue;
    }

    authorCounts.set(authorKey, count + 1);
    board.push({ position: board.length + 1, catalog: row, entry, isNew: false });
  }

  if (board.length < MIN_BOARD_SIZE) {
    return {
      board: null,
      newSkills: [],
      held,
      unmatched,
      reason: `only ${board.length} board entries after vetting, floor is ${MIN_BOARD_SIZE}`,
    };
  }

  return { board, newSkills: [], held, unmatched };
}

// --- vetting ---------------------------------------------------------------

/**
 * Weekly skills.sh installs per GitHub star above which a repo's skills.sh
 * signal is ignored. Weekly, because that is the signal the board ranks; the
 * all-time count punishes old, large collections for having existed. Measured
 * on W50/W51: genuine repos sit at 0.2 to 7 (anthropics/skills 0.65,
 * mattpocock/skills 3.4, vercel-labs/skills 3.0, heygen-com/hyperframes 6.8);
 * the paid-platform funnels sat at 2,300 (designed-by-ai) to 20,500
 * (gencraft-labs). 50 leaves an order of magnitude of headroom on both sides.
 */
export const MAX_INSTALLS_PER_STAR = 50;

/**
 * Two skills from one repo whose all-time install counts sit within this
 * fraction of each other form a cluster (W50: 102,802 / 102,805, and four
 * skills between 201,100 and 201,205).
 *
 * EVIDENCE ONLY. A cluster is reported but does not drop a signal by itself:
 * `npx skills add <repo>` installs every sibling at once, so genuine
 * collections cluster as tightly as scripted ones (W51: mattpocock/skills had
 * 11 such pairs, coreyhaines31/marketingskills 12). Every scripted cluster seen
 * so far is also far past MAX_INSTALLS_PER_STAR, which is what drops it.
 */
export const INSTALL_CLUSTER_TOLERANCE = 0.005;

/**
 * Below this many installs the cluster check does not apply. At 12 installs two
 * skills are "0% apart" by coincidence.
 */
export const INSTALL_CLUSTER_MIN_INSTALLS = 1000;

/**
 * One skills.sh entry's signal for the week.
 *
 * `value` is what the ranking uses: the weekly install delta against our own
 * baseline, or skills.sh's day-over-day `change` when there is no baseline yet
 * (the first week a skill appears), so a newcomer is not scored zero.
 *
 * `weekly` is what the inflation ratio uses, always in weekly units: the same
 * delta, or the daily change times 7. Dividing an unscaled daily figure by
 * stars would let a first-week funnel through at up to 7x the threshold, and a
 * repo mixing both kinds of sibling would sum two units.
 */
export function weeklySignal(
  item: { installs: number; change: number | null | undefined },
  previous: number | undefined
): { value: number; weekly: number; fallback: boolean } {
  if (previous === undefined) {
    const daily = Math.max(0, Number(item.change) || 0);
    return { value: daily, weekly: daily * 7, fallback: true };
  }
  const delta = Math.max(0, (Number(item.installs) || 0) - previous);
  return { value: delta, weekly: delta, fallback: false };
}

export interface RepoMeta {
  stars: number;
  /** ISO timestamp from the GitHub API, or null when unknown. */
  createdAt: string | null;
}

/** Rules that drop a repo's skills.sh signal. */
export type InflationFlag = "installs-per-star" | "no-star-data";

export interface RepoInflation {
  /** "owner/name", or "" for entries with no repo. */
  repo: string;
  /** Sum of the weekly skills.sh signal across the repo's skills. */
  weekly: number;
  stars: number | null;
  /** weekly / stars; Infinity for a zero-star repo with installs; null without star data. */
  installsPerStar: number | null;
  flags: InflationFlag[];
  /** Sibling all-time install counts within INSTALL_CLUSTER_TOLERANCE. Evidence, not a drop rule. */
  cluster: boolean;
}

/**
 * Assess every repo in the skills.sh feed for install inflation.
 *
 * `items` is the full feed, not just the entries that will be ranked: the
 * ratio sums every skill of a repo and the cluster check needs every sibling.
 * `installs` is the all-time count, `weekly` the ranked weekly signal. Missing
 * star data is a flag, never a pass: a repo we cannot measure is exactly the
 * one we cannot vouch for.
 */
export function assessInstallInflation(
  items: Array<{ slug: string; repo: string | null; installs: number; weekly: number }>,
  meta: Map<string, RepoMeta>
): Map<string, RepoInflation> {
  const num = (n: number) => (Number.isFinite(n) ? Math.max(0, n) : 0);
  const byRepo = new Map<string, { installs: number[]; weekly: number }>();
  for (const item of items) {
    const repo = item.repo ?? "";
    const acc = byRepo.get(repo) ?? { installs: [], weekly: 0 };
    acc.installs.push(num(item.installs));
    acc.weekly += num(item.weekly);
    byRepo.set(repo, acc);
  }

  const out = new Map<string, RepoInflation>();
  for (const [repo, acc] of byRepo) {
    const info = repo ? meta.get(repo) : undefined;
    const flags: InflationFlag[] = [];
    let stars: number | null = null;
    let installsPerStar: number | null = null;

    if (!info || !Number.isFinite(info.stars)) {
      flags.push("no-star-data");
    } else {
      stars = info.stars;
      installsPerStar = stars > 0 ? acc.weekly / stars : acc.weekly > 0 ? Infinity : 0;
      if (installsPerStar > MAX_INSTALLS_PER_STAR) flags.push("installs-per-star");
    }

    out.set(repo, {
      repo,
      weekly: acc.weekly,
      stars,
      installsPerStar,
      flags,
      cluster: hasInstallCluster(acc.installs),
    });
  }
  return out;
}

function hasInstallCluster(counts: number[]): boolean {
  const sorted = counts.filter((n) => n >= INSTALL_CLUSTER_MIN_INSTALLS).sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) {
    if ((sorted[i] - sorted[i - 1]) / sorted[i] <= INSTALL_CLUSTER_TOLERANCE) return true;
  }
  return false;
}

/**
 * Drop source entries whose repo is flagged. An entry whose repo was never
 * assessed counts as missing star data. `counts` tallies each rule that fired.
 */
export function filterInflated<T extends { repo: string | null }>(
  entries: T[],
  assessment: Map<string, RepoInflation>
): {
  kept: T[];
  dropped: Array<{ entry: T; flags: InflationFlag[] }>;
  counts: Record<InflationFlag, number>;
} {
  const kept: T[] = [];
  const dropped: Array<{ entry: T; flags: InflationFlag[] }> = [];
  const counts: Record<InflationFlag, number> = { "installs-per-star": 0, "no-star-data": 0 };
  for (const entry of entries) {
    const flags = assessment.get(entry.repo ?? "")?.flags ?? ["no-star-data"];
    if (flags.length === 0) {
      kept.push(entry);
      continue;
    }
    dropped.push({ entry, flags });
    for (const flag of flags) counts[flag]++;
  }
  return { kept, dropped, counts };
}

export type CommercialFlag = "utm" | "credits" | "api-key" | "signup";

/**
 * Patterns that mark a skill as a funnel into a paid hosted service. Matched
 * against the repo README and the skill's SKILL.md. A hit does not reject the
 * row: it holds it for the owner, because a genuine skill can need an API key.
 */
const COMMERCIAL_PATTERNS: Array<{ flag: CommercialFlag; patterns: RegExp[] }> = [
  { flag: "utm", patterns: [/[?&]utm_(?:source|medium|campaign|content|term)=/i] },
  { flag: "credits", patterns: [/\bcredits\b/i] },
  {
    flag: "api-key",
    patterns: [
      /\b(?:get|obtain|grab|create|generate|claim)\s+(?:your|an|a)\s+(?:free\s+)?api[\s_-]?keys?\b/i,
      /\b(?:requires?|needs?)\s+(?:an|a|your)\s+(?:[\w.-]+\s+)?api[\s_-]?keys?\b/i,
      // A vendor env var counts only next to a URL or signup on the same
      // line: a bare `export SERPER_API_KEY=` or a MY_API_KEY placeholder in
      // an example is configuration, not a funnel.
      /\b(?!(?:MY|YOUR|EXAMPLE|SOME|THE)_)[A-Z][A-Z0-9]*_API_KEY\b.*(?:https?:\/\/|\bsign[\s-]?up\b|\bdashboard\b)/,
      /(?:https?:\/\/|\b[Ss]ign[\s-]?up\b|\bdashboard\b).*\b(?!(?:MY|YOUR|EXAMPLE|SOME|THE)_)[A-Z][A-Z0-9]*_API_KEY\b/,
    ],
  },
  {
    flag: "signup",
    patterns: [
      /\bsign[\s-]?up\s+(?:for|free|at|now|here|today)\b|\bcreate\s+(?:a|an|your)\s+(?:free\s+)?account\b|\bregister\s+(?:for|at|an)\b/i,
    ],
  },
];

/**
 * Lines that match a pattern without being a hosted-service funnel: a
 * newsletter, or the agent's own model provider key (a skill that calls Claude
 * with ANTHROPIC_API_KEY is not selling anything).
 */
const NOT_COMMERCIAL: Partial<Record<CommercialFlag, RegExp>> = {
  signup: /newsletter/i,
  "api-key": /\b(?:ANTHROPIC|OPENAI|GEMINI|GOOGLE|OPENROUTER)_API_KEY\b|\b(?:anthropic|openai|claude|gemini)\s+api\s+key/i,
};

/** Lines where "credits" means acknowledgement, not a paid balance. */
const ACKNOWLEDGEMENT = /^\s*#+\s*credits\b|^\s*[-*]?\s*credits?\s+(?:to|go(?:es)?\s+to)\b/i;

/** Find commercial signals in README / SKILL.md text, with short evidence for each. */
export function detectCommercialSignals(text: string): Array<{ flag: CommercialFlag; evidence: string }> {
  const out: Array<{ flag: CommercialFlag; evidence: string }> = [];
  const lines = text.split(/\r?\n/);
  for (const { flag, patterns } of COMMERCIAL_PATTERNS) {
    for (const line of lines) {
      if (flag === "credits" && ACKNOWLEDGEMENT.test(line)) continue;
      if (NOT_COMMERCIAL[flag]?.test(line)) continue;
      const match = patterns.map((p) => p.exec(line)).find(Boolean);
      if (!match) continue;
      out.push({ flag, evidence: evidenceAround(line, match.index, match[0].length) });
      break;
    }
  }
  return out;
}

/** One fetched document: read, absent (404 only), or failed. */
export type DocFetch = { state: "ok"; text: string } | { state: "absent" } | { state: "error"; detail: string };

/**
 * The commercial verdict for one board row, as a hold reason, or null to clear.
 *
 * Fails closed: a fetch that failed for any reason other than 404 holds the
 * row as unchecked, because "could not read the README" is not "the README is
 * clean". A row with neither doc is held too.
 */
export function decideCommercialHold(docs: { readme: DocFetch; skillMd: DocFetch }): string | null {
  const reasons: string[] = [];
  const found = new Map<CommercialFlag, string>();
  for (const [label, doc] of [
    ["README", docs.readme],
    ["SKILL.md", docs.skillMd],
  ] as const) {
    if (doc.state === "error") {
      reasons.push(`could not be checked: ${label} ${doc.detail}`);
    } else if (doc.state === "ok") {
      for (const { flag, evidence } of detectCommercialSignals(doc.text)) {
        if (!found.has(flag)) found.set(flag, `${flag} in ${label}: "${evidence}"`);
      }
    }
  }
  reasons.push(...found.values());
  if (reasons.length) return reasons.join("; ");
  if (docs.readme.state === "absent" && docs.skillMd.state === "absent") return "no README or SKILL.md found";
  return null;
}

function evidenceAround(line: string, index: number, length: number): string {
  const start = Math.max(0, index - 30);
  const end = Math.min(line.length, index + length + 30);
  return stripDashes(line.slice(start, end))
    .replace(/[|`]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

/** Replace em and en dashes, which must never appear in generated markdown. */
export function stripDashes(text: string): string {
  return text.replace(/\s*\u2014\s*/g, " - ").replace(/\u2013/g, "-");
}
