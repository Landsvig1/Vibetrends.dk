#!/usr/bin/env node
/**
 * The weekly Hot scan: read the external sources, merge them into one ordering,
 * and write a manifest for a human to merge.
 *
 * It proposes. It never publishes. The manifest lands on a branch, a pull
 * request opens, and only merging it writes to the database (see
 * .github/workflows/resolve-hot-ranking.yml). That is the same shape as
 * submission-review.yml / submission-resolve.yml, and for the same reason:
 * PRODUCT.md bets the positioning on "curated, never scraped", and a git
 * history of every accepted ranking with a reviewer and a timestamp is that
 * claim made auditable.
 *
 * WHAT IT DOES NOT DO: insert catalog rows. The board is catalog-only.
 * Ranked entries this catalog does not carry are listed under Notes as
 * candidates for normal submission review, with their repo URL and nothing
 * more. One intake path.
 *
 * VETTING (rule-based, not a name list):
 *   1. Inflation: a repo's skills.sh signal is ignored when its installs per
 *      GitHub star exceed MAX_INSTALLS_PER_STAR, when two of its skills have
 *      install counts within INSTALL_CLUSTER_TOLERANCE of each other, or when
 *      its star count cannot be read.
 *   2. Commercial: the repo README and the skill's SKILL.md are read for UTM
 *      links, "credits", API-key and signup language. A hit holds the row for
 *      the owner instead of publishing it.
 * Every rule's count lands in the manifest Notes.
 *
 * Usage:
 *   node --env-file=.env.local scripts/scan-hot-skills.mjs [--dry-run] [--out DIR]
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import {
  mergeSources,
  buildBoard,
  normalizeRepo,
  entryKey,
  matchToCatalog,
  assessInstallInflation,
  filterInflated,
  decideCommercialHold,
  weeklySignal,
  stripDashes,
  MAX_INSTALLS_PER_STAR,
  INSTALL_CLUSTER_TOLERANCE,
} from '../src/lib/hotMerge.ts';
import {
  parseGithubDocSource,
  skillSlugCandidates,
  pickDocPathFromTree,
} from '../src/lib/githubDocSource.ts';
import { isoWeek } from '../src/lib/isoWeek.ts';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const outDir = (() => {
  const i = args.indexOf('--out');
  return i >= 0 && args[i + 1] ? args[i + 1] : 'rankings/skills-hot';
})();

/**
 * Source weights. skills.sh leads because install counts are adoption, which is
 * the thing the board claims to measure; stars are interest, and Hacker News is
 * attention. Deliberately coarse: these are 3/2/1, not tuned constants, because
 * nothing yet justifies more precision than "one of these is the real signal".
 */
const WEIGHTS = { 'skills.sh': 3, 'github-stars': 2, 'hacker-news': 1 };

const HTTP_TIMEOUT_MS = 20_000;

/** Newcomers listed under Notes as submission candidates, at most. */
const CANDIDATE_LIMIT = 10;

/** One Notes line per inflation rule, with the repos it caught. */
function inflationNotes(dropped, counts, assessment, rankedRepos) {
  const reposFor = (flag) =>
    [...new Set(dropped.filter((d) => d.flags.includes(flag)).map((d) => d.entry.repo ?? ''))]
      .map((r) => {
        const ratio = assessment.get(r)?.installsPerStar;
        if (!r) return '(no repo)';
        return flag === 'installs-per-star' && ratio != null
          ? `${r} ${Number.isFinite(ratio) ? Math.round(ratio) : 'inf'}/star`
          : r;
      })
      .join(', ');
  const line = (flag, label) =>
    `inflation filter, ${label}: ${counts[flag]} catalog entries lost their skills.sh signal${counts[flag] ? ` (${reposFor(flag)})` : ''}`;
  const clustered = [...new Set(rankedRepos)].filter((r) => assessment.get(r ?? '')?.cluster);
  return [
    line('installs-per-star', `weekly installs per star above ${MAX_INSTALLS_PER_STAR}`),
    line('no-star-data', 'no star data'),
    `install cluster (siblings within ${INSTALL_CLUSTER_TOLERANCE * 100}%, evidence only, nothing dropped): ${clustered.length} catalog repos`,
  ];
}

const log = (...a) => console.log(...a);
const warn = (...a) => console.warn(...a);

// --- preconditions ---------------------------------------------------------


