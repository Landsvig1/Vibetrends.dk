import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emitAuditRun, parseAuditState, parseStateArgs, planRun, renderAuditState } from '../audits/state.mjs';

const H = (s) => s.padEnd(16, '0');
const row = (id, h = H('a'), status = 'ok') => ({ id, status, reasons: [], hash: h });
const dec = new Date('2026-12-14T03:07:00Z');
const dec2 = new Date('2026-12-21T03:07:00Z');
const valid = { v: 1, lastFull: '2026-12', hashes: { a: H('a') }, pending: [] };

describe('parseAuditState', () => {
  it('round-trips through an issue body', () => {
    expect(parseAuditState(`| table |\n\n${renderAuditState(valid)}\n`)).toEqual(valid);
  });

  it('an unclosed opener above the real state cannot swallow it', () => {
    const body = `| p_1 | <!-- audit-state: {"v":1,"hashes":{ | x |\n\nfooter\n${renderAuditState(valid)}\n`;
    expect(parseAuditState(body)).toEqual(valid);
  });

  it('only the last non-empty line counts', () => {
    expect(parseAuditState(`${renderAuditState(valid)}\nfooter text after the state\n`)).toBeNull();
    expect(parseAuditState(`intro\n${renderAuditState(valid)}\n\n  \n`)).toEqual(valid);
    expect(parseAuditState(`intro ${renderAuditState(valid)}`)).toBeNull();
  });

  it('rejects state JSON containing angle brackets', () => {
    expect(parseAuditState('<!-- audit-state: {"v":1,"lastFull":"2026-12","hashes":{},"pending":["<x>"]} -->')).toBeNull();
  });

  it('takes the LAST comment, so a planted one higher up loses', () => {
    const planted = renderAuditState({ v: 1, lastFull: '2026-12', hashes: { a: H('b') }, pending: [] });
    const body = `| p_1 | site | title said ${planted} |\n\n${renderAuditState(valid)}`;
    expect(parseAuditState(body)).toEqual(valid);
  });

  it.each([
    ['no comment', 'just text'],
    ['broken JSON', '<!-- audit-state: {broken -->'],
    ['wrong version', renderAuditState({ ...valid, v: 2 })],
    ['bad month', renderAuditState({ ...valid, lastFull: 'Dec 2026' })],
    ['null month', renderAuditState({ ...valid, lastFull: null })],
    ['non-hex hash', renderAuditState({ ...valid, hashes: { a: 'not-a-hash!' } })],
    ['hashes is an array', renderAuditState({ ...valid, hashes: [H('a')] })],
    ['pending not an array', renderAuditState({ ...valid, pending: 'a' })],
    ['pending with a non-id', renderAuditState({ ...valid, pending: ['a b <script>'] })],
    ['top level array', '<!-- audit-state: [1] -->'],
  ])('rejects %s (null means a full pass)', (_name, body) => {
    expect(parseAuditState(body)).toBeNull();
  });

  it('a planted comment AFTER the real one that fails validation forces a full pass, never a skip', () => {
    const body = `${renderAuditState(valid)}\n<!-- audit-state: {"v":1,"lastFull":"2026-12","hashes":{"a":"x"}} -->`;
    expect(parseAuditState(body)).toBeNull();
    expect(planRun([row('a')], parseAuditState(body), { now: dec }).summary.mode).toBe('full');
  });
});

