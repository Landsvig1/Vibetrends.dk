/**
 * Shared delta-run state for the catalog audit lanes (scripts/audits/*.mjs).
 *
 * The state lives in a hidden comment on the LAST line of the lane's GitHub
 * issue body: `<!-- audit-state: {"v":1,"lastFull":"YYYY-MM","hashes":{...},"pending":[...]} -->`.
 * Each lane hashes what its model judges; planRun marks which rows to judge:
 *
 * - full pass on the first run of a UTC month (or --full, or no valid state),
 * - otherwise only rows whose hash moved, plus rows left pending last time,
 * - at most `cap` rows judged; pending rows go first, so nothing starves.
 *
 * A row that was not judged gets NO hash in the new state, only a place in
 * `pending`. Storing a hash for an unjudged row would make the next delta run
 * see it as unchanged and skip it forever.
 *
 * Page text ends up in the issue body, so a scraped string could carry a fake
 * state comment. parseAuditState therefore reads ONLY the body's last
 * non-empty line, requires JSON without `<` or `>`, and validates every
 * field; anything off returns null, which means a full pass.
 */
import { readFile, writeFile } from 'node:fs/promises';

// The whole last non-empty line, and JSON with no angle brackets: an
// unclosed `<!-- audit-state: {` planted higher up cannot swallow it.
const STATE_LINE = /^<!--\s*audit-state:\s*(\{[^<>]*\})\s*-->$/;
const MONTH = /^\d{4}-\d{2}$/;
const HEX = /^[0-9a-f]{8,64}$/;
const ID = /^[\w.:/@-]{1,200}$/;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

/**
 * The state comment on the body's last non-empty line, strictly validated, or
 * null (which means a full pass). Nothing earlier in the body is considered.
 */
export function parseAuditState(body) {
  const lines = String(body ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const m = STATE_LINE.exec(lines[lines.length - 1] ?? '');
  if (!m) return null;
  let s;
  try {
    s = JSON.parse(m[1]);
  } catch {
    return null;
  }
  if (!isPlainObject(s) || s.v !== 1) return null;
  if (typeof s.lastFull !== 'string' || !MONTH.test(s.lastFull)) return null;
  if (!isPlainObject(s.hashes)) return null;
  for (const [id, h] of Object.entries(s.hashes)) {
    if (!ID.test(id) || typeof h !== 'string' || !HEX.test(h)) return null;
  }
  const pending = s.pending ?? [];
  if (!Array.isArray(pending) || !pending.every((id) => typeof id === 'string' && ID.test(id))) return null;
  return { v: 1, lastFull: s.lastFull, hashes: { ...s.hashes }, pending: [...pending] };
}

export function renderAuditState(state) {
  return `<!-- audit-state: ${JSON.stringify(state)} -->`;
}

/**
 * Decide which rows a model judges this run. Pure: no I/O, `now` injectable.
 * `hash` is the lane's hash function; a row that already carries `r.hash`
 * uses that. Rows are keyed by `id`.
 *
 * Returns {rows (annotated copies, input order), state (to store), summary}.
 */
export function planRun(results, prev, { hash, cap = 25, full: forceFull = false, now = new Date() } = {}) {
  const month = now.toISOString().slice(0, 7);
  const prevHashes = prev?.hashes ?? {};
  const prevPending = new Set(prev?.pending ?? []);
  const full = forceFull || !prev || prev.lastFull !== month;

  const annotated = results.map((r) => {
    // Same rule parseAuditState enforces: an id it would reject poisons the
    // whole stored state, and every later run silently becomes a full pass.
    if (typeof r.id !== 'string' || !ID.test(r.id)) throw new Error(`planRun: row id ${JSON.stringify(r.id)} does not match ${ID}`);
    const h = r.hash ?? (hash ? hash(r) : undefined);
    if (typeof h !== 'string' || !HEX.test(h)) throw new Error(`planRun: row ${r.id} has no valid hash`);
    const changed = !Object.hasOwn(prevHashes, r.id) || prevHashes[r.id] !== h;
    const candidate = full || changed || prevPending.has(r.id);
    return { ...r, hash: h, changed, candidate };
  });

  // Last run's leftovers first, then the rest in input order.
  const order = [
    ...annotated.filter((r) => r.candidate && prevPending.has(r.id)),
    ...annotated.filter((r) => r.candidate && !prevPending.has(r.id)),
  ];
  const judged = new Set(order.slice(0, Math.max(0, cap)).map((r) => r.id));

  const hashes = {};
  const pending = [];
  const rows = annotated.map(({ candidate, ...r }) => {
    const judge = judged.has(r.id);
    const deferred = candidate && !judge;
    if (deferred) pending.push(r.id);
    else hashes[r.id] = r.hash;
    return { ...r, judge, deferred };
  });
  // Keep pending in priority order (old leftovers first).
  pending.sort((a, b) => order.findIndex((r) => r.id === a) - order.findIndex((r) => r.id === b));

  const current = new Set(results.map((r) => r.id));
  // Pending rows have no stored hash, so check both lists.
  const removed = [...new Set([...Object.keys(prevHashes), ...prevPending])].filter((id) => !current.has(id));
  const byStatus = {};
  for (const r of rows) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;

  return {
    rows,
    state: { v: 1, lastFull: full ? month : prev.lastFull, hashes, pending },
    summary: {
      rows: rows.length,
      mode: full ? 'full' : 'delta',
      changed: rows.filter((r) => r.changed).length,
      judge: judged.size,
      deferred: pending,
      removed,
      status: byStatus,
    },
  };
}

/** --prev <issue body file>, --state-out <file>, --cap N, --full */
export function parseStateArgs(argv = process.argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i > -1 ? argv[i + 1] : undefined;
  };
  const cap = arg('--cap') === undefined ? 25 : Number(arg('--cap'));
  return {
    prev: arg('--prev'),
    stateOut: arg('--state-out'),
    cap: Number.isFinite(cap) && cap >= 0 ? cap : 25,
    full: argv.includes('--full'),
  };
}

/**
 * The common tail of every lane script: read --prev, plan, print one JSON line
 * per row to stdout, write --state-out, print the summary line to stderr.
 */
export async function emitAuditRun(lane, results, { hash, argv = process.argv, now } = {}) {
  const args = parseStateArgs(argv);
  const prev = args.prev ? parseAuditState(await readFile(args.prev, 'utf8').catch(() => '')) : null;
  const plan = planRun(results, prev, { hash, cap: args.cap, full: args.full, now });
  for (const r of plan.rows) console.log(JSON.stringify(r));
  if (args.stateOut) await writeFile(args.stateOut, `${renderAuditState(plan.state)}\n`);
  console.error(JSON.stringify({ lane, ...plan.summary }));
  return plan;
}