const siteUrl = (process.env.SITE_URL || 'https://vibetrends.dk').replace(/\/$/, '');
const hotScanSecret = process.env.HOT_SCAN_SECRET;
const githubToken = process.env.GITHUB_TOKEN;

// --- database --------------------------------------------------------------

// Mirrors scripts/refresh-skill-docs.mjs: the direct host db.<ref>.supabase.co
// is IPv6-only and unreachable on some networks, so route through the IPv4
// pooler. ssl is mandatory: without it node-postgres silently connects over
// plaintext TCP (see AGENTS.md).
function clientConfig(databaseUrl) {
  const direct = databaseUrl.match(/@db\.([a-z0-9-]+)\.supabase\.co/);
  if (!direct) return { connectionString: databaseUrl, ssl: { rejectUnauthorized: false } };
  const url = new URL(databaseUrl);
  return {
    host: 'aws-0-eu-west-1.pooler.supabase.com',
    port: 5432,
    user: `postgres.${direct[1]}`,
    password: url.password,
    database: 'postgres',
    ssl: { rejectUnauthorized: false },
  };
}

/**
 * The approved catalog, reduced to what matching needs.
 *
 * review_state = 'approved' is not optional: a pending submission is invisible
 * to every public read (src/lib/reviewGate.ts), so ranking one would put a row
 * on the board that visitors cannot open.
 */
async function loadCatalog(client) {
  const { rows } = await client.query(
    `select id, slug, title_en, github_url, source
       from public.skills
      where review_state = 'approved'`
  );
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    title: r.title_en,
    repo: normalizeRepo(r.github_url) ?? normalizeRepo(r.source),
    githubUrl: r.github_url ?? r.source ?? null,
  }));
}

/**
 * The most recent snapshot for a source, as entry_key -> value.
 *
 * An absent table reads as an absent baseline (undefined_table is 42P01). That
 * is what lets this run before its own migration is applied, and it is the
 * behaviour the migration's header comment promises. Any other error is real
 * and must not be swallowed.
 */
async function loadBaseline(client, source, week) {
  try {
    const { rows } = await client.query(
      `select entry_key, value
         from public.hot_source_snapshots
        where source = $1
          and week = (
            select week from public.hot_source_snapshots
             where source = $1 and week <> $2
             order by captured_at desc
             limit 1
          )`,
      [source, week]
    );
    return new Map(rows.map((r) => [r.entry_key, Number(r.value)]));
  } catch (error) {
    if (error?.code === '42P01') {
      warn('  ! hot_source_snapshots does not exist yet, so no baseline this run');
      return new Map();
    }
    throw error;
  }
}

async function saveSnapshot(client, source, week, entries) {
  if (entries.length === 0) return;
  const values = [];
  const params = [];
  entries.forEach((e, i) => {
    const b = i * 4;
    values.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4})`);
    params.push(week, source, e.key, Math.max(0, Math.round(e.value)));
  });
  await client.query(
    `insert into public.hot_source_snapshots (week, source, entry_key, value)
     values ${values.join(', ')}
     on conflict (week, source, entry_key) do update set value = excluded.value,
                                                          captured_at = now()`,
    params
  );
}

// --- sources ---------------------------------------------------------------

async function getJson(url, headers = {}) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${url} responded ${res.status}`);
  return res.json();
}

/**
 * skills.sh, via our own /api/internal/hot-sources.
 *
 * The indirection is not decoration: skills.sh authenticates with a Vercel OIDC
 * token that only a Vercel deployment can mint and that rotates twice a day, so
 * this job cannot call it directly. See the route's header comment.
 *
 * Velocity comes from our own weekly baseline. skills.sh's `change` is
 * day-over-day, which is the wrong window for a weekly board; it is used only
 * on the very first run, when no baseline exists, and that substitution is
 * reported rather than hidden.
 */