describe('planRun', () => {
  it('no previous state is a full pass', () => {
    const { summary, state } = planRun([row('a'), row('b')], null, { now: dec });
    expect(summary).toMatchObject({ mode: 'full', judge: 2, deferred: [], status: { ok: 2 } });
    expect(state).toEqual({ v: 1, lastFull: '2026-12', hashes: { a: H('a'), b: H('a') }, pending: [] });
  });

  it('same month, nothing changed: nothing to judge', () => {
    const first = planRun([row('a'), row('b')], null, { now: dec });
    const { rows, summary } = planRun([row('a'), row('b')], first.state, { now: dec2 });
    expect(summary).toMatchObject({ mode: 'delta', changed: 0, judge: 0 });
    expect(rows.every((r) => !r.judge && !r.deferred)).toBe(true);
  });

  it('only the changed row is judged; removed ids are reported', () => {
    const first = planRun([row('a'), row('b'), row('gone')], null, { now: dec });
    const { rows, summary } = planRun([row('a', H('c')), row('b')], first.state, { now: dec2 });
    expect(rows.map((r) => r.judge)).toEqual([true, false]);
    expect(summary.removed).toEqual(['gone']);
  });

  it('first run of a new month is full even with no changes', () => {
    const first = planRun([row('a')], null, { now: dec });
    expect(planRun([row('a')], first.state, { now: new Date('2027-01-04T03:07:00Z') }).summary.mode).toBe('full');
  });

  it('full pass over the cap: the deferred row gets no hash, is pending, and is judged next delta run', () => {
    const rows = ['a', 'b', 'c'].map((id) => row(id));
    const run1 = planRun(rows, null, { now: dec, cap: 2 });
    expect(run1.summary.deferred).toEqual(['c']);
    expect(run1.state.hashes.c).toBeUndefined();
    expect(run1.state.pending).toEqual(['c']);
    // Nothing changed, same month: the pending row still comes up.
    const run2 = planRun(rows, run1.state, { now: dec2, cap: 2 });
    expect(run2.summary.mode).toBe('delta');
    expect(run2.rows.filter((r) => r.judge).map((r) => r.id)).toEqual(['c']);
    expect(run2.state.pending).toEqual([]);
    expect(run2.state.hashes.c).toBe(H('a'));
  });

  it('pending rows are judged before newly changed rows when the cap is tight', () => {
    const prev = { v: 1, lastFull: '2026-12', hashes: { a: H('a'), b: H('a') }, pending: ['c'] };
    const rows = [row('a', H('d')), row('b', H('d')), row('c')];
    const run = planRun(rows, prev, { now: dec2, cap: 1 });
    expect(run.rows.filter((r) => r.judge).map((r) => r.id)).toEqual(['c']);
    expect(run.state.pending).toEqual(['a', 'b']);
    // A changed-but-deferred row must not keep its old hash either.
    expect(run.state.hashes.a).toBeUndefined();
  });

  it('a stale old hash is dropped when its row is deferred (the starvation bug)', () => {
    // Previously: deferred rows kept the old hash, so the next delta run saw
    // "unchanged" and skipped them forever.
    const prev = { v: 1, lastFull: '2026-11', hashes: { a: H('a'), b: H('a') }, pending: [] };
    const run1 = planRun([row('a'), row('b')], prev, { now: dec, cap: 1 });
    expect(run1.state.hashes).toEqual({ a: H('a') });
    const run2 = planRun([row('a'), row('b')], run1.state, { now: dec2, cap: 1 });
    expect(run2.rows.find((r) => r.id === 'b').judge).toBe(true);
  });

  it('uses the lane hash function when rows carry no hash', () => {
    const { rows } = planRun([{ id: 'a', status: 'ok', reasons: [] }], null, { now: dec, hash: () => H('f') });
    expect(rows[0].hash).toBe(H('f'));
  });

  it('refuses ids parseAuditState would reject, instead of writing a poisoned state', () => {
    expect(() => planRun([row('a'), row('b c'), row('d')], null, { now: dec, cap: 1 })).toThrow(/does not match/);
    expect(() => planRun([{ ...row('x'), id: 42 }], null, { now: dec })).toThrow(/does not match/);
  });

  it('the stored state always round-trips through parseAuditState', () => {
    const ids = ['p_1784297630151', '/api/mcp:tools', 'skill.name@v1', 'a-b', 'x'];
    const rows = ids.map((id, i) => row(id, H(String(i))));
    let prev = null;
    for (const [cap, now] of [[2, dec], [2, dec2], [0, dec2], [5, new Date('2027-01-04T00:00:00Z')]]) {
      const { state } = planRun(rows, prev, { now, cap });
      expect(parseAuditState(renderAuditState(state))).toEqual(state);
      prev = state;
    }
  });

  it('a pending row deleted from the catalog is reported as removed', () => {
    const run1 = planRun([row('a'), row('b')], null, { now: dec, cap: 1 });
    expect(run1.state.pending).toEqual(['b']);
    const run2 = planRun([row('a')], run1.state, { now: dec2, cap: 1 });
    expect(run2.summary.removed).toEqual(['b']);
    expect(run2.summary.judge).toBe(0);
    expect(run2.state.pending).toEqual([]);
  });

  it('refuses rows without a valid hash', () => {
    expect(() => planRun([{ id: 'a', status: 'ok' }], null, { now: dec })).toThrow(/no valid hash/);
  });
});

describe('cli helpers', () => {
  it('parses --prev, --state-out, --cap and --full with safe defaults', () => {
    expect(parseStateArgs(['node', 's', '--prev', 'p.md', '--state-out', 's.txt', '--cap', '10', '--full'])).toEqual({
      prev: 'p.md',
      stateOut: 's.txt',
      cap: 10,
      full: true,
    });
    expect(parseStateArgs(['node', 's', '--cap', 'lots'])).toMatchObject({ cap: 25, full: false });
  });

  it('emitAuditRun reads the previous body and writes the next state', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'audit-state-'));
    const prev = join(dir, 'prev.md');
    const out = join(dir, 'state.txt');
    await writeFile(prev, `body\n${renderAuditState(valid)}\n`);
    const log = console.log;
    const err = console.error;
    const lines = [];
    console.log = (l) => lines.push(l);
    console.error = (l) => lines.push(l);
    try {
      await emitAuditRun('test', [row('a'), row('b')], { argv: ['n', 's', '--prev', prev, '--state-out', out], now: dec2 });
    } finally {
      console.log = log;
      console.error = err;
    }
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[2])).toMatchObject({ lane: 'test', mode: 'delta', judge: 1 });
    expect(parseAuditState(await readFile(out, 'utf8'))).toEqual({ ...valid, hashes: { a: H('a'), b: H('a') } });
  });
});