async function fetchSkillsSh(baseline) {
  if (!hotScanSecret) throw new Error('HOT_SCAN_SECRET is not set');
  const body = await getJson(`${siteUrl}/api/internal/hot-sources`, {
    Authorization: `Bearer ${hotScanSecret}`,
  });
  if (!Array.isArray(body?.entries)) throw new Error('hot-sources returned no entries array');

  const snapshot = [];
  const entries = [];
  const items = [];
  let usedFallback = 0;

  for (const item of body.entries) {
    const key = entryKey({ slug: item.slug, repo: item.repo });
    snapshot.push({ key, value: item.installs });

    // No baseline means the first run overall, or a skill the leaderboard
    // started carrying this week: the ranking falls back to the daily delta
    // so it is not scored zero, and the ratio scales it to a week.
    const { value, weekly, fallback } = weeklySignal(item, baseline.get(key));
    if (fallback) usedFallback++;
    items.push({ slug: item.slug, repo: item.repo, installs: Number(item.installs) || 0, weekly });
    if (value > 0) entries.push({ slug: item.slug, repo: item.repo, value, url: item.url });
  }

  return {
    entries,
    items,
    snapshot,
    note: usedFallback ? `${usedFallback} entries had no weekly baseline` : null,
  };
}

const githubHeaders = () => ({
  Authorization: `Bearer ${githubToken}`,
  'User-Agent': 'vibetrends-dk-hot-scan',
  'X-GitHub-Api-Version': '2022-11-28',
});

/**
 * Stars and creation date for each repo, from one API call per repo.
 *
 * Shared by the star source and the inflation filter. A repo that fails to
 * load is simply absent from the map, and the inflation filter reads absence
 * as "no star data", which is a flag, not a pass.
 */
async function fetchRepoMeta(repos) {
  if (!githubToken) throw new Error('GITHUB_TOKEN is not set');
  const meta = new Map();
  for (const repo of repos) {
    try {
      const data = await getJson(`https://api.github.com/repos/${repo}`, githubHeaders());
      const stars = Number(data?.stargazers_count);
      if (Number.isFinite(stars)) {
        meta.set(repo, { stars, createdAt: typeof data?.created_at === 'string' ? data.created_at : null });
      }
    } catch (error) {
      // One dead or renamed repo must not cost the whole run.
      warn(`  ! repo metadata for ${repo}: ${error.message}`);
    }
  }
  return meta;
}

/**
 * GitHub star velocity over the catalog's own repos.
 *
 * Scoped to repos already in the catalog rather than to all of GitHub: this
 * source ranks what we carry, and discovering new repos is the submission
 * pipeline's job, not this one's.
 */
async function fetchGithubStars(catalog, baseline, meta) {
  const repos = [...new Set(catalog.map((c) => c.repo).filter(Boolean))];
  const snapshot = [];
  for (const repo of repos) {
    const info = meta.get(repo);
    if (info) snapshot.push({ key: `repo:${repo}`, value: info.stars });
  }

  const entries = [];
  for (const row of catalog) {
    if (!row.repo) continue;
    const current = meta.get(row.repo)?.stars;
    const previous = baseline.get(`repo:${row.repo}`);
    // No baseline means no velocity. Absolute star counts are NOT a fallback
    // here: they would rank the oldest repos first, every week, forever.
    if (current === undefined || previous === undefined) continue;
    const delta = current - previous;
    if (delta > 0) entries.push({ slug: row.slug, repo: row.repo, value: delta });
  }

  return {
    entries,
    snapshot,
    note: baseline.size === 0 ? 'no star baseline yet, so this source contributed nothing' : null,
  };
}

// --- commercial check ------------------------------------------------------

const readmeCache = new Map();
const treeCache = new Map();

/**
 * Fetch one document and classify the result. Only a 404 is "absent"; any
 * other non-OK status, a network error or a timeout is an error, so the
 * commercial check can fail closed instead of reading a 403 as "no README".
 */
export async function fetchDocText(url, headers = {}, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    if (res.status === 404) return { state: 'absent' };
    if (!res.ok) return { state: 'error', detail: `HTTP ${res.status}` };
    return { state: 'ok', text: await res.text() };
  } catch (error) {
    return { state: 'error', detail: error?.name === 'TimeoutError' ? 'timeout' : String(error?.message ?? error) };
  }
}

function fetchReadme(repo, fetchImpl) {
  if (!readmeCache.has(repo)) {
    readmeCache.set(
      repo,
      fetchDocText(
        `https://api.github.com/repos/${repo}/readme`,
        { ...githubHeaders(), Accept: 'application/vnd.github.raw+json' },
        fetchImpl
      )
    );
  }
  return readmeCache.get(repo);
}

/** Every blob path in the repo, or the DocFetch error that stopped the listing. */
function fetchTree(repo, fetchImpl) {
  if (!treeCache.has(repo)) {
    treeCache.set(
      repo,
      fetchDocText(`https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`, githubHeaders(), fetchImpl).then(
        (doc) => {
          // 404 (no repo) and 409 (empty repo) both mean no SKILL.md to find.
          if (doc.state === 'absent' || (doc.state === 'error' && doc.detail === 'HTTP 409')) return { paths: [] };
          if (doc.state === 'error') return { error: `tree ${doc.detail}` };
          try {
            const tree = JSON.parse(doc.text)?.tree ?? [];
            return { paths: tree.filter((t) => t.type === 'blob').map((t) => t.path) };
          } catch {
            return { error: 'tree unreadable' };
          }
        }
      )
    );
  }
  return treeCache.get(repo);
}

/**
 * The SKILL.md belonging to one board row: the catalog URL's subdirectory when
 * it names one, else the tree match on the skill's slug, else a root SKILL.md.
 */
async function fetchSkillMd(repo, row, fetchImpl) {
  const raw = (path) => fetchDocText(`https://raw.githubusercontent.com/${repo}/HEAD/${path}`, {}, fetchImpl);
  const source = parseGithubDocSource(row.catalog.githubUrl);
  if (source?.subpath) {
    const hit = await raw(`${source.subpath.replace(/\/$/, '')}/SKILL.md`);
    if (hit.state !== 'absent') return hit;
  }
  const tree = await fetchTree(repo, fetchImpl);
  if (tree.error) return { state: 'error', detail: tree.error };
  const candidates = [row.entry.slug.toLowerCase(), ...skillSlugCandidates(row.catalog.id, row.catalog.title)];
  const path = pickDocPathFromTree(tree.paths, candidates) ?? (tree.paths.includes('SKILL.md') ? 'SKILL.md' : null);
  return path ? raw(path) : { state: 'absent' };
}

/**
 * Commercial signals for one board row, as a hold reason, or null when clean.
 * See decideCommercialHold for why a failed fetch holds the row.
 */
export async function commercialHoldReason(row, fetchImpl = fetch) {
  const repo = row.entry.repo ?? row.catalog.repo;
  if (!repo) return 'no GitHub repo, so README and SKILL.md could not be checked';
  const [readme, skillMd] = await Promise.all([fetchReadme(repo, fetchImpl), fetchSkillMd(repo, row, fetchImpl)]);
  return decideCommercialHold({ readme, skillMd });
}

/**
 * Hacker News, via the public Algolia API. No auth, real scores.
 *
 * Matched by story title containing the skill's slug. That is a blunt
 * instrument, which is exactly why this source carries the lowest weight and
 * why a match needs the slug to be distinctive enough to appear verbatim.
 */
async function fetchHackerNews(catalog) {
  const since = Math.floor((Date.now() - 7 * 24 * 60 * 60 * 1000) / 1000);
  const body = await getJson(
    `https://hn.algolia.com/api/v1/search?tags=story&numericFilters=created_at_i>${since}&hitsPerPage=200&query=${encodeURIComponent(
      'claude skill agent'
    )}`
  );
  const hits = Array.isArray(body?.hits) ? body.hits : [];

  const entries = [];
  for (const row of catalog) {
    const slug = row.slug?.toLowerCase();
    // Two characters would match half the front page. Require something that
    // could plausibly be a name.
    if (!slug || slug.length < 5) continue;
    let points = 0;
    for (const hit of hits) {
      const title = String(hit?.title ?? '').toLowerCase();
      if (title.includes(slug)) points += Number(hit?.points) || 0;
    }
    if (points > 0) entries.push({ slug: row.slug, repo: row.repo, value: points });
  }

  return { entries, snapshot: [], note: null };
}

// --- manifest --------------------------------------------------------------

const fmtCell = (v) => (v === null || v === undefined || v === '' ? 'n/a' : String(v).replace(/\|/g, '/'));

function fmtRatio(v) {
  if (v === null || v === undefined) return 'n/a';
  if (!Number.isFinite(v)) return 'inf';
  return v.toFixed(1);
}

/**
 * The manifest a human reviews and the publisher parses back.
 *
 * Columns # / Skill / Skill ID / Score are what parseManifest in
 * scripts/publish-hot-ranking.mjs reads by position. The evidence columns sit
 * after Sources so that contract does not move. Held rows are a bullet list,
 * never table rows, so they cannot be published by accident.
 */
export function renderManifest(week, board, report, notes, extras = {}) {
  // An older caller passed a newSkills array here. That block is gone: the
  // board is catalog-only.
  const { held = [] } = Array.isArray(extras) ? {} : extras;
  const lines = [
    `# Hotteste globalt: ${week}`,
    '',
    '<!-- Generated by scripts/scan-hot-skills.mjs. Merging this PR publishes',
    '     the ranking; closing it discards the week. Edit the table to change',
    '     the board, or close the PR if the week is not worth publishing. -->',
    '',
    '| # | Skill | Skill ID | Score | Sources | Repo | Stars | Created | Installs/star | Flags |',
    '| --: | --- | --- | --: | --- | --- | --: | --- | --: | --- |',
  ];
  for (const row of board) {
    const sources = row.entry.contributions
      .map((c) => `${c.source} #${c.rank} (${c.value})`)
      .join(', ');
    const ev = row.evidence ?? {};
    const created = ev.createdAt ? String(ev.createdAt).slice(0, 10) : null;
    const flags = ev.flags && ev.flags.length ? ev.flags.join('; ') : 'none';
    lines.push(
      `| ${row.position} | ${fmtCell(row.catalog.title)} | \`${row.catalog.id}\` | ${row.entry.score.toFixed(5)} | ${sources || 'n/a'} | ${fmtCell(ev.repo)} | ${fmtCell(ev.stars)} | ${fmtCell(created)} | ${fmtRatio(ev.installsPerStar)} | ${fmtCell(flags)} |`
    );
  }
  if (held.length) {
    lines.push('', '## Held for owner review', '');
    lines.push('Kept off the board by the commercial check. Add a row to the table above only if the owner clears it.');
    lines.push('');
    for (const h of held) {
      const repo = h.entry.repo ?? h.catalog.repo;
      lines.push(
        `- **${h.catalog.title}** (\`${h.catalog.id}\`${repo ? `, https://github.com/${repo}` : ''}): ${h.reason}`
      );
    }
  }
  lines.push('', '## Sources used', '');
  for (const u of report.used) {
    lines.push(`- **${u.source}**: weight ${u.weight.toFixed(3)}, ${u.count} entries`);
  }
  if (report.dropped.length) {
    lines.push('', '## Sources dropped', '');
    for (const d of report.dropped) lines.push(`- **${d.source}**: ${d.reason}`);
  }
  if (notes.length) {
    lines.push('', '## Notes', '');
    for (const n of notes) lines.push(`- ${n}`);
  }

  return stripDashes(lines.join('\n') + '\n');
}

export function renderPrBody(week, board, report, notes, extras = {}) {
  const { held = [] } = Array.isArray(extras) ? {} : extras;
  const lines = [
    `Weekly Hot ranking for **${week}**, proposed by \`scripts/scan-hot-skills.mjs\`.`,
    '',
    '**Merge** publishes this ranking and revalidates the caches. **Close** discards the week; the board simply expires. Only skills already in the catalog can appear.',
    '',
    '| # | Skill | Score | Sources | Repo | Stars | Installs/star | Flags |',
    '| --: | --- | --: | --- | --- | --: | --: | --- |',
  ];
  for (const row of board) {
    const ev = row.evidence ?? {};
    const flags = ev.flags && ev.flags.length ? ev.flags.join('; ') : 'none';
    lines.push(
      `| ${row.position} | ${fmtCell(row.catalog.title)} | ${row.entry.score.toFixed(5)} | ${row.entry.contributions
        .map((c) => `${c.source} #${c.rank}`)
        .join(', ')} | ${fmtCell(ev.repo)} | ${fmtCell(ev.stars)} | ${fmtRatio(ev.installsPerStar)} | ${fmtCell(flags)} |`
    );
  }
  if (held.length) {
    lines.push('', '**Held for owner review** (not on the board):');
    for (const h of held) lines.push(`- ${h.catalog.title} (\`${h.catalog.id}\`): ${h.reason}`);
  }
  lines.push('', `Sources used: ${report.used.map((u) => u.source).join(', ') || 'none'}.`);
  if (report.dropped.length) {
    lines.push('');
    lines.push('> **Sources dropped this week**');
    for (const d of report.dropped) lines.push(`> - \`${d.source}\`: ${d.reason}`);
    lines.push('>');
    lines.push('> Their weight was redistributed across the survivors. Check the ranking still looks defensible before merging.');
  }
  for (const n of notes) lines.push(`\n> Note: ${n}`);
  return stripDashes(lines.join('\n') + '\n');
}

const DESCRIPTION_MAX = 280;

/**
 * Read the `description` value out of a SKILL.md frontmatter block. Handles
 * single-line plain and quoted values, folded (`>`, `>-`) and literal (`|`,
 * `|-`) block scalars, and plain multi-line scalars. Everything is returned as
 * one line: this is a one-paragraph description, so folds and newlines both
 * become single spaces. Returns null when there is no frontmatter or no
 * description key in it.
 */
export function extractFrontmatterDescription(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  const fm = lines.slice(1, end === -1 ? lines.length : end);

  const start = fm.findIndex((l) => /^description:/.test(l));
  if (start === -1) return null;

  const rest = fm[start].slice('description:'.length).trim();
  const continuation = [];
  for (let i = start + 1; i < fm.length; i++) {
    const l = fm[i];
    if (l.trim() === '' || /^\s/.test(l)) continuation.push(l.trim());
    else break;
  }

  const isBlockScalar = /^[>|][+-]?\d*\s*(#.*)?$/.test(rest);
  let value = (isBlockScalar ? continuation : [rest, ...continuation])
    .filter(Boolean)
    .join(' ');

  const quote = value[0];
  if ((quote === '"' || quote === "'") && value.length > 1 && value.endsWith(quote)) {
    value = value.slice(1, -1);
    value =
      quote === '"'
        ? value.replace(/\\(["\\])/g, '$1')
        : value.replace(/''/g, "'");
  }
  return value.replace(/\s+/g, ' ').trim() || null;
}

/**
 * Site copy has no em or en dashes. A spaced dash becomes a sentence break
 * with the next letter capitalised; a dash touching a digit (a range such as
 * `5 s\u20135 min`) becomes a hyphen; any other unspaced dash becomes a comma.
 */
export function replaceDashes(text) {
  return text
    .replace(/(\S)[\u2013\u2014](\d)/g, '$1-$2')
    .replace(/(\d)[\u2013\u2014](\S)/g, '$1-$2')
    .replace(/\s+[\u2013\u2014]\s+(\S)/g, (_, next) => `. ${next.toUpperCase()}`)
    .replace(/\s*[\u2013\u2014]\s*/g, ', ')
    .replace(/([.!?:;,])\. /g, '$1 ')
    .replace(/[\s,]+$/, '');
}

/**
 * Cap at `max` characters without cutting a word. Prefers ending on a full
 * sentence; otherwise cuts at a word boundary and appends an ellipsis.
 */
export function truncateDescription(text, max = DESCRIPTION_MAX) {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const sentenceEnd = Math.max(
    head.lastIndexOf('. '),
    head.lastIndexOf('! '),
    head.lastIndexOf('? '),
  );
  if (sentenceEnd >= max / 2) return head.slice(0, sentenceEnd + 1);
  const room = text.slice(0, max - 3);
  const atBoundary = /\s/.test(text[max - 3] ?? '');
  const cut = atBoundary ? room : room.slice(0, Math.max(room.lastIndexOf(' '), 0));
  return `${cut.replace(/[\s,;:.\-]+$/, '')}...`;
}

/**
 * Try fetching genuine SKILL.md description from GitHub raw content.
 */
export async function fetchUpstreamSkillDescription(repo, slug, fallbackTitle) {
  if (!repo) {
    return `${fallbackTitle} workflow and prompt instructions for Claude and AI coding agents.`;
  }

  const candidates = [
    `https://raw.githubusercontent.com/${repo}/main/skills/${slug}/SKILL.md`,
    `https://raw.githubusercontent.com/${repo}/main/skills/productivity/${slug}/SKILL.md`,
    `https://raw.githubusercontent.com/${repo}/main/skills/engineering/${slug}/SKILL.md`,
    `https://raw.githubusercontent.com/${repo}/main/skills/misc/${slug}/SKILL.md`,
    `https://raw.githubusercontent.com/${repo}/main/skills/design/${slug}/SKILL.md`,
    `https://raw.githubusercontent.com/${repo}/main/${slug}/SKILL.md`,
    `https://raw.githubusercontent.com/${repo}/main/SKILL.md`,
    `https://raw.githubusercontent.com/${repo}/master/skills/${slug}/SKILL.md`,
    `https://raw.githubusercontent.com/${repo}/master/SKILL.md`,
  ];

  for (const url of candidates) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) continue;
      const text = await res.text();
      const raw = extractFrontmatterDescription(text);
      if (raw) {
        const desc = truncateDescription(replaceDashes(raw));
        if (desc.length > 5 && !desc.startsWith('http')) return desc;
      }
    } catch {
      // Ignore candidate timeouts
    }
  }

  if (githubToken) {
    try {
      const repoData = await getJson(`https://api.github.com/repos/${repo}`, {
        Authorization: `Bearer ${githubToken}`,
        'User-Agent': 'vibetrends-dk-hot-scan',
      });
      if (repoData?.description && repoData.description.trim().length > 10) {
        return truncateDescription(replaceDashes(repoData.description.trim()));
      }
    } catch {
      // Ignore
    }
  }

  return `${fallbackTitle} workflow and prompt instructions for Claude and AI coding agents.`;
}

// --- main ------------------------------------------------------------------

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('ERROR: DATABASE_URL must be set (see .env.local).');
    process.exit(1);
  }

  const week = isoWeek(new Date());
  log(`Hot scan for ${week}${dryRun ? ' (dry run)' : ''}`);

  const client = new pg.Client(clientConfig(databaseUrl));
  await client.connect();

  let outcome = { wrote: false };
  try {
    const catalog = await loadCatalog(client);
    log(`Catalog: ${catalog.length} approved skills`);

    const [skillsBaseline, starsBaseline] = await Promise.all([
      loadBaseline(client, 'skills.sh', week),
      loadBaseline(client, 'github-stars', week),
    ]);

    const notes = [];
    const snapshots = [];
    const results = [];

    // skills.sh first: its feed decides which extra repos need metadata.
    let skills = null;
    try {
      skills = await fetchSkillsSh(skillsBaseline);
      if (skills.snapshot.length) snapshots.push({ source: 'skills.sh', rows: skills.snapshot });
      if (skills.note) notes.push(`skills.sh: ${skills.note}`);
    } catch (error) {
      warn(`  skills.sh: FAILED: ${error.message}`);
      results.push({ source: 'skills.sh', weight: WEIGHTS['skills.sh'], entries: [], error: error.message });
    }

    // Catalog-only: split the skills.sh entries into catalog rows and
    // newcomers before ranking, so newcomers never take a rank.
    let skillsCatalog = [];
    let candidatePool = [];
    if (skills) {
      const pseudo = [...skills.entries]
        .sort((a, b) => b.value - a.value)
        .map((e) => ({ ...e, key: entryKey(e), score: e.value, contributions: [] }));
      const { matched, unmatched } = matchToCatalog(pseudo, catalog);
      skillsCatalog = matched.map((m) => m.entry);
      candidatePool = unmatched.slice(0, CANDIDATE_LIMIT);
      notes.push(
        `catalog-only: ${unmatched.length} skills.sh entries are not in the catalog and were not ranked`
      );
    }

    const repos = new Set(catalog.map((c) => c.repo).filter(Boolean));
    for (const e of [...skillsCatalog, ...candidatePool]) if (e.repo) repos.add(e.repo);
    let meta = new Map();
    try {
      meta = await fetchRepoMeta([...repos]);
      log(`Repo metadata: ${meta.size} of ${repos.size} repos`);
    } catch (error) {
      warn(`  repo metadata: FAILED: ${error.message}`);
    }

    // Inflation filter on the skills.sh signal. Missing star data is a flag.
    const assessment = assessInstallInflation(skills?.items ?? [], meta);
    if (skills) {
      const { kept, dropped, counts } = filterInflated(skillsCatalog, assessment);
      const toEntry = (e) => ({ slug: e.slug, repo: e.repo, value: e.value, url: e.url });
      results.push({ source: 'skills.sh', weight: WEIGHTS['skills.sh'], entries: kept.map(toEntry) });
      log(`  skills.sh: ${kept.length} ranked entries (${dropped.length} dropped by the inflation filter)`);
      notes.push(...inflationNotes(dropped, counts, assessment, skillsCatalog.map((e) => e.repo)));
    }
    const candidates = filterInflated(candidatePool, assessment).kept;

    for (const [name, run] of [
      ['github-stars', () => fetchGithubStars(catalog, starsBaseline, meta)],
      ['hacker-news', () => fetchHackerNews(catalog)],
    ]) {
      try {
        const { entries, snapshot, note } = await run();
        log(`  ${name}: ${entries.length} ranked entries`);
        if (note) notes.push(`${name}: ${note}`);
        if (snapshot.length) snapshots.push({ source: name, rows: snapshot });
        results.push({ source: name, weight: WEIGHTS[name], entries });
      } catch (error) {
        warn(`  ${name}: FAILED: ${error.message}`);
        results.push({ source: name, weight: WEIGHTS[name], entries: [], error: error.message });
      }
    }

    // Snapshots are written even when no ranking is proposed. Skipping them
    // would mean a week that produced no board also destroys the baseline for
    // the next one, turning one quiet week into two.
    if (!dryRun) {
      for (const s of snapshots) {
        try {
          await saveSnapshot(client, s.source, week, s.rows);
        } catch (error) {
          if (error?.code === '42P01') {
            warn('  ! cannot store a baseline: hot_source_snapshots does not exist yet');
            notes.push('no baseline was stored: apply the hot_source_snapshots migration');
            break;
          }
          throw error;
        }
      }
      log(`Snapshots written for ${snapshots.map((s) => s.source).join(', ') || 'nothing'}`);
    }

    const report = mergeSources(results);
    if (report.ranked.length === 0) {
      console.error('No source produced a ranking. Proposing nothing.');
      process.exitCode = 1;
      return;
    }

    // Commercial check. Each pass checks the rows newly on the board; a hit
    // holds the row and the board is rebuilt so the next entry moves up.
    const held = new Map();
    const checked = new Set();
    let result;
    for (;;) {
      result = buildBoard(report.ranked, catalog, { held });
      const fresh = (result.board ?? []).filter((r) => !checked.has(r.entry.key));
      if (fresh.length === 0) break;
      let changed = false;
      for (const row of fresh) {
        checked.add(row.entry.key);
        const reason = await commercialHoldReason(row);
        if (reason) {
          held.set(row.entry.key, reason);
          changed = true;
        }
      }
      if (!changed) break;
    }
    notes.push(`commercial check: ${result.held.length} rows held for owner review`);
    for (const c of candidates) {
      notes.push(
        `candidate for normal submission review: ${c.slug}${c.repo ? ` (https://github.com/${c.repo})` : ''}`
      );
    }

    const { board, reason } = result;
    if (!board) {
      log(`No board proposed: ${reason}`);
      if (dryRun) log(`\n--- held / notes ---\n${renderManifest(week, [], report, notes, { held: result.held })}`);
      return;
    }

    for (const row of board) {
      const repo = row.entry.repo ?? row.catalog.repo ?? null;
      const info = repo ? meta.get(repo) : undefined;
      const a = assessment.get(repo ?? '');
      row.evidence = {
        repo,
        stars: info?.stars ?? null,
        createdAt: info?.createdAt ?? null,
        installsPerStar: a?.installsPerStar ?? null,
        flags: [
          ...(a?.flags.length ? [`skills.sh ignored: ${a.flags.join(', ')}`] : []),
          ...(a?.cluster ? ['install-cluster (evidence)'] : []),
        ],
      };
    }

    log(`Board proposed: ${board.length} entries, ${result.held.length} held`);

    mkdirSync(outDir, { recursive: true });
    const manifestPath = join(outDir, `${week}.md`);
    const manifest = renderManifest(week, board, report, notes, { held: result.held });
    const prBody = renderPrBody(week, board, report, notes, { held: result.held });

    if (dryRun) {
      log(`\n--- ${manifestPath} ---\n${manifest}`);
      return;
    }

    writeFileSync(manifestPath, manifest);
    writeFileSync(join(outDir, '.pr-body.md'), prBody);
    log(`Wrote ${manifestPath}`);
    outcome = { wrote: true, week, manifestPath };
  } finally {
    await client.end();
  }

  // Consumed by the workflow to decide whether there is anything to commit.
  if (process.env.GITHUB_OUTPUT && outcome.wrote) {
    writeFileSync(
      process.env.GITHUB_OUTPUT,
      `manifest=${outcome.manifestPath}\nweek=${outcome.week}\n`,
      { flag: 'a' }
    );
  }
}

// Only run when executed directly, so renderManifest can be imported in tests.
if (import.meta.main) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

